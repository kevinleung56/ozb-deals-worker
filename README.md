# ozb-deals-worker

Zero-cost OzBargain deal recommender that runs entirely on **Cloudflare Workers + Workers AI + D1 + Telegram**.
Every minute it polls the OzBargain live feed, classifies each new deal against your profile with a Workers AI LLM, and
pushes only the good matches to Telegram with 👍 / 👎 / 🔕 buttons that feed back into future classifications.

This is the serverless counterpart to the Python/Docker version in `../ozb-deals/` (that project is untouched).

```
cron (1 min) ──► Worker ──► D1 (seen deals, classifier cache, feedback, mutes, prefs)
                  │  ├──► OzBargain /api/live?last=<ts>
                  │  ├──► Workers AI (JSON-mode verdict per new deal)
                  │  └──► Telegram sendMessage (alerts + inline buttons)
Telegram webhook ──► Worker ──► D1 (feedback/mutes/prefs) + editMessageText
```

---

## Why this stack stays free

| Resource | Free allowance | This project uses |
| --- | --- | --- |
| Workers requests | 100,000/day | ~1,440 cron + a few webhook calls |
| Workers CPU | 10 ms/invocation | I/O-bound; parsing is tiny |
| Workers subrequests | 50/invocation (D1 queries count too) | ≤ ~39 on a worst-case cycle (see below) |
| Workers AI | 10,000 neurons/day (resets 00:00 UTC) | ~25 neurons/deal with `mistral-small-3.1-24b-instruct` (≈400 deals/day); real feed volume is ~75/day |
| D1 | 500 MB, 100k writes/day | Tiny tables, ≤ ~20 rows/min |
| Cron Triggers | 5 per account, 1-minute minimum | 1 trigger (`* * * * *`) |
| Telegram Bot API | Free | Your own bot |

No credit card is needed for the Workers Free plan. If Workers AI runs out for the day, classifications fail and
are retried on the next cycle; the feed keeps advancing and nothing breaks. Swap `CLASSIFIER_MODEL` to
`@cf/ibm-granite/granite-4.0-h-micro` (with the `ibm-granite` namespace; ~1.3 neurons/deal) if you want more daily headroom.

**Subrequest budget:** Workers Free allows 50 subrequests per invocation (D1 queries, `fetch`, Workers AI and
Telegram calls each count). The pipeline batches D1 writes (`deals` upserts, learning reads, per-deal outcome writes)
and joins notification context into one query, so a worst-case cycle with defaults costs about
`11 + 2 × classified + 2 × notified` ≈ 39 subrequests (6 classified, 8 pushed). Raising both limits together can push a
cycle over 50; the unit tests assert the default ceiling stays under budget.

