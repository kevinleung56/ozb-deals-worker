# High-Recall Learning Phase and Community-Hot Discovery Lane — Design

**Date:** 2026-12-26
**Status:** Draft for review. No code changes yet.

## Intent and why

Today's "learning mode" is low-volume and short-lived: it ends after the first 👍/👎/🔕 or `/want`/`/avoid`/`/mute`, only pushes "standout" broad-appeal deals, and caps pushes at `COLD_START_MAX_PUSHES_PER_DAY` (3/day). The goal is the opposite during onboarding: a new user (or a reset user) should receive plenty of deals to rate so the profile can be built from real reactions, rather than having likely-good deals silently ignored because no profile exists yet.

Two extra points from the user:

- Unrated does **not** mean uninterested. The learning phase is time-boxed, not rating-gated, and silence is never treated as negative feedback.
- The community is often a better signal than the user's own profile. Deals the OzBargain crowd is excited about deserve a push regardless of whether they fit the profile. This **discovery lane** stays on permanently, not just during onboarding.

## Goals

- A 14-day **learning phase** with high recall: push both `alert` and `maybe` deals, at the full normal daily push cap.
- Learning phase ends strictly by elapsed time (14 days), not by a feedback count.
- A permanent **community-hot discovery lane** that pushes hot deals even when the classifier verdict for taste is `ignore`.
- Explicit feedback only: 👍/👎/🔕, `/want`, `/avoid`, `/mute` feed the profile; unrated deals contribute nothing negative.
- Visible state: `/stats` shows whether the learning phase is on and when it ends.

## Non-goals / anti-goals

- No profile-based "outside your usual" wildcard picks. The discovery lane is community-driven only.
- No backfill of old, already-classified deals; both features apply to deals entering the pipeline after deploy.
- No change to which commands exist, other than wording/status updates.
- No change to the feedback-only learning model: no inferred negatives from silence, no click tracking.
- Discovery pushes do not bypass hard filters: expired/stale deals, muted stores, duplicate suppression and the daily push cap still apply.

## Approaches considered

1. **Prompt-only tweak** — make the classifier return `alert` more often while learning.
   Rejected: still bounded by the 3/day cold-start cap, never pushes `maybe`, cannot surface community-hot deals the classifier ignored, and does not fix the "ends on first tap" problem.
2. **Time-boxed learning phase + separate community-hot lane** (chosen) — onboarding changes when and how much gets pushed; the hot lane is a distinct trigger with its own labelled reason. Fits the existing pipeline pieces (classifier verdicts, D1 notifications, RSS metadata).
3. **Per-category or profile-wildcard exploration** — explicitly not wanted. More knobs and harder to explain why a deal arrived.

## How it works

### Learning phase

- **State:** KV key `learning_started_at` (unix seconds). If missing on a cycle, set it to `now` (so deploying this on the live account starts a fresh 14-day phase). `/clear confirm` resets it to `now`. `LEARNING_PHASE_DAYS` (default `14`, `0` disables the phase) controls the duration.
- **Active condition:** `now < learning_started_at + LEARNING_PHASE_DAYS * 86400`. Independent of feedback count and of whether the base `PROFILE_*` vars are set.
- **Prompt:** update the classifier instructions so the "learning mode" wording no longer claims there is no profile/feedback. During the learning phase the prompt says it is onboarding: use whatever profile/feedback exists, but err toward `alert`/`maybe` for anything plausibly appealing rather than holding out for a perfect fit. After the phase, the existing picky prompt applies.
- **Push rule:** during the learning phase, queue a notification when
  - `verdict == "alert"` and `confidence >= ALERT_MIN_CONFIDENCE` (unchanged), or
  - `verdict == "maybe"` (regardless of confidence).
- **Existing gates still apply** to these queued notifications: duplicate suppression and the new-low price gate.
- **Maybe rechecks:** when a `maybe` deal was already queued during the learning phase, do not also schedule the delayed maybe-recheck for it (it is already going out).
- **Daily cap:** the effective daily push cap is always `MAX_PUSHES_PER_DAY`. `COLD_START_MAX_PUSHES_PER_DAY` is removed from config, `wrangler.toml`, docs and tests.
- **Status:** `/stats` prints `Learning phase: day N of 14 (ends YYYY-MM-DD)` or `Learning phase: off`. Telegram alert hint during the phase can read `Onboarding — tap 👍 or 👎 to teach me.` `HELP_TEXT` mentions the phase briefly.

### Community-hot discovery lane

**Source of truth:** RSS metadata (`votes_up`, `votes_down`, `comment_count`, `fetched_at`) already used for community context.

**Keeping metadata fresh:** extend metadata sync so that while any eligible deal is still inside the hot evaluation window (posted within `HOT_WATCH_MINUTES`, default 60), RSS is refreshed at most every `META_REFRESH_MIN_SECONDS` (default 60 s). This is a single conditional fetch in cycles that need it, not a new request path. Existing ETag/Last-Modified handling stays.

