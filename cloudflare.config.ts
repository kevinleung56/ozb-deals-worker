import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

/**
 * NOTE: `migrations_dir` from wrangler.toml has no cloudflare.config.ts
 * equivalent; run D1 migrations with `cf d1 migrations apply <database-id>`
 * (defaults to ./migrations).
 */

export default defineConfig({
  worker: {
    name: "ozb-deals",
    compatibilityDate: "2026-12-23",
    entrypoint: "src/index.ts",
    workersDev: true,
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
    ],
    env: {
      CLASSIFIER_MODEL: bindings.text("@cf/mistralai/mistral-small-3.1-24b-instruct"),
      CLASSIFY_CONCURRENCY: bindings.text("3"),
      FALLBACK_CLASSIFIER_MODEL: bindings.text("@cf/ibm-granite/granite-4.0-h-micro"),
      ALERT_MIN_CONFIDENCE: bindings.text("0.6"),
      MAX_PUSHES_PER_DAY: bindings.text("15"),
      LEARNING_PHASE_DAYS: bindings.text("14"),
      HOT_WINDOW_MINUTES: bindings.text("60"),
      HOT_FAST_MINUTES: bindings.text("30"),
      HOT_MIN_UPVOTES: bindings.text("20"),
      HOT_FAST_NET_VOTES: bindings.text("10"),
      HOT_SLOW_NET_VOTES: bindings.text("15"),
      HOT_COMMENT_NET_VOTES: bindings.text("6"),
      HOT_MIN_COMMENTS: bindings.text("10"),
      HOT_CONTROVERSIAL_RATIO: bindings.text("0.4"),
      DUPLICATE_WINDOW_HOURS: bindings.text("6"),
      PUBLIC_BASE_URL: bindings.text("https://ozb-deals.ninjakevslol.workers.dev"),
      WEBHOOK_CHECK_INTERVAL_SECONDS: bindings.text("300"),
      HEALTH_ALERT_COOLDOWN_SECONDS: bindings.text("3600"),
      TIMEZONE: bindings.text("Australia/Sydney"),
      QUIET_HOURS_START: bindings.text("23"),
      QUIET_HOURS_END: bindings.text("7"),
      DIGEST_HOUR: bindings.text("8"),
      WEEKLY_SUMMARY_DAY: bindings.text("1"),
      WEEKLY_SUMMARY_HOUR: bindings.text("9"),
      RSS_URL: bindings.text("https://www.ozbargain.com.au/deals/feed"),
      META_MAX_AGE_SECONDS: bindings.text("900"),
      META_REFRESH_MIN_SECONDS: bindings.text("60"),
      RETENTION_CALLS_DAYS: bindings.text("30"),
      RETENTION_NOTIFICATIONS_DAYS: bindings.text("90"),
      RETENTION_META_DAYS: bindings.text("30"),
      PRICE_HISTORY_DAYS: bindings.text("90"),
      MAYBE_RECHECK_SECONDS: bindings.text("1800"),
      MAX_ALERT_AGE_SECONDS: bindings.text("7200"),
      INITIAL_LOOKBACK_SECONDS: bindings.text("180"),
      MAX_CLASSIFY_PER_CYCLE: bindings.text("6"),
      MAX_CLASSIFY_PER_DAY: bindings.text("300"),
      MAX_NOTIFY_PER_CYCLE: bindings.text("8"),
      MAX_PUSH_ATTEMPTS: bindings.text("3"),
      POLL_INTERVAL_SECONDS: bindings.text("20"),
      LIVE_URL: bindings.text(
        "https://www.ozbargain.com.au/api/live?disable=comments%2Cvotes%2Cwiki&types=Forum%2CComp%2CAd",
      ),
      DB: bindings.d1({
        name: "ozb-deals",
        id: "65c27b01-7a77-4d22-b879-1d5c399f2185",
      }),
      POLLER: bindings.durableObject({
        /**
         * cf migrate: `POLLER` binds to `DealPoller`, which this Worker exports. Use `exports.DealPoller` from `cloudflare:workers` (or `ctx.exports.DealPoller`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `POLLER` from `worker.env`.
         * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
         */
        worker: "ozb-deals",
        exportName: "DealPoller",
      }),
      AI: bindings.ai({}),
    },
    exports: {
      DealPoller: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