**Latency:** cron granularity is 60 s, so a new deal is typically pushed within ~60–70 s of appearing. A Durable Object
alarm can later poll every 20–30 s if you want faster alerts (not built yet).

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
npx wrangler login                                        # opens browser OAuth
npx wrangler d1 create ozb-deals                          # note the database_id
```

Paste the returned `database_id` into `wrangler.toml` (`[[d1_databases]]`), then:

```sh
npx wrangler d1 migrations apply ozb-deals --remote       # creates tables
npx wrangler secret put TELEGRAM_BOT_TOKEN                # paste bot token
npx wrangler secret put TELEGRAM_CHAT_ID                  # paste numeric chat id
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET           # paste secret #1
npx wrangler secret put ADMIN_KEY                         # paste secret #2
npx wrangler deploy                                       # prints https://ozb-deals.<subdomain>.workers.dev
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
```

Then send `/help` to the bot in Telegram; it should reply with the command list. The cron trigger is live as soon as
the Worker is deployed.

---

## Telegram UX

Each alert looks like:

> **Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU**
>
> ALERT · Excellent fit (4.0/4) · 93% confident
> Category: electronics
> View on OzBargain
>
> `[ Open deal ↗ ]`
> `[ 👍 More like this ] [ 👎 Not for me ]`
> `[ 🔕 Mute Amazon AU ]`

Tapping a button records the feedback, toasts a confirmation, removes the keyboard and appends a footer such as
`👍 Recorded: more deals like this`. Only the owner chat (both `from.id` and `chat.id` equal `TELEGRAM_CHAT_ID`) can use
buttons or commands; other updates are acknowledged with 200 and ignored.

### Commands

| Command | Effect |
| --- | --- |
| `/help`, `/start` | Show commands |
| `/want <text>` | Add a want (max 30) |
| `/avoid <text>` | Add an avoid (max 30) |
| `/unwant <text>` / `/unavoid <text>` | Remove an added entry (case-insensitive exact text) |
| `/prefs` | Show added wants/avoids and muted stores |
| `/mute <store>` | Never classify or alert deals from this store |
| `/unmute <store>` | Remove from mute list (case-insensitive) |
| `/mutes` | List muted stores |
| `/undo` | Undo your most recent feedback (also unmutes if it was a 🔕 tap) |
| `/stats` | Pipeline/deal/feedback counters |

### Habit learning

Feedback is stored in D1 (`feedback`, `mutes`, `preferences`) and injected into every classification prompt:

- **Last 5 liked** and **last 5 rejected** deal titles (e.g. to learn "4K monitors yes, groceries no").
- **Learned notes** from the last 30 days: stores you repeatedly rejected (≥2 rejections, 0 likes) and categories with a
  strong negative or positive pattern.
- **Added wants/avoids** merged with the base profile from `wrangler.toml`.
- **Mute filter:** muted stores are skipped entirely (`verdict=ignore`, model `mute_filter`) — no AI call spent.

Muting a store also skips classification for that store, so new deals from it never reach the AI.

---

## Configuration

Edit `[vars]` in `wrangler.toml` (re-deploy with `npx wrangler deploy` after changes):

| Var | Default | Notes |
| --- | --- | --- |
| `CLASSIFIER_MODEL` | `@cf/mistralai/mistral-small-3.1-24b-instruct` | Any Workers AI chat model; falls back to retry without `response_format` if the model rejects JSON schema. `GET /admin/smoke?model=...&title=...` tests a model/title without writing to D1 |
| `ALERT_MIN_CONFIDENCE` | `0.6` | Push only `verdict=alert` at or above this confidence |
| `MAX_PUSHES_PER_DAY` | `15` | Rolling 24 h cap on Telegram pushes |
| `MAX_ALERT_AGE_SECONDS` | `7200` | Deals older than this are marked `stale` and never alerted |
| `INITIAL_LOOKBACK_SECONDS` | `180` | First-run lookback before a `live_last_ts` cursor exists |
| `MAX_CLASSIFY_PER_CYCLE` | `6` | Per-minute classification spend guard (min 1, max 20) |
| `MAX_NOTIFY_PER_CYCLE` | `8` | Per-minute Telegram send guard (min 1, max 25) |
| `MAX_PUSH_ATTEMPTS` | `3` | Failed Telegram sends retry with 60 s → 120 s → … backoff |
| `LIVE_URL` | OzBargain `/api/live` | The code appends/overwrites `last=<unix_ts>` |
| `PROFILE_ABOUT`, `PROFILE_WANT`, `PROFILE_AVOID` | tech bargain shopper profile | Base profile; `WANT`/`AVOID` are `;` or newline separated |
| `DRY_RUN` | unset | `true` = classify and count alerts but never send/queue pushes (set as a secret or var) |

Secrets (`wrangler secret put ...`): `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `ADMIN_KEY`.
If `ADMIN_KEY` is unset, all `/admin/*` routes return 404.

### How a cycle works

1. Takes a 55 s D1 lock (`cycle_lock`) so overlapping cron runs skip (`feed: "locked"`).
2. Fetches `LIVE_URL?last=<live_last_ts>` (first run uses `now - INITIAL_LOOKBACK_SECONDS`) and upserts `type=Deal`,
   `action=Post` records into `deals` in one D1 batch. Existing rows are left untouched.
3. For up to `MAX_CLASSIFY_PER_CYCLE` unclassified deals: skips stale deals (`age_filter`) and muted stores
   (`mute_filter`); otherwise calls the LLM and saves the verdict, call log and (for alerts at ≥ threshold) the queue
   entry in one D1 batch. If a deal fails classification it stays unclassified but moves behind fresh deals for the next
   cycle (`classifier_calls` failure count orders the queue), so one bad title cannot block other deals. After 2
   consecutive AI failures the cycle stops classifying early (likely outage/quota), and retries next minute.
4. Flushes due `notifications` using one joined query for context: enforces the rolling-24 h push cap (over-cap alerts
   are marked `suppressed`), re-checks deal expiry, sends via Telegram, retries failures with backoff, and marks
   permanently failed after `MAX_PUSH_ATTEMPTS`.
