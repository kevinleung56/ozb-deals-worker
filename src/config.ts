/** Runtime config built from Worker bindings + vars. */
import type { Env, Profile } from "./types";
import { DEFAULT_TIMEZONE, isValidTimeZone } from "./schedule";

export const DEFAULT_LIVE_URL =
  "https://www.ozbargain.com.au/api/live?disable=comments%2Cvotes%2Cwiki&types=Forum%2CComp%2CAd";

export const DEFAULT_RSS_URL = "https://www.ozbargain.com.au/deals/feed";

export const DEFAULT_CLASSIFIER_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";
export const DEFAULT_FALLBACK_CLASSIFIER_MODEL = "@cf/ibm-granite/granite-4.0-h-micro";

// No baked-in taste: the profile starts blank and is learned from 👍/👎 taps,
// /want, /avoid and mutes. Optional PROFILE_* env vars can seed a base profile.
export const DEFAULT_PROFILE: Profile = { about: "", want: [], avoid: [] };

export interface AppConfig {
  liveUrl: string;
  feedTimeoutMs: number;
  classifierModel: string;
  classifyConcurrency: number;
  fallbackClassifierModel: string;
  aiTimeoutMs: number;
  alertMinConfidence: number;
  maxPushesPerDay: number;
  learningPhaseDays: number;
  hotWindowSeconds: number;
  hotFastSeconds: number;
  hotMinUpvotes: number;
  hotFastNetVotes: number;
  hotSlowNetVotes: number;
  hotCommentNetVotes: number;
  hotMinComments: number;
  hotControversialRatio: number;
  duplicateWindowHours: number;
  verdictCacheHours: number;
  publicBaseUrl: string;
  webhookCheckIntervalSeconds: number;
  healthAlertCooldownSeconds: number;
  timeZone: string;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
  digestHour: number | null;
  weeklySummaryWeekday: number | null;
  weeklySummaryHour: number | null;
  maxAlertAgeSeconds: number;
  rssUrl: string;
  metaMaxAgeSeconds: number;
  metaRefreshMinSeconds: number;
  retentionCallsDays: number;
  retentionNotificationsDays: number;
  retentionMetaDays: number;
  retentionDealsDays: number;
  priceHistoryDays: number;
  maybeRecheckSeconds: number;
  initialLookbackSeconds: number;
  maxClassifyPerCycle: number;
  maxClassifyPerDay: number;
  maxNotifyPerCycle: number;
  maxPushAttempts: number;
  pollIntervalSeconds: number;
  cycleLockSeconds: number;
  profile: Profile;
  dryRun: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  telegramWebhookSecret: string;
  adminKey: string;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseHour(value: string | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) return fallback;
  return parsed;
}

function parseWeekday(value: string | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 6) return fallback;
  return parsed;
}

