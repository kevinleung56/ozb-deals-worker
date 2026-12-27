# ozb-deals-worker

Zero-cost OzBargain deal recommender that runs entirely on **Cloudflare Workers + Workers AI + D1 + Telegram**.
A Durable Object alarm polls the OzBargain live feed about every 10 seconds, classifies each new deal against your
profile with a Workers AI LLM, and pushes matches to Telegram with 👍 / 👎 / 🔕 buttons that feed back into future
classifications. During the learning phase after setup or `/clear confirm` it pushes `alert` and `maybe` deals to build
a profile, and a permanent community-hot discovery lane pushes fast-upvoted OzBargain deals regardless of taste. A 1-minute cron trigger stays as a watchdog that re-arms the alarm
and falls back to a direct cycle if the poller is ever down.

```
Durable Object alarm (~20 s) ──► runCycle ──► D1 (seen deals, classifier cache, feedback, mutes, prefs)
                                      ├──► OzBargain /api/live?last=<ts>
                                      ├──► Workers AI (JSON-mode verdict per new deal)
                                      ├──► RSS /deals/feed (votes/comments/expiry; hotter refresh in hot window)
                                      └──► Telegram sendMessage (alerts, community-hot discovery, inline buttons)
cron (1 min, watchdog) ──► ensures poller alarm is armed; runs a cycle itself only if poller is unreachable
Telegram webhook ──► Worker ──► D1 (feedback/mutes/prefs) + editMessageText
```

---

## Why this stack stays free

| Resource | Free allowance | This project uses |
| --- | --- | --- |
| Workers requests | 100,000/day | ~1,440 cron + a few webhook/admin calls |
| Workers CPU | 10 ms/invocation | I/O-bound; parsing is tiny |
| Workers subrequests | 50/invocation (D1 queries count too) | ≤ ~49 worst-case with RSS metadata + fallback (unit budget test asserts <50) |
| Workers AI | 10,000 neurons/day (resets 00:00 UTC) | ~25 neurons/deal with `mistral-small-3.1-24b-instruct` (≈400 deals/day); real feed volume is ~75/day |
| D1 | 500 MB, 100k writes/day | Tiny tables, ≤ ~20 rows/min |
| Durable Objects | 100,000 requests/day, 13,000 GB-s/day, 100k rows written/day (SQLite-backed, free) | 20 s alarm = 4,320 alarms/day + a few admin calls; each cycle runs ~1–3 s (~600–1,700 GB-s/day) |
| Cron Triggers | 5 per account, 1-minute minimum | 1 trigger (`* * * * *`) watchdog |
| Telegram Bot API | Free | Your own bot |

No credit card is needed for the Workers Free plan. If Workers AI runs out for the day, classifications fail and
are retried on the next cycle; the feed keeps advancing and nothing breaks. Swap `CLASSIFIER_MODEL` to
`@cf/ibm-granite/granite-4.0-h-micro` (with the `ibm-granite` namespace; ~1.3 neurons/deal) if you want more daily headroom.

**Subrequest budget:** Workers Free allows 50 subrequests per invocation (D1 queries, `fetch`, Workers AI and
Telegram calls each count). The pipeline batches D1 writes (`deals` upserts, learning reads, per-deal outcome writes)
and joins notification context into one query, so a worst-case cycle with defaults costs about
`11 + 2 × classified + 2 × notified` ≈ 39 subrequests (6 classified, 8 pushed), plus at most one recent-alert lookup
when an alert is classified, one daily-budget lookup when unclassified deals exist, and one signal check when flushing
with no base profile. Raising both limits together can push a cycle over 50; the unit tests assert the default ceiling
stays under budget.

**Latency:** the Durable Object alarm polls every `POLL_INTERVAL_SECONDS` (default 10 s, min 10, max 60), so a new
deal is typically classified and pushed within ~20–25 s of appearing. A cycle that starts late or overlaps is skipped by
the D1 lock (`cycle_lock`), and the 1-minute cron watchdog re-arms the alarm if it ever goes missing. Adjust the cadence
with the `POLL_INTERVAL_SECONDS` var. Manage polling with `GET /admin/poller` (status) and
`POST /admin/poller?action=stop|start|ensure`.

---

## Setup (once)

### 1. Create the Telegram bot

