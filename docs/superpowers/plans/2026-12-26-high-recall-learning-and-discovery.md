# High-Recall Learning Phase and Community-Hot Discovery Lane — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the signal-gated cold-start mode with a 14-day high-recall learning phase, and add a permanent community-hot discovery lane that pushes fast-upvoted deals regardless of taste verdict.

**Architecture:** Learning phase is a KV timestamp (`learning_started_at`) read once per cycle; during the phase the classifier prompt is permissive and both `alert` and `maybe` verdicts are queued at the normal daily cap. Community-hot detection is a pure evaluator in a new `src/discovery.ts`, fed by existing RSS metadata refreshed more often while fresh deals are within the hot window, and queues notifications with a `discovery` flag in `alert_context`.

**Tech Stack:** TypeScript (strict), Cloudflare Workers + D1 + KV, Workers AI, Telegram Bot API, Vitest with in-memory D1.

**Spec:** `docs/superpowers/specs/2026-12-26-high-recall-learning-and-community-hot-design.md`

## Global Constraints

- Workers Free only: ≤50 subrequests per invocation; D1 queries, fetches, AI calls and Telegram calls each count.
- No new dependencies, no D1 migrations (existing `kv`, `notifications.alert_context`, `deal_meta`, `classifications` suffice).
- Treat deal title/store as untrusted; generated discovery label text uses validated numeric columns only.
- Silence/unrated is never counted as negative feedback; learning phase ends only by time.
- Discovery pushes still obey expired/stale, muted store, duplicate suppression, new-low price gate, quiet hours and `MAX_PUSHES_PER_DAY`.
- Remove `COLD_START_MAX_PUSHES_PER_DAY` everywhere.
- Each task ends with `npm test` and `npm run typecheck` green and a commit.

## Review Focus

- `/clear confirm` must restart the 14-day clock, and a missing KV key must initialize at `now` exactly once (not reset every cycle).
- `maybe` verdicts queued during the learning phase must not also create a pending maybe-recheck that could later double-queue.
- A hot deal with verdict `ignore` must still push, while muted store, duplicate, price-gated, expired or already-notified deals must not.
- Re-running hot evaluation on the same deal every cycle must not duplicate notifications and must stop once the hot window has passed.
- A deal with high upvotes *and* high downvotes must still push from the raw-upvote rule, labelled controversial; comments alone must never trigger.

---

### Task 1: Learning phase config, time-boxed state and high-recall push rule

**Files:**
- Modify: `src/config.ts`, `src/learning.ts`, `src/classifier.ts`, `src/pipeline.ts`, `src/bot.ts`, `src/types.ts`, `wrangler.toml`
- Test: `test/learning.test.ts`, `test/classifier.test.ts`, `test/bot.test.ts`, `test/pipeline.test.ts`, `test/helpers.ts`

**Interfaces:**
- `AppConfig.learningPhaseDays: number`; remove `AppConfig.coldStartMaxPushesPerDay`.
- `export interface LearningPhase { active: boolean; startedAt: number | null; endsAt: number | null; day: number }`
- `export function learningPhaseInfo(startedAt: number | null, days: number, now: number): LearningPhase` — inactive when `days <= 0`, `startedAt === null`, or `now >= startedAt + days*86400`; otherwise `day = clamp(floor((now - startedAt)/86400) + 1, 1, days)`.
- `export function learningPushEligible(result: Pick<ClassificationResult, "verdict" | "confidence">, minConfidence: number): boolean` — true for `maybe` at any confidence, or `alert` at `confidence >= minConfidence`.
- `resolveLearningPhase(repo, config, now)` in `pipeline.ts` (private) — if `learningPhaseDays > 0` read `getIntKV("learning_started_at")`, write `now` if absent, return `learningPhaseInfo(...)`.
- `classifyPending(..., learning: LearningPhase)` and `flushNotifications(..., learning: LearningPhase)` take the resolved phase.

