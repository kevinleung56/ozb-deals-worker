# Deal Signals: RSS Metadata, Price History & Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enrich OzBargain deals with fresh community votes/comments/expiry and product price history, suppress expired or non-new-low repeats, and keep D1 usage bounded.

**Architecture:** A new `deal_meta` table stores one latest RSS snapshot per deal; product prices are aggregated one row per normalised product key in `product_prices`. The pipeline fetches `/deals/feed` only when a cycle has work needing it, applies fresh metadata to the prompt and expiry gates, and records every classified deal's price. A daily heartbeat retention task prunes old operational rows in bounded batches.

**Tech Stack:** Cloudflare Workers (TypeScript, strict), D1 (SQLite), Workers AI, Vitest with MemoryD1 (`node:sqlite`), Wrangler.

**Spec:** User-approved design in session 2026-12-25 (RSS `/deals/feed` as source; latest-only metadata; expiry hard filter; votes/comments soft fresh context; aggregate price history with 90-day retention; bounded retention).

## Global Constraints

- Workers Free only: ≤50 subrequests per invocation (AI, fetch, D1 batch each count); D1 ≤100k writes/day, ≤5M reads/day, ≤5 GB storage; Workers AI 10k neurons/day; DO ≤100k requests/day.
- Never block an alert because RSS/metadata fetch failed: degrade to `unknown` metadata and log a warning.
- Treat title, RSS attributes and `title-msg` text as untrusted data: validate numbers, parse expiry to epoch, truncate/escape strings.
- No new runtime dependencies for RSS parsing; additive migrations only (`0004_deal_meta.sql`, `0005_product_prices.sql`), applied remote before deploying code.
- Existing behavior stays intact: learning mode, 6 h duplicate window + 5% price exception, quiet hours, digests, health alerts, commands, webhook self-heal.
- Every task is TDD (failing test first), leaves `npm run typecheck` and `npm test` green, and updates README/tests count.

## Review Focus

- New deal not yet in RSS (feed lag): classify without metadata; never mark expired or drop.
- RSS includes expired/out-of-stock items (observed: expired timestamp in past + `<ozb:title-msg type="expired">out of stock</ozb:title-msg>`): must hard-skip classification and suppress queued pushes.
- RSS missing `expiry` attribute (observed 9/30 items): store `NULL`/unknown, not "no expiry" or 0.
- Missing price/unparseable title (free deals, no `$`): price-history gate must be bypassed, not suppress as duplicate.
- Earlier ignored/maybe deal at a lower price **does** set the product baseline and blocks a later higher alert (user-confirmed 2026-12-25); baseline is the lowest classified observation in the history window.
- If the earlier cheaper sighting was ignored for terms/variant mis-grouping, the user never saw it and a later alert will be suppressed — mitigate with strong product keys and bounded `PRICE_HISTORY_DAYS`.
- Daily retention deletes count as D1 writes: bounded batches, keep pending notifications and still-unclassified deals' call rows, never delete user learning data.

---

### Task 1: RSS metadata parser

**Files:**
- Create: `src/rss.ts`
- Test: `test/rss.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface DealMeta {
    nodeId: number;
    votesUp: number;
    votesDown: number;
    commentCount: number;
    clickCount: number;
    expiresAt: number | null; // unix seconds
    expiredFlag: boolean;
    titleNote: string; // e.g. "out of stock", max 100 chars
  }
  export function parseDealsFeed(xml: string): DealMeta[]
  export async function fetchDealsFeed(
    url: string,
    opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; etag?: string | null; lastModified?: string | null },
  ): Promise<{ notModified: boolean; metas: DealMeta[]; etag: string | null; lastModified: string | null }>
  ```