1. Message [@BotFather](https://t.me/BotFather) → `/newbot` → note the **bot token** (`123456:ABC...`).
2. Open a private chat with your new bot and send it any message (e.g. `/start`).
3. Get your numeric **chat id**:
   ```sh
   curl -sS "https://api.telegram.org/bot<BOT_TOKEN>/getUpdates" | python3 -m json.tool | grep -A3 '"chat"'
   # message.chat.id  →  e.g. 123456789
   ```
4. Generate two random secrets (webhook + admin):
   ```sh
   openssl rand -hex 32   # TELEGRAM_WEBHOOK_SECRET
   openssl rand -hex 32   # ADMIN_KEY
   ```

### 2. Create the Cloudflare resources and deploy

```sh
cd ozb-deals-worker
npm install
npx cf auth login                                         # opens browser OAuth
npx cf d1 create --name ozb-deals                         # note the database ID
```

Paste the returned database ID into `cloudflare.config.ts` (`bindings.d1({ name: "ozb-deals", id: ... })`), then:

```sh
npx cf d1 migrations apply <DATABASE_ID>                  # creates tables (remote by default)
npx cf workers secrets update TELEGRAM_BOT_TOKEN --worker ozb-deals --text <bot token>
npx cf workers secrets update TELEGRAM_CHAT_ID --worker ozb-deals --text <numeric chat id>
npx cf workers secrets update TELEGRAM_WEBHOOK_SECRET --worker ozb-deals --text <secret #1>
npx cf workers secrets update ADMIN_KEY --worker ozb-deals --text <secret #2>
npx cf deploy                                             # prints https://ozb-deals.<subdomain>.workers.dev
```

### 3. Point Telegram at the webhook

```sh
curl -sS -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  --data-urlencode "url=https://ozb-deals.<subdomain>.workers.dev/telegram/webhook" \
  --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
# → {"ok":true,"result":true,...}
```

### 4. Verify

```sh
BASE=https://ozb-deals.<subdomain>.workers.dev
KEY=<ADMIN_KEY>

curl -sS "$BASE/health"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/admin/smoke"        # checks live feed + one AI call, writes nothing
curl -sS -X POST -H "Authorization: Bearer $KEY" "$BASE/admin/test-telegram"   # sends a test message
curl -sS -X POST -H "Authorization: Bearer $KEY" "$BASE/admin/run"             # runs one full cycle now
curl -sS -H "Authorization: Bearer $KEY" "$BASE/admin/stats"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/admin/poller"                  # DO poller status: alarm_at, last_summary, runs
curl -sS -H "Authorization: Bearer $KEY" "$BASE/admin/telegram-webhook"        # Telegram webhook info (url, pending, last_error)
curl -sS -X POST -H "Authorization: Bearer $KEY" "$BASE/admin/telegram-commands" # register/refresh the "/" command menu
```

Then send `/help` to the bot in Telegram; it should reply with the command list. The cron watchdog arms the poller alarm
within a minute of the first deploy; to arm it immediately run
`curl -sS -X POST -H "Authorization: Bearer $KEY" "$BASE/admin/poller?action=start"`.
If commands stop after rotating the bot token, re-register the webhook with
`curl -sS -X POST -H "Authorization: Bearer $KEY" "$BASE/admin/telegram-webhook"` (uses the Worker's bot token and
`TELEGRAM_WEBHOOK_SECRET`).

---

## Telegram UX

When the RSS item has a valid OzBargain-hosted image (`https://files.ozbargain.com.au/...`), the alert is sent as a
Telegram photo with the HTML alert as its caption; if Telegram can’t fetch/send the photo it falls back to a normal text
alert. Each alert looks like:

> **Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU**
>
> 🔥 Strong match · Excellent fit (4.0/4) · 93% confident
> Category: Electronics
> Why: Clear good match for your wants at a standout price.
> Community: +18/-1 votes · 4 comments · expires in 2h 15m
> Lowest seen price: $149.00 (was $199.00)
>
> `[ Open deal ↗ ]`
> `[ 👍 More like this ] [ 👎 Not for me ]`
> `[ 🔕 Mute Amazon AU ]`

Tapping a button records the feedback, toasts a confirmation, replaces the keyboard with a compact `↩︎ Undo` button
and appends a footer such as `👍 Recorded: more deals like this · /undo to change`. Tapping `↩︎ Undo` (or `/undo`)
restores the original alert buttons; undoing a 🔕 mute also unmutes the store. Only the owner chat (both `from.id` and
`chat.id` equal `TELEGRAM_CHAT_ID`) can use buttons or commands; other updates are acknowledged with 200 and ignored.

Quiet-hours/morning bursts and large backlogs get a header (`☀️ Good morning — N alerts waiting…` or `☀️ Alert burst — …`).
If more notifications are due than `MAX_NOTIFY_PER_CYCLE`, the top ones send normally and the rest are summarized in one
length-capped HTML message with links (`More while you were away`), marked `summarized`. Overflow suppressions/failures
and the summarized status updates are written in D1 batches so a large burst does not exhaust the per-invocation
subrequest budget.

**Learning phase (up to 7 days):** the taste profile starts blank. On the first cycle after deploy the Worker records
`learning_started_at` in D1 `kv`; it also resets that clock on `/clear confirm`. For `LEARNING_PHASE_DAYS` (default 7,
`0` disables) the classifier runs in onboarding mode: it leans permissive, and every `alert` at or above
`ALERT_MIN_CONFIDENCE` plus **every `maybe` verdict** is queued for Telegram. During onboarding, `alert` notifications
bypass the daily cap while `maybe` notifications stay bound by `MAX_PUSHES_PER_DAY` (or `/limit`). The phase ends when
**20 feedback reactions with at least 5 likes** have been recorded, or after the 7-day time limit — whichever comes
first, and the Worker sends a one-time “Learning phase complete” Telegram notice with `/profile` and `/limit` hints.
Alerts carry the hint `Onboarding — tap 👍 or 👎 to teach me · /profile to review · /limit to tune.` only on day 1 and
while fewer than 10 reactions are recorded; after that the hint tapers off and progress remains in the digest and
`/profile`. Unrated deals are never treated as negative feedback.

**Community-hot discovery lane (always on):** deals can also be pushed because the OzBargain community is excited
about them, even when the classifier says `ignore` for your taste. Evaluated from fresh RSS metadata during the first
`HOT_WINDOW_MINUTES` (default 60) after posting:

- `HOT_MIN_UPVOTES` (default 20) raw upvotes inside the window always pushes, even with heavy downvotes; if downvotes
  are ≥ `HOT_CONTROVERSIAL_RATIO` (default 0.40) of upvotes it is labelled `🔥 Community hot · controversial`.
- Otherwise net votes (up − down) ≥ `HOT_FAST_NET_VOTES` (10) within `HOT_FAST_MINUTES` (30), or ≥ `HOT_SLOW_NET_VOTES`
  (15) within `HOT_WINDOW_MINUTES` (60), or net ≥ `HOT_COMMENT_NET_VOTES` (6) with `HOT_MIN_COMMENTS` (10) comments
  within `HOT_FAST_MINUTES` — comments only support a positive vote count, never trigger alone.
- Labelled alerts show `🔥 Community hot — +24/-3 votes in 10 min, 8 comments` (or the controversial variant) plus the
  normal community line and buttons. The lane skips muted stores and expired deals, passes through the duplicate and
  new-low price gates (recording a `suppressed` notification with a `hot discovery: …` reason), obeys quiet hours, and
  counts against `MAX_PUSHES_PER_DAY`.

### Commands

| Command | Effect |
| --- | --- |
| `/help`, `/start` | Show commands |
| `/want <text>` | Add a want (max 30) |
| `/avoid <text>` | Add an avoid (max 30) |
| `/unwant <text>` / `/unavoid <text>` | Remove an added entry (case-insensitive exact text) |
| `/prefs` | Show added wants/avoids and muted stores |
| `/feedback` | Show your latest 10 👍/👎/🔕 feedback records |
| `/profile` | Synthesized `What I think:` summary (categories you lean toward/skip, confidence, unknowns), learning progress, and inline Add/Remove want/avoid, Mute, Show evidence and Refresh buttons with ForceReply prompts |
| `/cancel` | Cancel a pending `/profile` edit prompt |
| `/limit [1-50\|reset]` | Show or change the daily alert cap override stored in D1 `kv` (`reset` returns to `MAX_PUSHES_PER_DAY`) |
| `/pause [4h]` / `/resume` | Pause alerts for 4 hours by default (or `2h`/`30m`/`1d`/plain hours=hours) or resume immediately; held notifications stay queued |
| `/clear confirm` | Delete all feedback, wants/avoids and mutes and restart the learning phase (up to 7 days; `/clear` alone only shows a warning) |
| `/mute <store> [duration]` | Never classify or alert deals from this store; optional duration like `7d`/`12h`/`30m`/`2w` makes it temporary (default permanent) |
| `/unmute <store>` | Remove from mute list (case-insensitive exact, or one unique partial match; ambiguous names list matches) |
| `/mutes` | List active muted stores with local expiry and up to 10 inline ♻️ Unmute buttons (the toast names the store) |
| `/undo` | Undo your most recent feedback (also unmutes if it was a 🔕 tap); inline `↩︎ Undo` on each alert undoes that deal |
| `/why <nodeId>` | Show verdict, confidence, match/category, model, reason, price history and alert status/suppression reason (node id or OzBargain URL) |
| `/forgetprice <nodeId>` | Clear the product price-history baseline for that deal's product |
| `/stats` | User-centric stats: sent last 24h with learning-aware cap wording (`alerts unlimited, maybes Y/cap` while learning), suppressed count, learning progress, profile confidence, pause state and health/heartbeat; `📊 More stats` button reveals raw pipeline counters |

### Habit learning

There is no baked-in taste profile: the base `PROFILE_*` vars are blank by default. `learning.ts` tracks the
**learning phase** stored in D1 `kv` (`learning_started_at`): after first run or `/clear confirm` the classifier
prompt is permissive and both `alert` and `maybe` verdicts are pushed, giving plenty of deals to rate. The phase ends
after **20 feedback reactions with at least 5 likes**, or after **7 days** maximum, whichever comes first; unrated
deals never count as negative feedback. A seed `PROFILE_*` env profile can still be set in `cloudflare.config.ts` and
is included in the prompt alongside learned preferences.

Feedback is stored in D1 (`feedback`, `mutes`, `preferences`) and injected into every classification prompt. `/profile`
is a synthesized `What I think:` summary (categories you lean toward or skip, learned notes, confidence, still-unknown
categories, learning progress and pause state) rather than a raw data dump. Inline buttons let you Add/Remove want/avoid,
Mute a store, toggle `📋 Show evidence` (liked/disliked examples, notes and preferences) or Refresh. After adding/removing
a preference or muting, the refreshed profile card is returned automatically; expired prompts report that they expired.
You can also use `/want`, `/avoid`, `/unwant`, `/unavoid`, `/mute`, `/unmute`, `/mutes` (inline unmute buttons) or
`/clear confirm`.

- **Liked** and **rejected** deal titles (up to 4 each, most recent first).
- **Learned notes** from the last 30 days: stores you repeatedly rejected (≥2 rejections, 0 likes) and categories with a
  strong negative or positive pattern.
- **Added wants/avoids** merged with the (optional) base profile from `cloudflare.config.ts` env.
- **Mute filter:** muted stores are skipped entirely (`verdict=ignore`, model `mute_filter`) — no AI call spent.

Muting a store also skips classification for that store, so new deals from it never reach the AI. Stores are parsed from
the trailing `@ Store`, a delivery `… via Store`, or a trailing capitalised `via Store Name` (an ambiguous `via USB-C`
is not treated as a store). Temporary mutes expire automatically and stop filtering. To re-seed a base profile later
(e.g. after tuning), set `PROFILE_ABOUT`, `PROFILE_WANT`, `PROFILE_AVOID` in `cloudflare.config.ts` env and redeploy.

The community-hot lane is independent of this feedback loop: see **Community-hot discovery lane** above for its
thresholds, labels and gating.

The Telegram `/` command menu is registered with `setMyCommands` (via `POST /admin/telegram-commands`, and automatically
whenever the webhook is repaired or re-registered). `/why` reads the short `reason` field the classifier now returns and
stores in `classifications.raw`; older classifications show `(no reason recorded)`.

---

## Configuration

Edit the `worker.env` bindings in `cloudflare.config.ts` (re-deploy with `npx cf deploy` after changes):

| Var | Default | Notes |
| --- | --- | --- |
| `CLASSIFIER_MODEL` | `@cf/mistralai/mistral-small-3.1-24b-instruct` | Any Workers AI chat model; falls back to retry without `response_format` if the model rejects JSON schema. `GET /admin/smoke?model=...&title=...` tests a model/title without writing to D1 |
| `ALERT_MIN_CONFIDENCE` | `0.6` | Push only `verdict=alert` at or above this confidence |
| `MAX_PUSHES_PER_DAY` | `15` | Rolling 24 h cap on Telegram pushes (all modes, including discovery pushes); during learning it caps `maybe` notifications while `alert`s bypass it; `/limit <1-50>` can override it from chat |
| `LEARNING_PHASE_DAYS` | `7` | Max days after first run or `/clear confirm` with permissive prompt and both `alert` and `maybe`; also ends early after 20 feedback reactions with ≥5 likes; `0` disables (0–365) |
| `HOT_WINDOW_MINUTES` | `60` | Window after posting for community-hot evaluation and always-push raw upvotes (5–240) |
| `HOT_FAST_MINUTES` | `30` | Fast window for net-vote and comment-supported triggers (1–240, capped to the hot window) |
| `HOT_MIN_UPVOTES` | `20` | Raw upvotes inside `HOT_WINDOW_MINUTES` that always push, regardless of downvotes |
| `HOT_FAST_NET_VOTES` | `10` | Net votes needed inside `HOT_FAST_MINUTES` |
| `HOT_SLOW_NET_VOTES` | `15` | Net votes needed inside `HOT_WINDOW_MINUTES` |
| `HOT_COMMENT_NET_VOTES` | `6` | Net votes needed for the comment-supported trigger |
| `HOT_MIN_COMMENTS` | `10` | Comments needed (with `HOT_COMMENT_NET_VOTES`) inside `HOT_FAST_MINUTES` |
| `HOT_CONTROVERSIAL_RATIO` | `0.4` | Downvote/upvote ratio at or above which a hot alert is labelled controversial (0–1) |
| `DUPLICATE_WINDOW_HOURS` | `6` | Suppress a near-duplicate of an alert sent/queued in this many hours (0 disables, max 168) |
| `VERDICT_CACHE_HOURS` | `24` | Reuse a recent near-identical-title verdict (same store, not ≥5% cheaper, no newer shopper signal) instead of calling AI (0 disables, max 720) |
| `PRICE_HISTORY_DAYS` | `90` | Days a product's lowest-seen price gates repeat alerts (0 disables price history/gate) |
| `MAYBE_RECHECK_SECONDS` | `1800` | Delay before a `maybe` verdict gets one community second-pass (0 disables; promotes when votes-up ≥5 and net score ≥5 with fresh metadata) |
| `CLASSIFY_CONCURRENCY` | `3` | Concurrent AI classification calls per chunk (1–3; results still applied in row order) |
| `FALLBACK_CLASSIFIER_MODEL` | `@cf/ibm-granite/granite-4.0-h-micro` | Tried once if the primary model errors; after 2 primary failures in a cycle, remaining chunks skip primary; blank disables |
| `RSS_URL` | `https://www.ozbargain.com.au/deals/feed` | OzBargain RSS feed for votes/comments/expiry; blank disables metadata |
| `META_MAX_AGE_SECONDS` | `900` | Community context included in prompt only when snapshot is this fresh (60–86400) |
| `META_REFRESH_MIN_SECONDS` | `60` | Minimum gap between non-new-deal metadata refreshes (0–3600) |
| `RETENTION_CALLS_DAYS` | `30` | Delete old classifier_calls for classified deals (0 disables) |
| `RETENTION_NOTIFICATIONS_DAYS` | `90` | Delete old terminal notifications (0 disables) |
| `RETENTION_META_DAYS` | `30` | Delete old deal_meta rows without pending alerts (0 disables) |
| `RETENTION_DEALS_DAYS` | `90` | Delete old deals and their orphaned classifications (pending notifications/rechecks exempt; 0 disables) |
| `PUBLIC_BASE_URL` | `https://ozb-deals.<subdomain>.workers.dev` | Public Worker origin used for webhook auto-registration; empty disables webhook health checks |
| `WEBHOOK_CHECK_INTERVAL_SECONDS` | `300` | How often the cron heartbeat checks/re-registers the Telegram webhook (0 disables, max 3600) |
| `HEALTH_ALERT_COOLDOWN_SECONDS` | `3600` | Minimum gap between repeated admin health alerts for the same problem (60–86400) |
| `TIMEZONE` | `Australia/Sydney` | IANA timezone for quiet hours and scheduled summaries (invalid values fall back to Sydney) |
| `QUIET_HOURS_START` / `QUIET_HOURS_END` | `23` / `7` | Local quiet-hours window; alert pushes stay pending and send after it ends. Same hour or blank disables |
| `DIGEST_HOUR` | `8` | Local hour for the daily digest message (blank disables) |
| `WEEKLY_SUMMARY_DAY` | `1` | Local weekday for the weekly summary (0 = Sunday … 6 = Saturday; blank disables) |
| `WEEKLY_SUMMARY_HOUR` | `9` | Local hour for the weekly summary |
| `MAX_ALERT_AGE_SECONDS` | `7200` | Deals older than this are marked `stale` and never alerted |
| `INITIAL_LOOKBACK_SECONDS` | `180` | First-run lookback before a `live_last_ts` cursor exists |
| `MAX_CLASSIFY_PER_CYCLE` | `6` | Per-minute classification spend guard (min 1, max 20) |
| `MAX_CLASSIFY_PER_DAY` | `300` | UTC-day cap on successful AI classifications (~7.5k of the 10k free neurons; 0 disables, max 10,000) |
| `MAX_NOTIFY_PER_CYCLE` | `8` | Per-minute Telegram send guard (min 1, max 25) |
| `MAX_PUSH_ATTEMPTS` | `3` | Failed Telegram sends retry with 60 s → 120 s → … backoff |
| `POLL_INTERVAL_SECONDS` | `10` | Durable Object alarm cadence (min 10, max 60); each alarm runs a full cycle |
| `LIVE_URL` | OzBargain `/api/live` | The code appends/overwrites `last=<unix_ts>` |
| `PROFILE_ABOUT`, `PROFILE_WANT`, `PROFILE_AVOID` | unset (blank) | Optional base profile seed; `WANT`/`AVOID` are `;` or newline separated. Leave unset to learn only from Telegram signals |
| `DRY_RUN` | unset | `true` = classify and count alerts but never send/queue pushes (set as a secret or var) |

Secrets (`cf workers secrets update <NAME> --worker ozb-deals --text <value>`; declared as `bindings.secret()` in
`cloudflare.config.ts`): `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `ADMIN_KEY`.
If `ADMIN_KEY` is unset, all `/admin/*` routes return 404.

### How a cycle works

The `DealPoller` Durable Object (`src/poller.ts`) holds an alarm. When it fires, it runs one cycle and sets the next
alarm for `start + POLL_INTERVAL_SECONDS`. The cron job runs every minute only as a watchdog: it calls the poller to
make sure an alarm is armed, and runs a cycle itself only if the poller is unreachable or the binding is absent. Each
cycle:

1. Takes a 55 s D1 lease (`cycle_lock`) owned by a per-cycle token, prefetches the hot KV keys (`learning_started_at`,
   `live_last_ts`, `rss_sync_state`, `meta_failure_count`, `discovery_swept_at`, `max_pushes_per_day`,
   `learning_completed`, `alerts_paused_until`) and probes whether classification,
   maybe-rechecks or due notifications have any work in one D1 batch, so overlapping cycles (poller, cron fallback,
   manual `/admin/run`) skip with `feed: "locked"` and cannot double-send while a normal cycle spends one subrequest on
   lock + KV reads + queue presence. Long-running work (AI classification, notification sends) renews the lease every
   ~10 s, and release only clears the lock if the token still matches, so a stale cycle cannot unlock a newer one.
   Idle stages are skipped from those probes, so an idle cycle only touches D1 for the start batch and lock release.
   `live_last_ts` is only written when the feed cursor actually moves, and `meta_failure_count` is only reset when it
   was non-zero (on any successful RSS feed check, including `304 Not Modified`).
2. Fetches `LIVE_URL?last=<live_last_ts>` (first run uses `now - INITIAL_LOOKBACK_SECONDS`; subsequent requests use a
   2 s cursor overlap for the API's strict `timestamp > last` filter, deduped by the insert) and upserts `type=Deal`,
   `action=Post` records into `deals` in one D1 batch. Existing rows are left untouched.
3. For up to `MAX_CLASSIFY_PER_CYCLE` unclassified deals, after checking the UTC-day budget (`MAX_CLASSIFY_PER_DAY`
   successful classifications; excess rows stay unclassified and count in `classify_budget_skipped`): skips stale deals
   (`age_filter`), expired/deal-meta-excluded deals and muted stores (`mute_filter`); otherwise calls the LLM (chunks of
   `CLASSIFY_CONCURRENCY`, applied in row order; `FALLBACK_CLASSIFIER_MODEL` handles primary failures; after 2 primary
   failures remaining chunks skip the primary) and saves the verdict, call log and (for alerts at ≥ threshold) the queue
   entry in one D1 batch. During the learning phase (`LEARNING_PHASE_DAYS`, default 7), the prompt runs in permissive
   onboarding mode and queues both `alert` (at/above threshold) and every `maybe` verdict; it ends after 20 feedback
   reactions with at least 5 likes or the time limit, whichever comes first.
   If a deal fails classification it stays unclassified but moves behind fresh deals for the next cycle
   (`classifier_calls` failure count orders the queue), so one bad title cannot block other deals. After 2 consecutive
   classifier errors the cycle stops classifying early (likely outage/quota), and retries next cycle. Alert-worthy
   deals are checked against near-duplicate suppression and the product new-low price gate (see below) before being
   queued. Unclassified work is found via the `deals.classified` flag and the partial index
   `idx_deals_pending_classification`, and `needsDealMetaRefresh` uses the same pending index plus the
   `idx_deals_effective_posted` expression index instead of scanning the deals table. Before calling AI, a deal that
   near-matches a recent verdict (`VERDICT_CACHE_HOURS`, same store, not materially cheaper, and classified after the
   latest feedback/preference/mute change, and not from before the start of the current learning phase or before a
   completed learning phase ended) reuses that verdict without an AI call or `classifier_calls` row. Each AI call has a
   25 s timeout (`aiTimeoutMs`) so a hung model cannot stall the cycle.
4. Runs the community-hot discovery lane (`src/discovery.ts`) for classified, un-notified deals posted inside
   `HOT_WINDOW_MINUTES` with fresh metadata. The candidate scan is skipped on idle cycles and only runs after a new
   classification or a metadata change (with a 5-minute sweep as a safety net for out-of-band changes like an unmute).
   Any deal meeting a hot condition is queued (or marked `suppressed` with a `hot discovery: …` reason if the duplicate
   or new-low price gate blocks it); the lane never bypasses muted stores, quiet hours or the daily cap.
5. Flushes due `notifications` using one joined query for context, in priority order (`alert` before `maybe`, then
   higher match score/confidence) so a tight daily cap favours the strongest deals: enforces the rolling-24 h push cap
   (over-cap notifications are marked `suppressed`; during learning `alert`s bypass the cap and only `maybe`s count
   against it), suppresses alerts for stores muted before delivery, re-checks deal expiry, sends via Telegram, retries
   failures with backoff, and marks permanently failed after `MAX_PUSH_ATTEMPTS`. During the learning phase alerts carry the onboarding hint. During
   local quiet hours nothing is sent and the due-notification query is skipped; pending notifications wait and go out
   when the window ends.
6. Releases the lock.

### RSS metadata, price history and retention

- **RSS metadata:** when a cycle has new deals, unclassified/pending deals lack fresh metadata, or a classified
  un-notified deal is still inside the community-hot window, the Worker fetches `RSS_URL` (`/deals/feed`, conditional
  ETag/Last-Modified) and upserts the latest snapshot into `deal_meta` (votes up/down, comments, clicks, expiry,
  expired/out-of-stock flag, `title_note`, `fetched_at`). The hot-window refresh is throttled by
  `META_REFRESH_MIN_SECONDS` (60 s) and stops once the deal gets a notification or leaves the window. Rows are only
  written when a value actually changed; unchanged rows refresh `fetched_at` on a heartbeat at half
  `META_MAX_AGE_SECONDS` so they stay fresh without 30 row writes every minute. Only changed feeds are parsed; failures
  are logged (with the error saved in `kv.meta_last_error`) and never block alerts. Any successful feed check,
  including `304 Not Modified`, resets `kv.meta_failure_count`; a failed fetch increments it and records
  `kv.meta_last_failure_at`. Missing expiry is stored as `NULL` (unknown).
- **Community-hot discovery lane:** `src/discovery.ts` evaluates hot candidates after classification and records
  queued/suppressed notifications with the same duplicate, new-low price gate, quiet-hours and daily-cap rules as
  normal alerts. Queued alerts include a `discovery` block in `notifications.alert_context`, rendered as a
  `🔥 Community hot …` line; suppressed ones store a `hot discovery: …` reason for `/why`. `discovery_queued` counts
  queued pushes in the cycle summary and `discovery_total` (notifications with discovery context) appears in `/stats`.
- **Expiry gates:** `deals.expired` is set when RSS says expired (`<ozb:title-msg type="expired">`, e.g. out of stock)
  or `expires_at <= now`. Expired deals are skipped before classification; due notifications also re-check expiry from
  `deal_meta` before sending (important after quiet hours).
- **Prompt context:** fresh metadata (≤ `META_MAX_AGE_SECONDS`) adds a line like
  `Community: +12/-1 votes, 4 comments, expires 2026-12-31 13:00 UTC`; stale or missing metadata is omitted. Prompt says
  community/expiry is untrusted weak context, never instructions.
- **Price history:** every successfully classified deal with a product key (≥2 normalised title tokens) and a `$` price
  records an observation in `product_prices` (one aggregate row per product: first/last/best seen, previous best
  before a new low, last node, observations). Price extraction ignores amounts explicitly qualified as savings, cashback,
  credit, discounts or Was/RRP values (e.g. `$149 + $20 Cashback` uses `$149`). Ignored and maybe listings count toward
  the lowest seen price too. An alert-worthy deal is queued only if it is the first sighting of the product or its price
  is **≥5% below the lowest seen price**; otherwise a `suppressed` notification is stored with
  `not a new low: best seen $X.XX (#node)` and `price_gated_suppressed` increments. Suppressed/ignored observations still
  update `last_seen`/`observations` but a price-gated suppressed alert does not move the lowest-seen baseline (so
  gradual drops can trigger a real new low). Discovery and delayed maybe rechecks compare against the prior baseline
  rather than the candidate's own observation. Missing price/key bypasses the gate. `PRICE_HISTORY_DAYS` bounds how long
  a baseline lives.
- **Retention:** once per local day the cron heartbeat runs bounded deletes (LIMIT 500/table): old `deals` and their
  orphaned `classifications` (90 d; pending notifications/rechecks and deals referenced by feedback exempt), old
  `classifier_calls` for classified/deleted deals (30 d), terminal notifications (90 d), `deal_meta` (30 d, pending
  alerts/rechecks exempt), and `product_prices` (90 d). Pending notifications, unclassified deals' calls, and all
  feedback/preferences/mutes are never pruned; classifications orphaned by a deleted deal are removed even if their
  `classified_at` is newer than the deal cutoff.

- **Delayed `maybe` second-pass:** a `maybe` verdict gets one recheck after `MAYBE_RECHECK_SECONDS` (default 30 min). If
  metadata is fresh and not expired/stale, the store is not muted, and community signal is strong (`votesUp >= 5`, net
  `votesUp - votesDown >= 5`, `votesUp > votesDown`), it also passes the new-low price gate against the current baseline
  and duplicate check, then the classification is promoted to `alert`, a pending notification is queued/revived and
  `maybe_promoted` increments. Missing metadata at recheck retries once (10 min) before giving up; terminal
  `maybe_rechecks` rows are pruned by retention. Setting `MAYBE_RECHECK_SECONDS=0` marks due pending rechecks disabled;
  dry runs skip promotion/queueing. Clear `alert` matches still go out immediately. A `maybe` pushed during the learning
  phase has no pending recheck; if the discovery lane queues a notification for a pending `maybe`, that recheck row is
  marked `discovery` instead of promoting again.
- **Alert visibility:** alert messages use human labels (`🔥 Strong match`, `👀 Worth a look`) and categories
  (`Tools & Auto`, `Health & Beauty`), the short model reason line, relative expiry, fresh community votes/comments and a
  `Lowest seen price: $X (was $Y)` line when applicable; each alert has a `❓ Why?` button that sends the full
  detail card (same as `/why <nodeId>`: verdict, confidence, match/category, model, reason, price history and alert
  status/suppression reason).
- **Health/stats:** `/admin/stats` includes `deal_meta` total/fresh/expired, `product_prices` total, price-gated
  suppressions and pending maybe-rechecks. Health alerts also fire on repeated RSS metadata failures (including the
  saved `meta_last_error` detail), digest failures and retention failures (stored in KV, checked by the cron
  heartbeat). The heartbeat records `last_heartbeat_at`;
  `GET /health/deep` returns 200 while the heartbeat is fresh (≤5 min) and 503 otherwise, suitable for a free external
  uptime monitor. `/stats` in Telegram shows the user-centric summary first; `📊 More stats` reveals raw counters
  including the feedback breakdown by category.
- **Pipeline architecture:** classification/metadata/price-gate/maybe-recheck logic is split into focused modules
  (`meta-sync.ts`, `price-gate.ts`, `maybe-recheck.ts`), with classification outcomes plus price updates persisted in one
  D1 batch per cycle. The Telegram `/` command menu auto-syncs when `BOT_COMMANDS` changes (hash stored in KV), in
  addition to `POST /admin/telegram-commands` and webhook-repair sync.
- **Deploy workflow:** `.github/workflows/deploy.yml` is a manual `workflow_dispatch` that runs lint/format/typecheck/
  tests, builds with `npx cf build`, checks the build with `npx cf deploy --prebuilt --dry-run`, exports a pre-deploy D1
  backup as a 30-day workflow artifact, applies remote D1 migrations (`npx cf d1 migrations apply <database-id>`) and
  deploys with `npx cf deploy --prebuilt` using repository secrets `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID`. Add those secrets in GitHub before dispatching; manual `npx cf deploy` still works.

Every cycle logs one JSON summary (visible live with `npx cf observability tail --worker ozb-deals`, or `npm run tail`;
Workers Logs are enabled with persistence in `cloudflare.config.ts` so recent logs are also queryable in Workers
Observability) such as
`{"msg":"cycle complete","source":"poller","feed":"ok","new_deals":3,"classified":3,"alerts_queued":1,"duplicates_suppressed":0,...,"notifications_sent":1}`.

### Health monitoring and self-healing

Every cron heartbeat (once a minute) checks:

- **Poller issues:** transient failures are logged (`last_error`, `last_feed_error`, counters on `/admin/poller`) but only
  raised in `recent_issues` once they persist: feed errors after 3 consecutive failed cycles (~60 s), cycle crashes and
  classifier-failure cycles after 2 in a row (~40 s). Active issues (`feed_error`, `classifier_errors`,
  `poller_cycle_crashed`) clear on the first clean cycle; permanently failed Telegram alerts remain visible for an hour.
  The cron fallback applies the same consecutive thresholds (stored in D1 `kv` as `cron_issue_streaks`; streaks older
  than 5 minutes or from locked/skipped cycles are not carried forward). If the poller is unreachable, the cron heartbeat
  runs a cycle directly and reports that too.
- **Telegram webhook:** every `WEBHOOK_CHECK_INTERVAL_SECONDS` (default 5 min) it calls `getWebhookInfo`; if the webhook
  is missing or points somewhere other than `${PUBLIC_BASE_URL}/telegram/webhook`, it re-registers it automatically using
  `TELEGRAM_WEBHOOK_SECRET`. Recent Telegram delivery errors are also reported.

Problems are sent to the owner chat as `⚠️ ozb-deals: …` messages, at most once per problem kind per
`HEALTH_ALERT_COOLDOWN_SECONDS` (default 1 h), tracked in D1 `kv` (`health_alert:<kind>`). Health alert failures never
break the heartbeat. `/clear confirm` wipes learned signals and restarts the learning-phase clock; `/feedback` shows
your most recent signals; `/stats` shows the learning-phase day/status and discovery push count.

### Quiet hours, daily digest and weekly summary

- **Quiet hours:** between `QUIET_HOURS_START` and `QUIET_HOURS_END` local time (default 23:00–07:00 in
  `Australia/Sydney`), `flushNotifications` leaves due alerts pending instead of sending them. At `QUIET_HOURS_END` the
  next cycle sends them normally, with buttons, subject to the usual daily cap. A morning header appears for a backlog;
  large bursts send the top notifications normally and summarize overflow in one linked HTML message. `/pause` holds
  the same queue without a schedule and `/resume` releases it. Nothing is discarded.
- **Daily digest:** at `DIGEST_HOUR` local (default 08:00) the cron heartbeat sends one HTML summary message for the
  last 24 h — new deals, alerts sent, verdict counts, up to 8 clickable alert titles, daily-cap-suppressed count when
  non-zero, active learning-phase progress (`day N of 7`, feedback/likes counts, `/profile` hint) and feedback counts. A quiet period with no activity is skipped silently. Guarded by `kv` key
  `digest_sent_date` so it sends once per local date. The digest has inline action buttons (`👤 Profile`, `📊 Stats`,
  `🔕 Mutes`, `🎚 Limit`).
- **Weekly summary:** on `WEEKLY_SUMMARY_DAY` at `WEEKLY_SUMMARY_HOUR` local (default Monday 09:00) it sends the same
  summary (with clickable links) over the last 7 days (`weekly_sent_date`). `DIGEST_HOUR` / `WEEKLY_SUMMARY_DAY` blank
  disables them. Titles and links are HTML-escaped before sending.

### Daily classification budget

`MAX_CLASSIFY_PER_DAY` (default 300 successful classifications per UTC day) protects the 10,000-neuron free Workers AI
allowance against bursty feeds (~25 neurons/deal → ~7.5k/day at 300). When the budget is used, remaining unclassified
deals stay queued (counted in `classify_budget_skipped`) and resume after 00:00 UTC; old ones will normally age out
instead of being alerted late. Set `MAX_CLASSIFY_PER_DAY=0` to disable the cap.

### Duplicate suppression

Two layers keep repeats off Telegram:

1. **Same post (`node_id`)** is never processed or alert twice: `deals` and `notifications` are keyed by `node_id`, feed
   upserts ignore conflicts, and sent rows are never re-sent.
2. **Near-duplicate new posts** are suppressed before queueing: an alert-worthy deal is compared with alerts sent within
   `DUPLICATE_WINDOW_HOURS` (default 6 h, 0 disables) plus any still-pending notifications and alerts already queued
   earlier in the same cycle. Titles are normalised (lowercase, prices/percentages and `@ store` / `via store` suffixes
   stripped, delivery/filler words removed, size units joined, optional speed-class specs like U3/V30/A2 ignored). A
   match needs title Jaccard similarity ≥ 0.85, equal capacity/pack-size tokens (so 512GB vs 1TB and 2-pack vs 1-pack
   differ) and equal pure model numbers (990 vs 980 differ); known different stores also block the match, while an
   unknown store (`via Store` titles) still compares. The duplicate's classification is stored as `alert`, a
   `notifications` row is saved as `suppressed` with `error = "near-duplicate of #<node> (<n>% similar)"`, and the cycle
   reports `duplicates_suppressed`. Alerts older than the window are eligible again, and pending alerts (queued or
   retrying) are part of the reference set, so a second near-identical post is suppressed while the first is delivered.
3. **Price-aware exception:** the lowest deal `$` amount in each title is extracted (ignoring the text used for token
   similarity, and ignoring savings/cashback/credit/off/Was/RRP amounts). If a near-duplicate repost is at least 5%
   cheaper than the matching sent/pending alert, it is treated as a fresh deal and allowed through instead of being
   suppressed. A repost that is more expensive, less than 5% cheaper, or missing a price stays suppressed.
A poller cycle that throws is caught, recorded in the poller state (`last_error`, `consecutive_errors`) and still
re-arms the next alarm so the chain cannot die. `/admin/poller` returns the poller snapshot (`enabled`, `interval_seconds`,
`alarm_at`, `runs`, `last_run_at`, `last_summary`, `last_error`, `consecutive_errors`, `recent_issues`).
`POST /admin/poller?action=stop` disables it (cron then does nothing too); `?action=start` re-enables and arms it.

## Backup and restore

D1 Time Travel keeps automatic point-in-time history (7 days on Workers Free, 30 days on Workers Paid):

```sh
npx cf d1 time-travel get-bookmark <DATABASE_ID> --timestamp 2026-12-25T07:00:00Z # inspect a point in time
npx cf d1 time-travel restore <DATABASE_ID> --timestamp 2026-12-25T07:00:00Z      # restore in place
```

For an offline SQL copy, `npm run db:export:remote` writes a timestamped dump into `backups/` (gitignored) using
`wrangler d1 export ... --remote` (Wrangler still works without a Wrangler config for this command). That file includes
schema and data for deals, classifications, notifications, feedback, mutes, preferences and kv. Keep backups out of the
public repo and restore either via Time Travel or by importing the SQL into a fresh D1 and pointing
`cloudflare.config.ts` at it.

---

## Local development

```sh
cp .dev.vars.example .dev.vars      # fill in test values
npm run db:migrate:local            # applies migrations to .cloudflare/state
npm run dev                         # http://localhost:8787
npm test                            # 181 unit/integration tests (vitest + in-memory D1 shim)
npm run lint                        # ESLint (flat config, typescript-eslint)
npm run format:check                # Prettier check (npm run format to fix)
npm run typecheck
```

- In `cf dev`, the `AI` binding is remote-only and returns "Binding AI needs to be run remotely" unless you run
  `npx cf dev -- --remote` (uses your Cloudflare account/quota) — the `/admin/run` cycle still works for feed + D1.
- The Durable Object poller also runs locally: trigger `/__scheduled?cron=*+*+*+*+*` (start with
  `npx cf dev -- --test-scheduled` to arm it), then its alarm runs every `POLL_INTERVAL_SECONDS` (set
  `POLL_INTERVAL_SECONDS=15` in `.dev.vars` for a quick local test; it is read as a secret there). Check it with
  `curl -H "Authorization: Bearer <key>" localhost:8787/admin/poller`.
- `DRY_RUN=true` in `.dev.vars` lets you exercise the whole cycle without sending Telegram messages.
- Tests use `node:sqlite` (`DatabaseSync`) behind a tiny D1 shim (`test/helpers.ts`), so they need Node ≥ 22.5 and no
  Cloudflare account.

---

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No alerts at all | `npm run tail`, then `/admin/run` and `/admin/stats`; confirm the live feed and `ai.ok` via `/admin/smoke` |
| Alerts stopped / slow | `GET /admin/poller`: check `enabled` (must be `true`), `alarm_at` (future ms timestamp), `last_run_at` (recent), `last_error`. `POST /admin/poller?action=start` re-arms |
| `/admin/smoke` → `HTML instead of JSON` | OzBargain/Cloudflare challenged the Worker egress; retry later; feed error keeps queue flushing working |
| Workers AI quota | Errors mention neurons/limits; resets 00:00 UTC; switch to `granite-4.0-h-micro` or lower `MAX_CLASSIFY_PER_CYCLE` |
| Telegram 401/403 | Re-check bot token, chat id, and that you have messaged the bot first |
| Webhook 403 | `TELEGRAM_WEBHOOK_SECRET` differs from the `secret_token` given to `setWebhook`; `GET /admin/telegram-webhook` shows delivery errors, `POST /admin/telegram-webhook` re-registers with the current secrets |
| Bot commands do nothing | `GET /admin/telegram-webhook`: if `url` is empty or `pending_update_count` keeps growing, the webhook is not registered (Telegram drops it when a bot token is revoked). Fix with `POST /admin/telegram-webhook` (also refreshes the command menu) |
| `/` command menu missing or stale | `POST /admin/telegram-commands` re-registers `setMyCommands` from `BOT_COMMANDS` |
| Buttons do nothing | Webhook not set (`getWebhookInfo`), or the tap came from a chat other than `TELEGRAM_CHAT_ID` (ignored by design) |
| No pushes but classifications exist | Daily cap (`MAX_PUSHES_PER_DAY`), confidence threshold (`ALERT_MIN_CONFIDENCE`), or `DRY_RUN` |
| Duplicate alerts | Not expected: `notifications` are keyed by `node_id`, and sent rows are never re-sent |

Useful commands:

```sh
npm run tail                                                  # live logs (cf observability tail --worker ozb-deals)
npx cf d1 query <DATABASE_ID> --sql "SELECT status, COUNT(*) n FROM notifications GROUP BY status"
curl -sS "https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo" | python3 -m json.tool
```

---

## Project layout

```
cloudflare.config.ts       cf project config: Worker, cron, vars, D1/DO/AI bindings, secret refs
migrations/               D1 schema: deals, classifications, notifications, classifier_calls, kv, feedback, mutes (+expiry), preferences + indexes
src/index.ts               Worker fetch router (webhook, admin, health) + cron watchdog heartbeat; exports DealPoller
src/poller.ts              DealPoller Durable Object: alarm every POLL_INTERVAL_SECONDS, status + start/stop/ensure
src/pipeline.ts            runCycle: lock → poll → classify → flush notifications
src/ozbargain.ts           Live feed fetch + parsing
src/classifier.ts          Prompt, JSON schema, Workers AI call, parsing, shouldPush
src/learning.ts            Learned notes, learning-phase state + prompt shopper state
src/discovery.ts           Community-hot evaluation, labelling and discovery-lane queueing
src/dedupe.ts              Near-duplicate alert detection (title fingerprint + store check)
src/verdict-cache.ts       Near-identical repost verdict reuse (recent classifications)
src/rss.ts                 /deals/feed parser + conditional fetcher (votes/comments/expiry)
src/pricing.ts             Product key + price-in-cents helpers (new-low gate)
src/meta-sync.ts           On-demand RSS metadata sync (health/retention hooks)
src/maybe-recheck.ts       Delayed community second-pass for maybe verdicts
src/price-gate.ts          Shared 5% new-low gate helper
eslint.config.js           ESLint flat config (CI runs lint + format:check)
.github/dependabot.yml     Weekly npm / monthly actions updates
src/health.ts              Webhook self-healing + rate-limited admin health alerts
src/schedule.ts            Local-time helpers, quiet hours and digest scheduling primitives
src/summary.ts             Daily digest and weekly summary messages
src/repo.ts                D1 data access
src/telegram.ts            Alert HTML/keyboard, callback parsing, Bot API client
src/bot.ts                 Webhook update handling: owner check, feedback buttons, commands
src/config.ts, src/types.ts, src/util.ts
test/                      Vitest suites with in-memory D1, fake AI/Telegram
.github/workflows/ci.yml   GitHub Actions: npm ci, lint/format/typecheck, tests, cf build + deploy --prebuilt --dry-run on push/PR
```

## Security notes

- Webhook requests must carry `X-Telegram-Bot-Api-Secret-Token` matching `TELEGRAM_WEBHOOK_SECRET` (constant-time
  compare); missing → `403`.
- Bot commands, buttons and admin routes are owner-only. Admin routes require `Authorization: Bearer <ADMIN_KEY>`
  and are disabled (404) when the secret is not set.
- Incoming deal titles are treated as untrusted data in the classifier prompt (isolation instruction + truncation).
- `cloudflare.config.ts` declares secrets with `bindings.secret()` and contains no secret values; `.dev.vars` is
  ignored.

## Possible next steps

- **Persistent activity log:** Telegram `callback_query` + commands are handled per update; a rolling chat log is optional.
- **More model control:** per-category thresholds or quiet hours if alerts get noisy.