5. Releases the lock.

Every cycle logs one JSON summary (visible with `npx wrangler tail`) such as
`{"msg":"cycle complete","feed":"ok","new_deals":3,"classified":3,"alerts_queued":1,...,"notifications_sent":1}`.

---

## Local development

```sh
cp .dev.vars.example .dev.vars      # fill in test values
npm run db:migrate:local            # applies migrations to .wrangler/state
npm run dev                         # http://localhost:8787
npm test                            # 72 unit/integration tests (vitest + in-memory D1 shim)
npm run typecheck
```

- In `wrangler dev`, the `AI` binding is remote-only and returns "Binding AI needs to be run remotely" unless you run
  `npx wrangler dev --remote` (uses your Cloudflare account/quota) — the `/admin/run` cycle still works for feed + D1.
- Trigger the cron handler manually: `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"` (needs `--test-scheduled`).
- `DRY_RUN=true` in `.dev.vars` lets you exercise the whole cycle without sending Telegram messages.
- Tests use `node:sqlite` (`DatabaseSync`) behind a tiny D1 shim (`test/helpers.ts`), so they need Node ≥ 22.5 and no
  Cloudflare account.

---

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No alerts at all | `npx wrangler tail`, then `/admin/run` and `/admin/stats`; confirm the live feed and `ai.ok` via `/admin/smoke` |
| `/admin/smoke` → `HTML instead of JSON` | OzBargain/Cloudflare challenged the Worker egress; retry later; feed error keeps queue flushing working |
| Workers AI quota | Errors mention neurons/limits; resets 00:00 UTC; switch to `granite-4.0-h-micro` or lower `MAX_CLASSIFY_PER_CYCLE` |
| Telegram 401/403 | Re-check bot token, chat id, and that you have messaged the bot first |
| Webhook 403 | `TELEGRAM_WEBHOOK_SECRET` differs from the `secret_token` given to `setWebhook` |
| Buttons do nothing | Webhook not set (`getWebhookInfo`), or the tap came from a chat other than `TELEGRAM_CHAT_ID` (ignored by design) |
| No pushes but classifications exist | Daily cap (`MAX_PUSHES_PER_DAY`), confidence threshold (`ALERT_MIN_CONFIDENCE`), or `DRY_RUN` |
| Duplicate alerts | Not expected: `notifications` are keyed by `node_id`, and sent rows are never re-sent |

Useful commands:

```sh
npx wrangler tail                                             # live logs
npx wrangler d1 execute ozb-deals --remote --command "SELECT status, COUNT(*) n FROM notifications GROUP BY status"
curl -sS "https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo" | python3 -m json.tool
```

---

## Project layout

```
migrations/               D1 schema: deals, classifications, notifications, classifier_calls, kv, feedback, mutes, preferences + indexes
src/index.ts               Worker fetch router (webhook, admin, health) + scheduled handler
src/pipeline.ts            runCycle: lock → poll → classify → flush notifications
src/ozbargain.ts           Live feed fetch + parsing
src/classifier.ts          Prompt, JSON schema, Workers AI call, parsing, shouldPush
src/learning.ts            Learned notes + prompt shopper state
src/repo.ts                D1 data access
src/telegram.ts            Alert HTML/keyboard, callback parsing, Bot API client
src/bot.ts                 Webhook update handling: owner check, feedback buttons, commands
src/config.ts, src/types.ts, src/util.ts
test/                      Vitest suites with in-memory D1, fake AI/Telegram
```

## Security notes

- Webhook requests must carry `X-Telegram-Bot-Api-Secret-Token` matching `TELEGRAM_WEBHOOK_SECRET` (constant-time
  compare); missing → `403`.
- Bot commands, buttons and admin routes are owner-only. Admin routes require `Authorization: Bearer <ADMIN_KEY>`
  and are disabled (404) when the secret is not set.
- Incoming deal titles are treated as untrusted data in the classifier prompt (isolation instruction + truncation).
- No secrets live in `wrangler.toml`; `.dev.vars` is gitignored.

## Possible next steps

- **Faster polling:** Durable Object alarm every 20–30 s (still on the free plan) to cut alert latency from ~60–70 s.
- **Verdict cache:** `classifications` already stores every verdict; a future option could reuse near-identical deals.
- **Persistent activity log:** Telegram `callback_query` + commands are handled per update; a rolling chat log is optional.
- **More model control:** per-category thresholds or quiet hours if alerts get noisy.