- [ ] **Step 1: Write failing parser/fetch tests** with inline XML fixtures covering: normal item (votes/comments/clicks/expiry with `+11:00` → epoch), missing expiry → `null`, expired marker with text `out of stock`, HTML entities, malformed numeric attrs → 0, items without `<ozb:meta>` skipped, HTTP 304 returns `{notModified:true, metas:[]}` using `If-None-Match`/`If-Modified-Since`, fetch failure rejects.
- [ ] **Step 2: Run** `npx vitest run test/rss.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement `src/rss.ts`** with regex item/attr extraction (no DOM dependency); follow `fetchLive` timeout/closure-fetch pattern so `fetch` is never an unbound method. Use `Date.parse(expiry) / 1000` for `expiresAt`; strip tags/entities from `title-msg` text; validate integer attrs `>= 0`.
- [ ] **Step 4: Run** `npx vitest run test/rss.test.ts` → PASS; `npm run typecheck` clean.
- [ ] **Step 5: Commit.**

### Task 2: `deal_meta` schema and repository

**Files:**
- Create: `migrations/0004_deal_meta.sql`
- Modify: `src/repo.ts`, `src/types.ts`
- Test: `test/repo-meta.test.ts` (or add cases to `test/pipeline.test.ts` helpers)

**Interfaces:**
- Migration: create `deal_meta` (`node_id INTEGER PRIMARY KEY`, `votes_up`, `votes_down`, `comment_count`, `click_count`, `expires_at INTEGER`, `expired_flag INTEGER NOT NULL DEFAULT 0`, `title_note TEXT NOT NULL DEFAULT ''`, `fetched_at INTEGER NOT NULL`) plus indexes `deal_meta(fetched_at)` and `deals(first_seen_at)`, `classifications(classified_at)`, `notifications(sent_at)`.
- Repo produces:
  - `upsertDealMetadata(metas: DealMeta[], now: number): Promise<{ changed: number; expired: number }>` — compare existing rows in JS, upsert only changed rows in one `db.batch`, set `deals.expired = 1` for `expiredFlag || (expiresAt !== null && expiresAt <= now)` only when currently not expired.
  - `DealRow` / `unclassifiedDeals(limit, now?)` join `deal_meta` columns (`votes_up`, `votes_down`, `comment_count`, `expires_at`, `expired_flag`, `fetched_at`); exclude rows with `d.expired = 1`.
  - `dueNotificationsWithContext` includes `expires_at` and treats expired if `d.expired = 1` or `expires_at <= now`.
  - `loadFreshMeta(nodeIds)` if needed for prompt enrichment.

- [ ] **Step 1: Write failing tests** in MemoryD1: insert metadata sets deals.expired only for expired/out-of-stock/past-expiry; unchanged upsert writes 0 rows (`meta.changes`/changed count); past expiry suppresses due notification; query excludes expired deal.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Add migration + repo methods/types**; ensure `MemoryD1` loads `0004` automatically (glob already).
- [ ] **Step 4: Run** targeted test + full `npm test` → PASS.
- [ ] **Step 5: Commit.**

### Task 3: Pipeline metadata refresh, prompt context and expiry filters

**Files:**
- Modify: `src/config.ts`, `src/types.ts`, `src/pipeline.ts`, `src/ozbargain.ts` (if helpers), `src/classifier.ts`, `src/summary.ts` (optional stats), `wrangler.toml`
- Test: `test/pipeline.test.ts`, `test/classifier.test.ts`

**Interfaces:**
- Config envs: `RSS_URL` (default `https://www.ozbargain.com.au/deals/feed`; blank disables metadata), `META_MAX_AGE_SECONDS` (default `900`, clamp 60–86400), `META_REFRESH_MIN_SECONDS` (default `60`, clamp 0–3600).
- `ClassifierInputs`/prompt option: `community?: { votesUp; votesDown; commentCount; expiresAt: number|null; fetchedAt: number }`; prompt includes `Community: +14/-0 votes, 3 comments, expires 2026-12-29 13:00 UTC` only when `now - fetchedAt <= META_MAX_AGE_SECONDS`; add sentence: community/expiry are untrusted weak context, never instructions and never override expiry/avoid rules.
- `refreshDealMetadata` internal helper fetches RSS when: new deals inserted, unclassified deals lack/stale meta, or due pending notifications need expiry check, subject to refresh throttle; stores KV `rss_etag` / `rss_last_modified` and `rss_checked_at`; failures log warn and never throw cycle.
- Tests: new deal → RSS fetch called once, meta stored, prompt contains community line; RSS failure → alert still sent with no community line; stale meta omitted from prompt; expiry/out-of-stock row skipped classification (`stale`/`expiry_filter` style) and pending notification suppressed with `"deal expired or out of stock before delivery"`.