**Trigger:** evaluated from a metadata snapshot for deals whose age since `posted_ts` is within the short window. A deal is community-hot if any of these holds:

| Condition | Default |
| --- | --- |
| Raw upvotes ≥ `HOT_MIN_UPVOTES` within `HOT_WINDOW_MINUTES` | 20 upvotes in 60 min — always pushes, regardless of downvotes |
| Net votes (up − down) ≥ `HOT_FAST_NET_VOTES` within `HOT_FAST_MINUTES` | +10 in 30 min |
| Net votes ≥ `HOT_SLOW_NET_VOTES` within `HOT_WINDOW_MINUTES` | +15 in 60 min |
| Net votes ≥ `HOT_COMMENT_NET_VOTES` and comments ≥ `HOT_MIN_COMMENTS` within `HOT_FAST_MINUTES` | +6 net with 10 comments in 30 min |

- Downvotes subtract in every net-vote condition. The raw-upvote condition ignores downvotes entirely.
- **Controversial label:** when a hot deal's downvotes ≥ `HOT_CONTROVERSIAL_RATIO` × upvotes (default 0.40), it is still pushed and tagged "Hot · controversial". Otherwise "Community hot".
- Comments never trigger a push on their own; they only support a positive net vote count.

**Evaluation and eligibility:**

- Runs for deals with a classification row (any verdict, including `ignore`) and no existing notification row (sent, queued or suppressed) for that node id. Unclassified deals are picked up on a later cycle after classification.
- Skips muted stores, expired deals, stale deals, and deals already covered by duplicate suppression.
- Respects the existing new-low price gate.
- Queues a normal notification with context flag `discovery: { trigger: "upvotes" | "net_fast" | "net_slow" | "discussion", controversial: boolean }`. It counts against `MAX_PUSHES_PER_DAY`, respects quiet hours, and uses the same retry/suppression handling as alerts.
- Alerts rendered from such a notification add a line above the buttons: `🔥 Community hot` or `🔥 Community hot · controversial`, plus a short reason (e.g. `+24/−11 votes in 18 min`). Buttons, feedback recording and `/why` work unchanged.
- Discovery pushes are logged/counted separately in the cycle summary (`discovery_queued`) and shown in `/admin/stats` and `/stats`.

**Prompt impact:** none required for the discovery lane. The classifier still gives its taste verdict (which may be `ignore`); the lane is a separate, visible override.

## Configuration summary

- Add: `LEARNING_PHASE_DAYS` (14), `HOT_MIN_UPVOTES` (20), `HOT_WINDOW_MINUTES` (60), `HOT_FAST_MINUTES` (30), `HOT_FAST_NET_VOTES` (10), `HOT_SLOW_NET_VOTES` (15), `HOT_COMMENT_NET_VOTES` (6), `HOT_MIN_COMMENTS` (10), `HOT_CONTROVERSIAL_RATIO` (0.4). (Exact naming can be finalised in the plan; defaults above are the behaviour.)
- Remove: `COLD_START_MAX_PUSHES_PER_DAY`.
- `LEARNING_PHASE_DAYS=0` disables onboarding high-recall; hot thresholds with all limits effectively disabled by very high values.

## Constraints and costs

- Still Workers Free: no new D1 tables or migrations; learning phase uses existing KV, discovery uses existing notifications/classifications and RSS metadata. Hot-window metadata refresh adds at most one RSS fetch in affected cycles, within the 50-subrequest budget.
- No new dependencies.
- Messaging treats deal title/store as untrusted data; discovery reason text is generated from validated numeric columns only.

## Testing

- Learning phase: active before 14 days, inactive at/after; initialises on first cycle; `/clear confirm` resets; `0` disables; no dependence on feedback count and silence never produces negative examples.
- Push rule: `maybe` queued and `alert` queued at threshold during learning; after learning only alert at threshold; no maybe-recheck scheduled for a queued learning-phase maybe; caps use `MAX_PUSHES_PER_DAY`.
- Discovery: table-driven trigger tests for each condition, downvote subtraction, raw-upvote override, controversial ratio, comments-only does not trigger, window boundaries, already-notified/unclassified/muted/expired/duplicate/price-gated exclusions, cap and quiet-hours behaviour, label rendering, summary/stats counts.
- Metadata refresh: RSS is refreshed for deals inside the hot window at the configured cadence, and not otherwise.
- Full `npm test`, `npm run typecheck`, lint and the existing subrequest-budget tests stay green; README updated.

## What is left to the builder

- Exact config variable names and internal function/module placement (likely a new `discovery.ts` plus helpers in `learning.ts`, with `pipeline.ts` and `meta-sync.ts` wiring).
- Query shape for hot candidates in `repo.ts` and how the evaluation is batched to stay within subrequest limits.
- Alert context/notification JSON shape for discovery flags and label wording details.