export function loadConfig(env: Env): AppConfig {
  const rawTimeZone = env.TIMEZONE?.trim() ?? "";
  const timeZone = rawTimeZone && isValidTimeZone(rawTimeZone) ? rawTimeZone : DEFAULT_TIMEZONE;
  const hotWindowSeconds = clamp(Math.floor(num(env.HOT_WINDOW_MINUTES, 60)), 5, 240) * 60;
  const hotFastSeconds = Math.min(
    hotWindowSeconds,
    clamp(Math.floor(num(env.HOT_FAST_MINUTES, 30)), 1, 240) * 60,
  );
  return {
    liveUrl: env.LIVE_URL?.trim() || DEFAULT_LIVE_URL,
    feedTimeoutMs: 15_000,
    classifierModel: env.CLASSIFIER_MODEL?.trim() || DEFAULT_CLASSIFIER_MODEL,
    classifyConcurrency: clamp(Math.floor(num(env.CLASSIFY_CONCURRENCY, 3)), 1, 3),
    fallbackClassifierModel:
      env.FALLBACK_CLASSIFIER_MODEL === undefined
        ? DEFAULT_FALLBACK_CLASSIFIER_MODEL
        : env.FALLBACK_CLASSIFIER_MODEL.trim(),
    aiTimeoutMs: 25_000,
    alertMinConfidence: clamp(num(env.ALERT_MIN_CONFIDENCE, 0.6), 0, 1),
    maxPushesPerDay: Math.max(1, Math.floor(num(env.MAX_PUSHES_PER_DAY, 15))),
    // Time-boxed onboarding: broad high-recall pushes for this many days after
    // first run or /clear confirm, independent of how many deals are rated.
    learningPhaseDays: clamp(Math.floor(num(env.LEARNING_PHASE_DAYS, 14)), 0, 365),
    // Community-hot discovery lane thresholds (all optional, tunable vars).
    hotWindowSeconds,
    hotFastSeconds,
    hotMinUpvotes: clamp(Math.floor(num(env.HOT_MIN_UPVOTES, 20)), 1, 1000),
    hotFastNetVotes: clamp(Math.floor(num(env.HOT_FAST_NET_VOTES, 10)), 1, 1000),
    hotSlowNetVotes: clamp(Math.floor(num(env.HOT_SLOW_NET_VOTES, 15)), 1, 1000),
    hotCommentNetVotes: clamp(Math.floor(num(env.HOT_COMMENT_NET_VOTES, 6)), 1, 1000),
    hotMinComments: clamp(Math.floor(num(env.HOT_MIN_COMMENTS, 10)), 1, 1000),
    hotControversialRatio: clamp(num(env.HOT_CONTROVERSIAL_RATIO, 0.4), 0, 1),
    // Suppress near-duplicate alert pushes against alerts sent (or still queued)
    // within this many hours. 0 disables duplicate suppression.
    duplicateWindowHours: clamp(Math.floor(num(env.DUPLICATE_WINDOW_HOURS, 6)), 0, 168),
    // Reuse recent near-identical-title verdicts instead of calling AI (0 disables).
    verdictCacheHours: clamp(Math.floor(num(env.VERDICT_CACHE_HOURS, 24)), 0, 720),
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, ""),
    // How often the cron heartbeat checks/re-registers the Telegram webhook (0 disables).
    webhookCheckIntervalSeconds: clamp(
      Math.floor(num(env.WEBHOOK_CHECK_INTERVAL_SECONDS, 300)),
      0,
      3600,
    ),
    // Minimum gap between repeated admin health alerts for the same problem.
    healthAlertCooldownSeconds: clamp(
      Math.floor(num(env.HEALTH_ALERT_COOLDOWN_SECONDS, 3600)),
      60,
      86_400,
    ),
    timeZone,
    // Quiet hours defer alert pushes until the window ends (start === end disables).
    quietHoursStart: parseHour(env.QUIET_HOURS_START, 23),
    quietHoursEnd: parseHour(env.QUIET_HOURS_END, 7),
    // Daily digest hour (local time; empty disables), weekly summary day/hour (0 = Sunday).
    digestHour: parseHour(env.DIGEST_HOUR, 8),
    weeklySummaryWeekday: parseWeekday(env.WEEKLY_SUMMARY_DAY, 1),
    weeklySummaryHour: parseHour(env.WEEKLY_SUMMARY_HOUR, 9),
    maxAlertAgeSeconds: Math.max(0, Math.floor(num(env.MAX_ALERT_AGE_SECONDS, 7200))),
    // RSS deal feed (votes/comments/expiry); blank disables metadata enrichment.
    rssUrl: (env.RSS_URL ?? "").trim(),
    metaMaxAgeSeconds: clamp(Math.floor(num(env.META_MAX_AGE_SECONDS, 900)), 60, 86_400),
    metaRefreshMinSeconds: clamp(Math.floor(num(env.META_REFRESH_MIN_SECONDS, 60)), 0, 3600),
    // Operational retention (days; 0 disables that cleanup).
    retentionCallsDays: clamp(Math.floor(num(env.RETENTION_CALLS_DAYS, 30)), 0, 3650),
    retentionNotificationsDays: clamp(
      Math.floor(num(env.RETENTION_NOTIFICATIONS_DAYS, 90)),
      0,
      3650,
    ),
    retentionMetaDays: clamp(Math.floor(num(env.RETENTION_META_DAYS, 30)), 0, 3650),
    retentionDealsDays: clamp(Math.floor(num(env.RETENTION_DEALS_DAYS, 90)), 0, 3650),
    // Days a product's price baseline is kept (0 disables the price gate/history).
    priceHistoryDays: clamp(Math.floor(num(env.PRICE_HISTORY_DAYS, 90)), 0, 3650),
    // Second pass for `maybe` deals after votes/comments mature (0 disables).
    maybeRecheckSeconds: clamp(Math.floor(num(env.MAYBE_RECHECK_SECONDS, 1800)), 0, 86_400),
    initialLookbackSeconds: Math.max(60, Math.floor(num(env.INITIAL_LOOKBACK_SECONDS, 180))),
    // Workers Free allows 50 subrequests per invocation and D1 queries count as
    // subrequests. A worst-case cycle costs roughly 11 + 2*classified + 2*notified
    // subrequests (feed fetch + batched DB writes), so 6 + 8 stays under the cap
    // even if the AI model needs a schema-fallback retry. Raising these values is
    // possible but check the subrequest budget first.
    maxClassifyPerCycle: clamp(Math.floor(num(env.MAX_CLASSIFY_PER_CYCLE, 6)), 1, 20),
    // Rolling UTC-day cap on successful AI classifications (~25 neurons/deal;
    // 300 ≈ 7.5k of the 10k daily free neurons). 0 disables the guard.
    maxClassifyPerDay: clamp(Math.floor(num(env.MAX_CLASSIFY_PER_DAY, 300)), 0, 10_000),
    maxNotifyPerCycle: clamp(Math.floor(num(env.MAX_NOTIFY_PER_CYCLE, 8)), 1, 25),
    maxPushAttempts: Math.max(1, Math.floor(num(env.MAX_PUSH_ATTEMPTS, 3))),
    // Durable Object alarm cadence. Free plan: 100k DO requests/day (alarms
    // included), so 10 s = 8,640 alarms/day still leaves plenty of room; min 10 s.
    pollIntervalSeconds: clamp(Math.floor(num(env.POLL_INTERVAL_SECONDS, 10)), 10, 60),
    cycleLockSeconds: 55,
    profile: {
      about: env.PROFILE_ABOUT?.trim() || DEFAULT_PROFILE.about,
      want: env.PROFILE_WANT !== undefined ? splitList(env.PROFILE_WANT) : DEFAULT_PROFILE.want,
      avoid: env.PROFILE_AVOID !== undefined ? splitList(env.PROFILE_AVOID) : DEFAULT_PROFILE.avoid,
    },
    dryRun: ["1", "true", "yes", "on"].includes((env.DRY_RUN ?? "").trim().toLowerCase()),
    telegramBotToken: env.TELEGRAM_BOT_TOKEN?.trim() ?? "",
    telegramChatId: env.TELEGRAM_CHAT_ID?.trim() ?? "",
    telegramWebhookSecret: env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "",
    adminKey: env.ADMIN_KEY?.trim() ?? "",
  };
}