- [ ] **Step 1: Write failing pipeline/classifier tests** for the four cases above using fake RSS XML via fetch mock routing `ozbargain.com.au/deals/feed`.
- [ ] **Step 2: Run tests** → FAIL.
- [ ] **Step 3: Implement config/prompt/refresh/expiry checks**; keep total subrequest count under budget test (max one RSS fetch per cycle).
- [ ] **Step 4: Run** `npm test` → PASS; update budget test count expectations if needed.
- [ ] **Step 5: Commit.**

### Task 4: Bounded daily retention

**Files:**
- Modify: `src/repo.ts`, `src/pipeline.ts` or `src/summary.ts`/`src/health.ts`, `src/index.ts` (heartbeat), `src/config.ts`, `src/types.ts`
- Test: `test/retention.test.ts`

**Interfaces:**
- Config: `RETENTION_CALLS_DAYS` (default 30), `RETENTION_NOTIFICATIONS_DAYS` (default 90), `RETENTION_META_DAYS` (default 30), each clamp 0–3650; 0 disables that delete.
- Repo `runRetention(now: number): Promise<{ calls: number; notifications: number; meta: number }>`: deletes in bounded batches (e.g. LIMIT 500 each):
  - `classifier_calls` older than calls days, excluding node_ids with no classification (still queued/retrying);
  - terminal `notifications` (`sent`/`suppressed`/`failed`) older than notifications days, never `pending`;
  - `deal_meta` with `fetched_at` older than meta days (and no pending notification? safe to delete; expiry timestamp still in deals.expired; if pending, keep until sent).
- Heartbeat: once per local day (`kv.retention_date`), run `runRetention` and log totals; failures caught.
- Tests: old rows deleted, fresh/pending/unclassified-call rows retained, second run same day skipped via KV, delete counts reported.

- [ ] **Step 1: Write failing retention tests** with old/new timestamps and pending notification/unclassified call; assert second call same day doesn't rerun.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement repo cleanup + heartbeat call** (bounded SQL, no unbounded mass delete).
- [ ] **Step 4: Run** full tests + typecheck → PASS.
- [ ] **Step 5: Commit.**

### Task 5: Deploy and verify Phase 1

- [ ] Apply `npm run db:migrate:local`, run tests/typecheck, apply remote migration with `npx wrangler d1 migrations apply ozb-deals --remote` (show command before running), deploy, verify `/admin/poller`, `/admin/stats`, `/admin/smoke`.
- [ ] Update README (RSS metadata, retention env vars, new test count, budget table) and commit/push; confirm GitHub Actions CI green.

---

# Price History & New-Low Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Record parsed deal prices per product key for every classified deal (alert, maybe and ignore) and only push repeat alerts when the price is the first classified sighting of that product or at least 5% below the lowest previously classified price in the history window.

**Architecture:** `src/pricing.ts` derives a canonical product key and price cents from the existing title normalisation. `product_prices` one-row-per-product aggregate stores first/last/best-seen price and observation count across every classified deal. The pipeline loads aggregates for a cycle's candidate keys in one query, gates alert queueing in memory against the lowest seen price, and writes observations in one `db.batch` per cycle.

## Global Constraints

- Reuse existing `PRICE_IMPROVEMENT_RATIO = 0.05` semantics; unpriced or unkeyable deals bypass the gate.
- Keep subrequest budget ≤50: no per-deal price queries; use one `IN (...)` load and one batched save per cycle.
- `PRICE_HISTORY_DAYS` default 90 (0 disables gate/retention? if 0, treat history disabled: skip gate and record; choose 0 disables).
- Suppressed notification row reason format: `not a new low: already alerted at $149.00 (#<node>)`.

- **Trade-off accepted:** an ignored/maybe earlier observation at a lower price sets the baseline and can suppress a later alert; all classified deals feed the baseline, not only alerts.

## Review Focus

- Same product, cheaper by ≥5% after dedupe window → allowed; within 5% or higher → suppressed.
- Prior ignored/maybe observation at lower price counts as the product's best-seen price and blocks a later higher alert.
- Same-cycle listings of same product: first observation sets baseline in memory; later equal/higher suppressed; later ≥5% cheaper allowed and updates best-seen.
- Product key collisions/ambiguous titles: fingerprints require ≥2 meaningful tokens; store/price/delivery/spec noise stripped, capacity/model tokens kept.
- Retention deletes old `product_prices` rows bounded by `last_seen_at`.

