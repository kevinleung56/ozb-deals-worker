/** Health checks + rate-limited admin Telegram alerts. */
import { BOT_COMMANDS } from "./bot";
import type { AppConfig } from "./config";
import { defaultLogger } from "./pipeline";
import { Repo } from "./repo";
import { TelegramClient } from "./telegram";
import type { Env } from "./types";

export interface HealthProblem {
  key: string;
  message: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Send one Telegram warning per problem kind, at most once per
 * HEALTH_ALERT_COOLDOWN_SECONDS. Never throws (health alerting must not break
 * the cron heartbeat).
 */
export async function sendHealthAlerts(
  env: Env,
  config: AppConfig,
  now: number,
  problems: HealthProblem[],
): Promise<string[]> {
  if (problems.length === 0 || !config.telegramBotToken || !config.telegramChatId) return [];
  const unique = new Map<string, HealthProblem>();
  for (const problem of problems) {
    if (!unique.has(problem.key)) unique.set(problem.key, problem);
  }
  const repo = new Repo(env.DB);
  const tg = new TelegramClient(config.telegramBotToken);
  const sent: string[] = [];
  for (const problem of unique.values()) {
    const kvKey = `health_alert:${problem.key}`;
    try {
      const last = await repo.getIntKV(kvKey);
      if (last !== null && now - last < config.healthAlertCooldownSeconds) continue;
      await tg.sendText(config.telegramChatId, `⚠️ ozb-deals: ${problem.message}`);
      await repo.setKV(kvKey, String(now));
      sent.push(problem.key);
    } catch (err) {
      defaultLogger("warn", "health alert failed", { key: problem.key, error: errorMessage(err) });
    }
  }
  return sent;
}

export function commandsHash(): string {
  const payload = JSON.stringify(BOT_COMMANDS);
  let hash = 2166136261;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Register the Telegram "/" command menu; throttled to once per day unless forced. */
export async function syncTelegramCommands(
  env: Env,
  config: AppConfig,
  now: number,
  force = false,
): Promise<boolean> {
  if (!config.telegramBotToken) return false;
  const repo = new Repo(env.DB);
  try {
    if (!force) {
      const last = await repo.getIntKV("telegram_commands_synced_at");
      if (last !== null && now - last < 86_400) return false;
    }
    const tg = new TelegramClient(config.telegramBotToken);
    await tg.setMyCommands(BOT_COMMANDS);
    try {
      await repo.setKV("telegram_commands_synced_at", String(now));
      await repo.setKV("telegram_commands_hash", commandsHash());
    } catch (err) {
      defaultLogger("warn", "could not record command menu sync time", {
        error: errorMessage(err),
      });
    }
    return true;
  } catch (err) {
    defaultLogger("warn", "telegram command menu sync failed", { error: errorMessage(err) });
    return false;
  }
}

export async function autoSyncTelegramCommands(
  env: Env,
  config: AppConfig,
  now: number,
): Promise<boolean> {
  if (!config.telegramBotToken) return false;
  try {
    const repo = new Repo(env.DB);
    if ((await repo.getKV("telegram_commands_hash")) === commandsHash()) return false;
    return await syncTelegramCommands(env, config, now, true);
  } catch {
    return false;
  }
}

/**
 * Throttled check of Telegram's webhook registration. Re-registers automatically
 * when the webhook is missing or points elsewhere (e.g. after a bot token
 * rotation cleared it), and reports recent delivery errors.
 */
export async function checkTelegramWebhook(
  env: Env,
  config: AppConfig,
  now: number,
): Promise<HealthProblem[]> {
  if (
    !config.publicBaseUrl ||
    !config.telegramBotToken ||
    !config.telegramWebhookSecret ||
    config.webhookCheckIntervalSeconds <= 0
  ) {
    return [];
  }
  const repo = new Repo(env.DB);
  let lastChecked: number | null;
  try {
    lastChecked = await repo.getIntKV("webhook_checked_at");
  } catch (err) {
    const message = errorMessage(err);
    defaultLogger("warn", "telegram webhook health check failed", { error: message });
    return [
      { key: "webhook_check_failed", message: `Telegram webhook health check failed: ${message}` },
    ];
  }
  if (lastChecked !== null && now - lastChecked < config.webhookCheckIntervalSeconds) return [];
  try {
    await repo.setKV("webhook_checked_at", String(now));
  } catch (err) {
    defaultLogger("warn", "could not record webhook check time", { error: errorMessage(err) });
  }

  const expected = `${config.publicBaseUrl}/telegram/webhook`;
  const tg = new TelegramClient(config.telegramBotToken);
  try {
    const info = await tg.getWebhookInfo();
    const url = typeof info.url === "string" ? info.url : "";
    if (url !== expected) {
      await tg.setWebhook(expected, config.telegramWebhookSecret);
      await syncTelegramCommands(env, config, now, true);
      defaultLogger("warn", "telegram webhook re-registered", {
        was: url || "(missing)",
        expected,
      });
      return [
        {
          key: "webhook_repaired",
          message: `Telegram webhook was ${url ? `set to ${url}` : "missing"}; automatically re-registered it.`,
        },
      ];
    }
    const lastError = typeof info.last_error_message === "string" ? info.last_error_message : "";
    const lastErrorDate = Number(info.last_error_date ?? 0);
    if (lastError && lastErrorDate > 0 && now - lastErrorDate < 3600) {
      return [
        { key: "webhook_delivery_error", message: `Telegram reports webhook errors: ${lastError}` },
      ];
    }
    return [];
  } catch (err) {
    const message = errorMessage(err);
    defaultLogger("warn", "telegram webhook health check failed", { error: message });
    return [
      { key: "webhook_check_failed", message: `Telegram webhook health check failed: ${message}` },
    ];
  }
}
