/** Telegram update handling: inline feedback buttons + text commands. */
import type { AppConfig } from "./config";
import { hasBaseProfile } from "./learning";
import { feedbackFooter, parseCallbackData, TelegramError, type TelegramClient } from "./telegram";
import type { Repo } from "./repo";
import type { FeedbackSignal, TelegramUpdate } from "./types";
import type { Logger } from "./pipeline";
import { extractMerchant, truncate } from "./util";

export interface BotContext {
  repo: Repo;
  telegram: TelegramClient;
  config: AppConfig;
  now: number;
  log: Logger;
}

export function isOwnerUpdate(update: TelegramUpdate, ownerChatId: string): boolean {
  const owner = ownerChatId.trim();
  if (!owner) return false;
  if (update.callback_query) {
    const cq = update.callback_query;
    const fromOk = String(cq.from?.id ?? "") === owner;
    const chatOk = cq.message ? String(cq.message.chat?.id ?? "") === owner : true;
    return fromOk && chatOk;
  }
  if (update.message) {
    const m = update.message;
    return String(m.from?.id ?? "") === owner && String(m.chat?.id ?? "") === owner;
  }
  return false;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const SIGNAL_LABEL: Record<FeedbackSignal, string> = {
  like: "👍 more like this",
  nope: "👎 not for me",
  mute: "🔕 mute store",
};

export const HELP_TEXT = [
  "OzBargain deal alerts — commands",
  "/want <text> — add something you want",
  "/avoid <text> — add something to avoid",
  "/unwant <text> or /unavoid <text> — remove an added preference",
  "/prefs — show added preferences and muted stores",
  "/feedback — show your latest 👍 / 👎 / 🔕 feedback",
  "/clear — reset learned data (send /clear confirm)",
  "/mute <store> — never alert deals from this store",
  "/unmute <store> — allow this store again",
  "/mutes — list muted stores",
  "/undo — undo your most recent button feedback",
  "/stats — show pipeline statistics",
  "",
  "On each alert tap 👍 More like this, 👎 Not for me, or 🔕 Mute <store>.",
  "Those taps become examples in future classifications; mutes skip AI entirely.",
].join("\n");

function formatStats(s: Record<string, unknown>, config?: AppConfig): string {
  const obj = (v: unknown): Record<string, number> =>
    typeof v === "object" && v !== null ? (v as Record<string, number>) : {};
  const verdicts = obj(s.verdicts);
  const notes = obj(s.notifications);
  const verdictText =
    Object.entries(verdicts)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ") || "none";
  const noteText =
    Object.entries(notes)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ") || "none";
  const lines = [
    "ozb-deals stats",
    `Deals: ${s.deals_total ?? 0} (unclassified: ${s.unclassified ?? 0})`,
    `Verdicts: ${verdictText}`,
    `Notifications: ${noteText}`,
    `Sent last 24h: ${s.sent_last_24h ?? 0}`,
    `Classifier calls 24h: ${s.classifier_calls_24h ?? 0} (failures: ${s.classifier_failures_24h ?? 0})`,
    `Feedback: ${s.feedback_total ?? 0} · Mutes: ${s.mutes_total ?? 0} · Preferences: ${s.preferences_total ?? 0}`,
  ];
  if (config) {
    const signals =
      Number(s.feedback_total ?? 0) + Number(s.mutes_total ?? 0) + Number(s.preferences_total ?? 0);
    const learning = !hasBaseProfile(config.profile) && signals === 0;
    lines.push(`Learning mode: ${learning ? "on (no signals yet)" : "off"}`);
  }
  return lines.join("\n");
}

async function handleCallback(update: TelegramUpdate, ctx: BotContext): Promise<string> {
  const cq = update.callback_query!;
  const parsed = parseCallbackData(cq.data);
  if (!parsed) {
    await safeAnswer(ctx, cq.id, "Unsupported action");
    return "callback:unknown";
  }
  const { signal, nodeId } = parsed;
  const deal = await ctx.repo.getDeal(nodeId);
  if (!deal) {
    await safeAnswer(ctx, cq.id, "Deal not found");
    return "callback:missing_deal";
  }
  const merchant = (deal.merchant || extractMerchant(deal.title)).trim();
  if (signal === "mute" && !merchant) {
    await safeAnswer(ctx, cq.id, "No store to mute for this deal");
    return "callback:no_merchant";
  }

  await ctx.repo.upsertFeedback(nodeId, signal, ctx.now);
  if (signal === "mute") {
    await ctx.repo.addMute(merchant, ctx.now);
  }

  let toast: string;
  if (signal === "like") toast = "Saved: more like this 👍";
  else if (signal === "nope") toast = "Saved: not for me 👎";
  else toast = `Muting ${truncate(merchant, 28)} 🔕`;
  await safeAnswer(ctx, cq.id, toast);

  // Update the message so the buttons disappear and the recorded choice is visible.
  const alertCtx = await ctx.repo.getAlertContext(nodeId);
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (alertCtx && chatId !== undefined && messageId !== undefined) {
    try {
      await ctx.telegram.editAlertText(
        String(chatId),
        messageId,
        alertCtx,
        feedbackFooter(signal, merchant),
      );
    } catch (err) {
      ctx.log("warn", "feedback saved but message edit failed", { node_id: nodeId, error: errorMessage(err) });
    }
  }
  return `feedback:${signal}:${nodeId}`;
}

async function safeAnswer(ctx: BotContext, callbackQueryId: string, text: string): Promise<void> {
  try {
    await ctx.telegram.answerCallbackQuery(callbackQueryId, text);
  } catch (err) {
    ctx.log("warn", "answerCallbackQuery failed", { error: errorMessage(err) });
  }
}

async function handleCommand(update: TelegramUpdate, ctx: BotContext): Promise<string> {
  const message = update.message!;
  const chatId = String(message.chat.id);
  const text = message.text ?? "";
  const match = /^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return "ignored";
  const command = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();

  let reply: string;
  switch (command) {
    case "start":
    case "help":
      reply = HELP_TEXT;
      break;
    case "want": {
      if (!args) {
        reply = "Usage: /want <something you want>";
        break;
      }
      const result = await ctx.repo.addPreference("want", args, ctx.now);
      if (result === "limit") reply = "Your wants list is full (30). Remove one with /unwant <text>.";
      else if (result === "exists") reply = `Already in wants: ${truncate(args, 200)}`;
      else reply = `Added to wants: ${truncate(args, 200)}`;
      break;
    }
    case "avoid": {
      if (!args) {
        reply = "Usage: /avoid <something to avoid>";
        break;
      }
      const result = await ctx.repo.addPreference("avoid", args, ctx.now);
      if (result === "limit") reply = "Your avoids list is full (30). Remove one with /unavoid <text>.";
      else if (result === "exists") reply = `Already in avoids: ${truncate(args, 200)}`;
      else reply = `Added to avoids: ${truncate(args, 200)}`;
      break;
    }
    case "unwant":
    case "unavoid": {
      const kind = command === "unwant" ? "want" : "avoid";
      if (!args) {
        reply = `Usage: /${command} <exact text you added>`;
        break;
      }
      const removed = await ctx.repo.removePreference(kind, args);
      reply = removed
        ? `Removed from ${kind}s: ${truncate(args, 200)}`
        : `Not found in ${kind}s: ${truncate(args, 200)}`;
      break;
    }
    case "prefs": {
      const prefs = await ctx.repo.listPreferences();
      const mutes = await ctx.repo.listMutes();
      reply = [
        "Added wants: " + (prefs.want.length ? prefs.want.join("; ") : "(none)"),
        "Added avoids: " + (prefs.avoid.length ? prefs.avoid.join("; ") : "(none)"),
        "Muted stores: " + (mutes.length ? mutes.map((m) => m.merchant).join("; ") : "(none)"),
        "",
        "(Base profile wants/avoids are set in the Worker vars.)",
      ].join("\n");
      break;
    }
    case "mute": {
      if (!args) {
        reply = "Usage: /mute <store name>  (e.g. /mute Harvey Norman)";
        break;
      }
      await ctx.repo.addMute(args, ctx.now);
      reply = `Muted store: ${truncate(args, 80)}. Future deals from it will not be classified or alerted.`;
      break;
    }
    case "unmute": {
      if (!args) {
        reply = "Usage: /unmute <store name>";
        break;
      }
      const removed = await ctx.repo.removeMute(args);
      reply = removed ? `Unmuted store: ${truncate(args, 80)}` : `Not in the mute list: ${truncate(args, 80)}`;
      break;
    }
    case "mutes": {
      const mutes = await ctx.repo.listMutes();
      reply = mutes.length
        ? "Muted stores:\n" + mutes.slice(0, 40).map((m) => `• ${m.merchant}`).join("\n")
        : "No muted stores.";
      break;
    }
    case "undo": {
      const latest = await ctx.repo.getLatestFeedbackWithDeal();
      if (!latest) {
        reply = "Nothing to undo.";
        break;
      }
      await ctx.repo.deleteFeedback(latest.id);
      let extra = "";
      if (latest.signal === "mute" && latest.merchant) {
        const unmuted = await ctx.repo.removeMute(latest.merchant);
        if (unmuted) extra = ` Also unmuted ${latest.merchant}.`;
      }
      reply = `Undid last feedback: ${SIGNAL_LABEL[latest.signal]} on "${truncate(latest.title, 90)}".${extra}`;
      break;
    }
    case "feedback": {
      const recent = await ctx.repo.listRecentFeedback(10);
      if (recent.length === 0) {
        reply = "No feedback yet. Tap 👍 or 👎 on an alert to teach me.";
      } else {
        const lines = recent.map(
          (row) => `${SIGNAL_LABEL[row.signal]} — ${truncate(row.title || `#${row.nodeId}`, 90)}`,
        );
        reply = ["Recent feedback (newest first):", ...lines, "", "Send /undo to remove the latest."].join(
          "\n",
        );
      }
      break;
    }
    case "clear": {
      if (args.trim().toLowerCase() !== "confirm") {
        reply = "This deletes ALL feedback, wants/avoids and muted stores.\nSend /clear confirm to proceed.";
        break;
      }
      const cleared = await ctx.repo.clearShopperSignals();
      reply = [
        `Cleared ${cleared.feedback} feedback, ${cleared.preferences} preferences and ${cleared.mutes} mutes.`,
        hasBaseProfile(ctx.config.profile)
          ? "Your base profile from Worker vars still applies."
          : "Learning mode is back on — future starter alerts will have the learning hint.",
      ].join("\n");
      break;
    }
    case "stats": {
      reply = formatStats(await ctx.repo.stats(ctx.now), ctx.config);
      break;
    }
    default:
      reply = `Unknown command /${command}. Send /help for the list.`;
  }

  try {
    await ctx.telegram.sendText(chatId, truncate(reply, 4000));
  } catch (err) {
    ctx.log("warn", "failed to send command reply", { command, error: errorMessage(err) });
    return `command:${command}:reply_failed`;
  }
  return `command:${command}`;
}

/** Handle one Telegram update. Caller has already verified the webhook secret. */
export async function handleTelegramUpdate(update: TelegramUpdate, ctx: BotContext): Promise<string> {
  if (!isOwnerUpdate(update, ctx.config.telegramChatId)) {
    ctx.log("warn", "ignored Telegram update from non-owner", { update_id: update.update_id });
    return "ignored:not_owner";
  }
  if (update.callback_query) return handleCallback(update, ctx);
  if (update.message && typeof update.message.text === "string" && update.message.text.startsWith("/")) {
    return handleCommand(update, ctx);
  }
  return "ignored";
}

export { TelegramError };