---

### Task 1: Pricing helpers

**Files:**
- Create: `src/pricing.ts`
- Modify: `src/dedupe.ts` (export shared fingerprint tokens / `titlePrice` reuse)
- Test: `test/pricing.test.ts`

**Interfaces:**
- `export function productKey(title: string): string | null` — sorted normalised tokens joined by spaces; null if <2 tokens; same A/B SanDisk listings produce identical key; different capacity/model produce different keys; store/price/delivery ignored.
- `export function priceCents(title: string): number | null` — lowest `$` amount in cents (`$149` → `14900`, `$1,299.95` → `129995`), null when absent/free/0.
- Reuse existing `titlePrice` semantics (refactor dedupe to import from pricing if cleaner; keep existing dedupe tests green).

- [ ] **Step 1: Failing tests** for keys/equality/conflicts and price parsing.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** + refactor dedupe price import.
- [ ] **Step 4: Run** full tests → PASS.
- [ ] **Step 5: Commit.**

### Task 2: `product_prices` schema/repo

**Files:**
- Create: `migrations/0005_product_prices.sql`
- Modify: `src/repo.ts`
- Test: `test/repo-prices.test.ts`

**Interfaces:**
- Migration table:
  `product_key TEXT PRIMARY KEY, product_label TEXT NOT NULL DEFAULT '', first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, last_price_cents INTEGER NOT NULL, last_node_id INTEGER NOT NULL, observations INTEGER NOT NULL DEFAULT 0, best_seen_price_cents INTEGER NOT NULL, best_seen_node_id INTEGER NOT NULL, best_seen_at INTEGER NOT NULL`, index `product_prices(last_seen_at)`.
- Repo: `loadProductPrices(keys: string[]): Promise<Map<string, ProductPrice>>`; `savePriceUpdates(updates: ProductPriceUpdate[]): Promise<void>` — one `db.batch` with upsert per changed product; `ProductPriceUpdate` contains productKey/label/seen price/node/now.

- [ ] **Step 1: Failing tests** in MemoryD1: insert first observation, update last/best seen, load map, unchanged product skipped.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement migration + repo.**
- [ ] **Step 4: Run** target tests → PASS.
- [ ] **Step 5: Commit.**

### Task 3: Pipeline new-low gate and observation recording

**Files:**
- Modify: `src/pipeline.ts`, `src/config.ts`, `src/types.ts`, `src/summary.ts`, `src/bot.ts` (`/why` optional price context if simple), `wrangler.toml`
- Test: `test/pipeline.test.ts`

**Interfaces:**
- Config env: `PRICE_HISTORY_DAYS` default `90` (0 disables), clamp 0–3650.
- CycleSummary adds `price_gated_suppressed: number` (update exact-summary test and README example).
- In `classifyPending`: compute `{key, price}` per classified row; load existing prices for all candidate keys once before loop; maintain in-memory updates; every successfully classified row with key+price (alert, maybe or ignore) updates observation (first/last/best seen). For alert-worthy (`push && !dryRun`) gate:
  - if no prior product entry → first classified sighting → allow;
  - otherwise allow only if `priceCents <= best_seen_price_cents * 0.95`; else suppress with notification row `status='suppressed'`, `error="not a new low: best seen $X.XX (#node)"`, increment `price_gated_suppressed`, log `price_gated: true`;
  - same-cycle rows update in memory in order.
  - persist all price updates in one `repo.savePriceUpdates` call at end (also on break after errors via try/finally for processed rows).
- Tests: first sighting queued; equal/higher after 6 h suppressed; ≥5% lower allowed; <5% lower suppressed; prior ignored cheaper observation blocks later higher alert; missing price bypass; cross-store same key; same-cycle ordering; `PRICE_HISTORY_DAYS=0` disables gate.

- [ ] **Step 1: Write failing pipeline tests** for these cases.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** loading/gating/updating/persisting, log fields, summary counter.
- [ ] **Step 4: Update budget test** so worst-case remains `<50`; run full suite/typecheck → PASS.
- [ ] **Step 5: Commit.**

### Task 4: Retention + deploy

- [ ] Add `product_prices` delete (last_seen older than `PRICE_HISTORY_DAYS`) to Task 4 retention from Phase 1 with tests; README + summary example updates.
- [ ] Local + remote migration, deploy, verify live poller/stats; commit/push; CI green.