- [ ] **Step 1: Write failing tests** in `test/learning.test.ts` for `learningPhaseInfo` (starts day 1 at `startedAt`, day 14 at `startedAt + 13*86400`, inactive at `startedAt + 14*86400`, inactive for `days=0` or `startedAt=null`) and `learningPushEligible` (`maybe` always true; `alert` true at threshold and false below; `ignore` false). In `test/classifier.test.ts` update config tests: `LEARNING_PHASE_DAYS` defaults to 14 and `0` disables, `COLD_START_MAX_PUSHES_PER_DAY` no longer affects anything. Replace learning-prompt assertions with onboarding wording.
- [ ] **Step 2: Run** `npx vitest run test/learning.test.ts test/classifier.test.ts` → new tests fail.
- [ ] **Step 3: Implement config and learning helpers.** In `config.ts` parse `LEARNING_PHASE_DAYS` (default 14, clamp 0–365) and delete `coldStartMaxPushesPerDay`. In `learning.ts` add the two functions above and remove `isLearningMode`; keep `hasBaseProfile` and prompt-building unchanged.
- [ ] **Step 4: Update classifier prompt.** In `buildClassifierMessages`, the `learningMode` branch says it is an onboarding phase: use any profile/feedback present, lean permissive; `alert` for a clear good match or standout bargain; `maybe` generously for anything plausible or decent value that is worth a look (it will be shown); `ignore` for anti-spam. Keep the JSON schema and remaining fields unchanged.
- [ ] **Step 5: Wire pipeline.** In `runCycle`, resolve phase once after taking the lock and pass it to `classifyPending` and `flushNotifications`. In `classifyPending`, use `learning.active ? learningPushEligible(result, config.alertMinConfidence) : shouldPush(result, config.alertMinConfidence)`. Set `maybeRecheckAt` only when `result.verdict === "maybe" && !queued && !config.dryRun && config.maybeRecheckSeconds > 0`. In `flushNotifications`, drop the `hasShopperSignals`/cold-start cap logic; `pushCap = config.maxPushesPerDay`; pass `{ learningMode: learning.active }` to `sendAlert`.
- [ ] **Step 6: Update `/stats`, `/clear confirm` and alert hint.** In `repo.stats()` include `learning_started_at: await this.getIntKV("learning_started_at")`. In `bot.ts` `formatStats(data, config, now)` prints `Learning phase: day N of M (ends YYYY-MM-DD)` when active or `Learning phase: off`. `case "clear"` success writes `learning_started_at = now` (when phase days > 0); reply mentions the learning phase restarts. Update Telegram hint to `Onboarding — tap 👍 or 👎 to teach me.` and update `HELP_TEXT`/`BOT_COMMANDS` wording where they say learning mode.
- [ ] **Step 7: Update tests and helpers** (`makeConfig` overrides, bot stats/clear expectations, pipeline learning tests now use `learningPhaseDays` + absent KV key; alert hint text).
- [ ] **Step 8: Verify and commit:** `npm test && npm run typecheck && npm run lint`; remove `COLD_START_MAX_PUSHES_PER_DAY` from `wrangler.toml` vars/comments and update its comments to `LEARNING_PHASE_DAYS = "14"`. Commit the task.

### Task 2: Discovery evaluator, types and alert rendering

**Files:**
- Create: `src/discovery.ts`
- Modify: `src/types.ts`, `src/telegram.ts`
- Test: `test/discovery.test.ts` (new), `test/telegram.test.ts`

**Interfaces:**
- `src/types.ts`:
  ```ts
  export type DiscoveryTrigger = "upvotes" | "net_fast" | "net_slow" | "discussion";
  export interface DiscoveryInfo {
    trigger: DiscoveryTrigger;
    controversial: boolean;
    votesUp: number;
    votesDown: number;
    commentCount: number;
    ageSeconds: number;
  }
  ```
  `AlertContext.discovery?: DiscoveryInfo | null`.
