/** Daily digest and weekly summary messages triggered by the cron heartbeat. */
import type { AppConfig } from "./config";
import {
  formatLearningPhase,
  learningPhaseInfo,
  parseLearningCompletion,
  type LearningPhase,
} from "./learning";
import { defaultLogger } from "./pipeline";
import { Repo, type PeriodSummary } from "./repo";
import { localParts } from "./schedule";
import { TelegramClient } from "./telegram";
import type { Env } from "./types";
import { htmlEscape, truncate } from "./util";

export const DAILY_DIGEST_KEY = "digest_sent_date";
export const WEEKLY_SUMMARY_KEY = "weekly_sent_date";
const MAX_SUMMARY_CHARS = 4000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasActivity(summary: PeriodSummary): boolean {
  const feedbackTotal = summary.feedback.like + summary.feedback.nope + summary.feedback.mute;
  return summary.newDeals > 0 || summary.alertsSent > 0 || feedbackTotal > 0;
}

function learningDigestLine(summary: PeriodSummary, config: AppConfig, now: number): string | null {
  if (config.learningPhaseDays <= 0) return null;
  const phaseInfo = learningPhaseInfo(summary.learningStartedAt, config.learningPhaseDays, now, {
    total: summary.totalFeedback,
    likes: summary.totalLikes,
  });
  const completion = parseLearningCompletion(summary.learningCompleted);
  const phase: LearningPhase =
    completion && completion.startedAt === summary.learningStartedAt
      ? { ...phaseInfo, active: false, exitReason: completion.reason }
      : phaseInfo;
  if (!phase.active) return null;
  const endsDate =
    phase.endsAt !== null ? localParts(phase.endsAt, config.timeZone).dateKey : undefined;
  return `${formatLearningPhase(phase, config.learningPhaseDays, endsDate)} · /profile`;
}

function formatSummary(header: string, summary: PeriodSummary, extraLines: string[] = []): string {
  const baseLines = [
    header,
    `New deals: ${summary.newDeals} · Alerts sent: ${summary.alertsSent}`,
    `Verdicts: alert ${summary.verdicts.alert ?? 0} · maybe ${summary.verdicts.maybe ?? 0} · ignore ${summary.verdicts.ignore ?? 0}`,
  ];
  const footerLines = [""];
  if (summary.suppressedByCap > 0) {
    footerLines.push(`Suppressed by daily cap: ${summary.suppressedByCap}`);
  }
  footerLines.push(
    `Feedback: 👍 ${summary.feedback.like} · 👎 ${summary.feedback.nope} · 🔕 ${summary.feedback.mute}`,
  );
  const alertLines = summary.alerts.slice(0, 8).map((alert) => {
    const link = alert.permalink || `https://www.ozbargain.com.au/node/${alert.nodeId}`;
    return `• <a href="${htmlEscape(link)}">${htmlEscape(truncate(alert.title, 100))}</a>`;
  });

  const build = (shown: number): string => {
    const lines = [...baseLines];
    const remaining = summary.alertsSent - shown;
    if (shown > 0 || (alertLines.length > 0 && remaining > 0)) {
      lines.push("", "Alerts:");
      lines.push(...alertLines.slice(0, shown));
      if (remaining > 0) lines.push(`…and ${remaining} more`);
    }
    if (extraLines.length > 0) lines.push("", ...extraLines);
    lines.push(...footerLines);
    return lines.join("\n");
  };

  for (let shown = alertLines.length; shown >= 0; shown -= 1) {
    const text = build(shown);
    if (text.length <= MAX_SUMMARY_CHARS) return text;
  }
  return baseLines.concat(extraLines, footerLines).join("\n");
}

const DIGEST_ACTIONS = {
  inline_keyboard: [
    [
      { text: "👤 Profile", callback_data: "menu:profile" },
      { text: "📊 Stats", callback_data: "menu:stats" },
    ],
    [
      { text: "🔕 Mutes", callback_data: "menu:mutes" },
      { text: "🎚 Limit", callback_data: "menu:limit" },
    ],
  ],
};

async function sendSummary(env: Env, config: AppConfig, text: string): Promise<void> {
  const tg = new TelegramClient(config.telegramBotToken);
  await tg.sendHtml(config.telegramChatId, text, DIGEST_ACTIONS);
}

/**
 * Send the daily digest / weekly summary if this is the configured local hour
 * and it has not already been sent for that local date. Never throws.
 * Returns which summaries ("daily", "weekly") were sent.
 */
export async function maybeSendSummaries(
  env: Env,
  config: AppConfig,
  now: number,
): Promise<string[]> {
  if (!config.telegramBotToken || !config.telegramChatId) return [];
  const repo = new Repo(env.DB);
  const local = localParts(now, config.timeZone);
  const sent: string[] = [];

  if (config.digestHour !== null && local.hour === config.digestHour) {
    try {
      if ((await repo.getKV(DAILY_DIGEST_KEY)) !== local.dateKey) {
        const summary = await repo.summarySince(now - 86_400, now);
        if (hasActivity(summary)) {
          const learningLine = learningDigestLine(summary, config, now);
          await sendSummary(
            env,
            config,
            formatSummary(
              `☀️ OzBargain daily digest — ${local.dateKey}`,
              summary,
              learningLine ? [learningLine] : [],
            ),
          );
          sent.push("daily");
        }
        await repo.setKV(DAILY_DIGEST_KEY, local.dateKey);
        await repo.setKV("digest_last_failure_at", "0");
      }
    } catch (err) {
      try {
        await repo.setKV("digest_last_failure_at", String(now));
      } catch {
        // ignore
      }
      defaultLogger("warn", "daily digest failed", { error: errorMessage(err) });
    }
  }

  if (
    config.weeklySummaryWeekday !== null &&
    config.weeklySummaryHour !== null &&
    local.weekday === config.weeklySummaryWeekday &&
    local.hour === config.weeklySummaryHour
  ) {
    try {
      if ((await repo.getKV(WEEKLY_SUMMARY_KEY)) !== local.dateKey) {
        const summary = await repo.summarySince(now - 7 * 86_400, now);
        if (hasActivity(summary)) {
          const startKey = localParts(now - 7 * 86_400, config.timeZone).dateKey;
          const learningLine = learningDigestLine(summary, config, now);
          await sendSummary(
            env,
            config,
            formatSummary(
              `📅 OzBargain weekly summary — ${startKey} → ${local.dateKey}`,
              summary,
              learningLine ? [learningLine] : [],
            ),
          );
          sent.push("weekly");
        }
        await repo.setKV(WEEKLY_SUMMARY_KEY, local.dateKey);
        await repo.setKV("digest_last_failure_at", "0");
      }
    } catch (err) {
      try {
        await repo.setKV("digest_last_failure_at", String(now));
      } catch {
        // ignore
      }
      defaultLogger("warn", "weekly summary failed", { error: errorMessage(err) });
    }
  }
  return sent;
}