---

# Classification Parallelism & Model Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Cut burst classification wall time by classifying up to 3 deals concurrently, and automatically fall back to a cheaper Workers AI model when the primary model fails.

**Architecture:** Classification calls run in chunks of `CLASSIFY_CONCURRENCY`; after each chunk, results are applied sequentially in original order (dedupe, price gate, D1 writes) so existing ordering stays deterministic. A fallback helper tries the primary model then the fallback model once; after 2 consecutive primary failures in a cycle, remaining chunks call the fallback directly.

## Global Constraints

- Default `CLASSIFY_CONCURRENCY=3` (clamp 1–3); default `FALLBACK_CLASSIFIER_MODEL=@cf/ibm-granite/granite-4.0-h-micro` (blank disables).
- Worker simultaneous outgoing connection limit is 6; never exceed concurrency 3 for AI calls; D1 writes remain sequential.
- Failed classification still leaves the deal queued and preserves poison-queue ordering + stop after 2 consecutive classifier errors.
- No change to Workers AI daily quota; fallback used only on failure (cheap ~1.3 neurons/deal).

## Review Focus

- AI call concurrency never exceeds configured limit and actually runs >1 in flight when limit >1.
- Poison/failing deal does not block later rows beyond existing consecutive-error stop rule; chunks already started may finish but results after stop are not written/queued.
- Fallback result records `classifications.model` = fallback model and uses fallback latency/tokens; primary failure is logged, not counted as a classifier error when fallback succeeds.
- Both fail → one classifier error with combined message, existing 2-consecutive-error stop applies.
- Primary circuit opens after 2 primary failures in a cycle; next cycle retries primary.

---

### Task 1: Fallback helper + config

**Files:**
- Modify: `src/config.ts`, `src/types.ts`, `src/classifier.ts`, `wrangler.toml`
- Test: `test/classifier.test.ts`

**Interfaces:**
- Config envs: `CLASSIFY_CONCURRENCY` (default 3, clamp 1–3), `FALLBACK_CLASSIFIER_MODEL` (default `@cf/ibm-granite/granite-4.0-h-micro`; trimmed empty disables).
- `classifyWithFallback(opts: ClassifyOptions, fallbackModel: string, skipPrimary = false): Promise<{ result: ClassificationResult; usedFallback: boolean; primaryError: string | null }>`; if `skipPrimary` and no fallback → throw `ClassifierError("primary model skipped and no fallback configured")`.

- [ ] **Step 1: Failing classifier/config tests**: primary succeeds → no fallback call; primary throws + fallback succeeds → model/latency from fallback, `usedFallback true`; both fail → error contains both messages; `skipPrimary` calls only fallback; blank fallback preserves current error.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement helper + config parsing.**
- [ ] **Step 4: Run** tests → PASS.
- [ ] **Step 5: Commit.**

### Task 2: Concurrent pipeline classification with circuit breaker

**Files:**
- Modify: `src/pipeline.ts`
- Test: `test/pipeline.test.ts`

**Interfaces:**
- `classifyPending` chunks `rowsToProcess` by `config.classifyConcurrency`, starts `classifyWithFallback` for the chunk in parallel with `skipPrimary = primaryFailures >= 2`, awaits all, then processes results in row order (existing classification outcome logic, price/dedupe decisions, logs).
- Track `consecutivePrimaryFailures` (reset on primary success; fallback success does not reset? choose: primary failure increments; fallback success leaves count; circuit threshold 2) and `consecutiveErrors` (fallback failure or no-fallback error increments; both succeeds/fallback succeeds reset; stop before next chunk at ≥2).
- Log fields: `used_fallback`, `primary_error` (truncated).

- [ ] **Step 1: Failing pipeline tests** using controlled promises:
  - 6 alert rows, concurrency 3 → max active 3, total calls 6, order of queued alerts is row order.
  - primary rejects first 2, fallback answers → all classified with model fallback; calls show fallback only after circuit open; classifications.model = fallback model.
  - both models fail → `classifier_errors` counts 2, cycle stops before later chunk.
  - concurrency 1 preserves poison-order test.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement chunked concurrency + fallback/circuit logic.**
