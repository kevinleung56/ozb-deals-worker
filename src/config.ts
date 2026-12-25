/** Runtime config built from Worker bindings + vars. */
import type { Env, Profile } from "./types";

export const DEFAULT_LIVE_URL =
  "https://www.ozbargain.com.au/api/live?disable=comments%2Cvotes%2Cwiki&types=Forum%2CComp%2CAd";

export const DEFAULT_CLASSIFIER_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";

export const DEFAULT_PROFILE: Profile = {
  about:
    "I am in Australia and I like genuine bargains on tech, gadgets, home tech, tools and things I will actually use. I care about real discounts and good value, not marketing.",
  want: [
    "Computers, monitors, components, storage, networking and accessories",
    "Phones, tablets, smart watches, audio, headphones, speakers and TVs",
    "Cameras, lenses, drones and photography gear",
    "Smart home, home automation, home improvement and kitchen appliances",
    "Coffee gear and kitchen gadgets",
    "Power tools, hand tools, 3D printing, electronics and maker gear",
    "PC and console gaming deals and PC/console free games (not mobile app freebies)",
  ],
  avoid: [
    "Groceries, food and drinks (unless a very notable household staple deal)",
    "Fashion, clothing, shoes, bags and jewellery",
    "Beauty, health supplements and fitness memberships",
    "Credit cards, insurance, banking, investments and gift-card-only promos",
    "Competitions, ads, surveys, spend-to-get promotions and referral spam",
    "Mobile app freebies and generic app-store rewards",
  ],
};

export interface AppConfig {
  liveUrl: string;
  feedTimeoutMs: number;
  classifierModel: string;
  aiTimeoutMs: number;
  alertMinConfidence: number;
  maxPushesPerDay: number;
  maxAlertAgeSeconds: number;
  initialLookbackSeconds: number;
  maxClassifyPerCycle: number;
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

export function loadConfig(env: Env): AppConfig {
  return {
    liveUrl: env.LIVE_URL?.trim() || DEFAULT_LIVE_URL,
    feedTimeoutMs: 15_000,
    classifierModel: env.CLASSIFIER_MODEL?.trim() || DEFAULT_CLASSIFIER_MODEL,
    aiTimeoutMs: 25_000,
    alertMinConfidence: clamp(num(env.ALERT_MIN_CONFIDENCE, 0.6), 0, 1),
    maxPushesPerDay: Math.max(1, Math.floor(num(env.MAX_PUSHES_PER_DAY, 15))),
    maxAlertAgeSeconds: Math.max(0, Math.floor(num(env.MAX_ALERT_AGE_SECONDS, 7200))),
    initialLookbackSeconds: Math.max(60, Math.floor(num(env.INITIAL_LOOKBACK_SECONDS, 180))),
    // Workers Free allows 50 subrequests per invocation and D1 queries count as
    // subrequests. A worst-case cycle costs roughly 11 + 2*classified + 2*notified
    // subrequests (feed fetch + batched DB writes), so 6 + 8 stays under the cap
    // even if the AI model needs a schema-fallback retry. Raising these values is
    // possible but check the subrequest budget first.
    maxClassifyPerCycle: clamp(Math.floor(num(env.MAX_CLASSIFY_PER_CYCLE, 6)), 1, 20),
    maxNotifyPerCycle: clamp(Math.floor(num(env.MAX_NOTIFY_PER_CYCLE, 8)), 1, 25),
    maxPushAttempts: Math.max(1, Math.floor(num(env.MAX_PUSH_ATTEMPTS, 3))),
    // Durable Object alarm cadence. Free plan: 100k DO requests/day (alarms
    // included), so 20 s = 4,320 alarms/day leaves plenty of room; min 10 s.
    pollIntervalSeconds: clamp(Math.floor(num(env.POLL_INTERVAL_SECONDS, 20)), 10, 60),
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