- `src/discovery.ts`:
  ```ts
  export interface DiscoveryThresholds {
    windowSeconds: number;
    fastSeconds: number;
    minUpvotes: number;
    fastNetVotes: number;
    slowNetVotes: number;
    commentNetVotes: number;
    minComments: number;
    controversialRatio: number;
  }
  export interface HotDealInput {
    postedTs: number;
    votesUp: number;
    votesDown: number;
    commentCount: number;
    now: number;
  }
  export function evaluateHotDeal(input: HotDealInput, t: DiscoveryThresholds): DiscoveryInfo | null;
  export function discoveryLine(info: DiscoveryInfo): string;
  ```
  Trigger priority in `evaluateHotDeal`: `upvotes` when `votesUp >= t.minUpvotes` inside `windowSeconds`; else within `fastSeconds`: `net_fast` when `net >= t.fastNetVotes`, then `discussion` when `net >= t.commentNetVotes && commentCount >= t.minComments`; then `net_slow` when `net >= t.slowNetVotes` inside `windowSeconds`. `controversial = votesUp > 0 && votesDown >= t.controversialRatio * votesUp`. Return `null` outside window or when no rule matches.
  `discoveryLine`: `🔥 Community hot${controversial ? " · controversial" : ""} — +${votesUp}/-${votesDown} votes in ${min} min, ${commentCount} comments` with `min = Math.max(1, Math.round(ageSeconds / 60))`.

- [ ] **Step 1: Write failing tests.** `test/discovery.test.ts` table-driven cases: each trigger, raw 20 upvotes with many downvotes still matches `upvotes` and `controversial: true`, comments alone (high comments, net below thresholds) → null, net negative → null, just outside each window → null, boundary values inclusive, ratio exactly 0.4 controversial. `test/telegram.test.ts`: an alert with `ctx.discovery` includes the discovery line and corroborating community line, and no line when absent.
- [ ] **Step 2: Run** `npx vitest run test/discovery.test.ts test/telegram.test.ts` → fail.
- [ ] **Step 3: Implement** `src/types.ts` additions, `src/discovery.ts` evaluator and formatter, and in `formatAlertHtml` push `htmlEscape(discoveryLine(ctx.discovery))` after the category line when `ctx.discovery` is present.
- [ ] **Step 4: Run** tests → pass. Commit.

### Task 3: Hot discovery config, queue integration and metadata refresh window

**Files:**
- Modify: `src/config.ts`, `src/discovery.ts`, `src/repo.ts`, `src/meta-sync.ts`, `src/pipeline.ts`, `src/bot.ts`, `src/types.ts`, `wrangler.toml`
- Test: `test/pipeline.test.ts`, `test/bot.test.ts`, `test/helpers.ts`, `test/discovery.test.ts`

**Interfaces:**
- `AppConfig`: `hotWindowSeconds` (60 min), `hotFastSeconds` (30 min), `hotMinUpvotes` (20), `hotFastNetVotes` (10), `hotSlowNetVotes` (15), `hotCommentNetVotes` (6), `hotMinComments` (10), `hotControversialRatio` (0.4). Env vars: `HOT_WINDOW_MINUTES`, `HOT_FAST_MINUTES`, `HOT_MIN_UPVOTES`, `HOT_FAST_NET_VOTES`, `HOT_SLOW_NET_VOTES`, `HOT_COMMENT_NET_VOTES`, `HOT_MIN_COMMENTS`, `HOT_CONTROVERSIAL_RATIO`; clamp fast ≤ window, ratio 0–1.
- `CycleSummary.discovery_queued: number` (init 0, log in cycle summary).
- `Repo.hotDiscoveryCandidates(now, windowSeconds, maxMetaAgeSeconds, limit = 10)` returns classified, non-expired, un-notified deals with `posted_ts >= now - windowSeconds` and fresh metadata (`fetched_at >= now - maxMetaAgeSeconds`), joined with classification and `deal_meta` fields.
- `Repo.queueDiscoveryNotification(nodeId, now, contextJson): Promise<boolean>` — batch insert notification `ON CONFLICT DO NOTHING` plus `UPDATE maybe_rechecks SET status = 'discovery' WHERE node_id = ? AND status = 'pending'`; return whether the notification was inserted.
- `Repo.suppressDiscoveryNotification(nodeId, now, reason): Promise<void>` — insert suppressed notification `ON CONFLICT DO NOTHING`.
- `Repo.needsDealMetaRefresh(now, maxAgeSeconds, hotWindowSeconds)` adds a union branch true when any classified, non-expired deal posted within `hotWindowSeconds` has no notification row whose metadata is stale; outer `metaRefreshMinSeconds` throttle remains.
- `processDiscoveryLane(repo, config, now, summary, log)` exported from `src/discovery.ts`, called in `runCycle` after `processMaybeRechecks` and before `flushNotifications`.
- `dueNotificationsWithContext` parses `discovery` from `alert_context` into `AlertContext`.
- `repo.stats` adds `discovery_total` counting notifications whose `alert_context LIKE '%"discovery"%'`; `/stats` shows `Discovery pushes: N`.