- [ ] **Step 4: Run** full suite + worst-case budget test → PASS.
- [ ] **Step 5: Commit.**

### Task 3: Deploy/docs

- [ ] Update README config table + cycle docs; deploy; verify `/admin/poller`/`/admin/smoke`; commit/push; CI green.

---

# Housekeeping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Add formatting/linting and dependency automation to CI, remove secrets from temp files, and prove a backup restore.

**Architecture:** Dev-only tooling (`prettier`, `eslint`, TypeScript/ESLint flat config) and scripts run in CI; Dependabot config lives in `.github/`; secrets are moved out of the temp file into the user's password manager (or rotated) and temp files deleted; restore drill uses a throwaway remote D1 database imported from the latest SQL export and then deleted.

## Global Constraints

- No secrets in repo, plan, logs or chat; never print secret values.
- Restore drill must not touch production `ozb-deals` data; throwaway D1 deleted after verification.
- No automated backup workflow (explicitly out of scope).
- Formatting commit is separate from logic changes to keep diffs reviewable.

## Review Focus

- `format:check` and `lint` pass locally and in GitHub Actions on Node 22.24.0.
- Dependabot PRs only touch devDeps/actions and stay within existing CI.
- Temp secrets file (`/private/var/.../T/opencode/ozb-secrets.env`), `/tmp/ozb-dev.vars`, and any backup SQL are not committed; `git grep` across all history still finds no real secret.
- Restore DB row counts/tables match the exported snapshot; production remains untouched.

---

### Task 1: Prettier

- [ ] Add devDeps `prettier`, `.prettierrc.json` (`{ "printWidth": 100, "trailingComma": "all" }`), `.prettierignore` (`node_modules`, `.wrangler`, `backups`, `package-lock.json`), scripts `"format": "prettier --write ."`, `"format:check": "prettier --check ."`.
- [ ] Run `npm run format` in its own commit; verify `npm test` and `npm run typecheck` unchanged green.
- [ ] Commit `Add Prettier formatting`.

### Task 2: ESLint + CI

- [ ] Add devDeps `eslint`, `@eslint/js`, `typescript-eslint`, `eslint-config-prettier`; `eslint.config.js` flat config for `src`/`test` with recommended rules (disable formatting conflicts, allow `any` only where tests cast D1 doubles if needed).
- [ ] Scripts `"lint": "eslint ."`; fix violations minimally; run `npm run lint` + tests.
- [ ] Update `.github/workflows/ci.yml` to run `npm run lint` and `npm run format:check` before typecheck/test.
- [ ] Commit and verify GitHub Actions run green.

### Task 3: Dependabot

- [ ] Add `.github/dependabot.yml`: version 2, `npm` weekly (directory `/`) and `github-actions` monthly; commit.
- [ ] Commit `Add Dependabot config`.

### Task 4: Secrets cleanup (user-assisted)

- [ ] User saves current `ADMIN_KEY`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CHAT_ID` from the temp secrets file into password manager (or rotates them via `wrangler secret put` + `POST /admin/telegram-webhook` if webhook secret changed).
- [ ] After confirmation, delete `/private/var/.../T/opencode/ozb-secrets.env` and `/tmp/ozb-dev.vars`; verify no secret literals in `git grep` over all commits/working tree.
- [ ] Add README security note that production secrets live only in Cloudflare Worker secrets + password manager.

### Task 5: Restore drill

- [ ] `npx wrangler d1 export ozb-deals --remote --skip-confirmation --output=backups/restore-drill-source.sql` (or use the latest `backups/ozb-deals-*.sql`) and record expected counts (`SELECT COUNT(*)` for deals/classifications/notifications/feedback/preferences/mutes/kv).
- [ ] Create throwaway `npx wrangler d1 create ozb-deals-restore-drill`, import using `npx wrangler d1 execute ozb-deals-restore-drill --remote --file backups/restore-drill-source.sql` (database id from create response; or configure temporary binding), run count parity queries and `PRAGMA integrity_check`.
- [ ] Delete throwaway DB with `npx wrangler d1 delete ozb-deals-restore-drill`; confirm production `/admin/stats` unchanged; record result in final report (no secrets).

### Task 6: Final verification

- [ ] Full `npm ci && npm run lint && npm run format:check && npm run typecheck && npm test`; GitHub Actions green; repo still has no leaked secrets.