- [ ] **Step 1: Write failing tests** in `test/discovery.test.ts` / `test/pipeline.test.ts`: a hot `ignore` deal (20 upvotes within 60 min, no notification) gets queued, sent to Telegram with the discovery line and `summary.discovery_queued === 1`; a hot muted store, duplicate, price-gated, expired, already-notified, unclassified, stale-meta, or out-of-window deal does not queue; running the cycle twice queues only once; a learning-phase maybe that also becomes hot is not double-pushed and its maybe_rechecks row is not left pending; hot push respects daily cap and quiet hours; `needsDealMetaRefresh` triggers a feed fetch for a fresh classified ignored deal and stops after it has a notification; `/stats` shows discovery count and learning phase status.
- [ ] **Step 2: Run** targeted tests → fail.
- [ ] **Step 3: Implement config** parsing for all hot vars; add defaults; update `wrangler.toml` vars.
- [ ] **Step 4: Implement repo methods** and `dueNotificationsWithContext` discovery parsing, stats counter, `needsDealMetaRefresh` branch. Update `meta-sync.ts` call site and `pipeline.ts` runCycle/flush summary wiring.
- [ ] **Step 5: Implement `processDiscoveryLane`** using one `hotDiscoveryCandidates` query, one `listMutes` load, lazy `loadRecentAlerts` and `loadProductPrices` (batched once) for candidates; skip muted stores; evaluate each with thresholds built from config; for duplicate or price-gated candidates write a suppressed notification with a `hot discovery: ...` reason; otherwise build `AlertContext` JSON including `community`, price fields and `discovery`, call `queueDiscoveryNotification`, increment `summary.discovery_queued` and log `community hot deal queued`. Respect `dryRun` (do not queue when `config.dryRun`).
- [ ] **Step 6: Update `/stats` and tests/helpers**, README untouched for now.
- [ ] **Step 7: Verify and commit:** full `npm test`, `npm run typecheck`, `npm run lint`. Commit.

### Task 4: Documentation, full verification and deploy

**Files:**
- Modify: `README.md`
- Test: full suite

- [ ] **Step 1: Update README** — replace the Learning mode section with the 14-day learning phase behaviour, remove `COLD_START_MAX_PUSHES_PER_DAY`, document new `LEARNING_PHASE_DAYS` and `HOT_*` vars, discovery lane trigger table, `discovery_queued`/`discovery_total`, and delete outdated learning-mode claims in pipeline/commands text.
- [ ] **Step 2: Run** `npm test`, `npm run typecheck`, `npm run lint` → all green.
- [ ] **Step 3: Commit docs** and check `git status` clean (leave untracked `.DS_Store` alone).
- [ ] **Step 4: Deploy** via `npx wrangler deploy`, then check `GET https://ozb-deals.ninjakevslol.workers.dev/health` returns `ok: true`.
- [ ] **Step 5: Verify production** by checking the deployed version and tailing logs for a cycle if available; report that `learning_started_at` initializes on the first post-deploy cycle and discovery lane is live.
