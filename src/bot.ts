/** Telegram update handling: inline feedback buttons + text commands. */
import type { AppConfig } from "./config";
import {
  LEARNING_FEEDBACK_TARGET,
  LEARNING_LIKE_TARGET,
  learningPhaseInfo,
  parseLearningCompletion,
} from "./learning";
import { localParts } from "./schedule";
import { feedbackFooter, parseCallbackData, TelegramError, type TelegramClient } from "./telegram";
import type { Repo } from "./repo";
import type { FeedbackSignal, TelegramUpdate } from "./types";
import type { Logger } from "./pipeline";
import { productKey } from "./pricing";
import { extractMerchant, nodeIdFromLink, truncate } from "./util";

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

/** Telegram command menu entries (also registered via setMyCommands). */
export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "help", description: "Show available commands" },
  { command: "want", description: "Add something you want" },
  { command: "avoid", description: "Add something to avoid" },
  { command: "unwant", description: "Remove an added want" },
  { command: "unavoid", description: "Remove an added avoid" },
  { command: "prefs", description: "Show added preferences and muted stores" },
  { command: "feedback", description: "Show your latest thumbs up/down/mute feedback" },
  { command: "profile", description: "Show your learned profile and how to tweak it" },
  { command: "limit", description: "Show or set the daily alert cap, e.g. /limit 10" },
  { command: "mute", description: "Mute a store forever, or temporarily e.g. /mute Store 7d" },
  { command: "unmute", description: "Allow a muted store again" },
  { command: "mutes", description: "List active muted stores" },
  { command: "undo", description: "Undo your most recent feedback" },
  { command: "clear", description: "Reset learned data (requires /clear confirm)" },
  { command: "why", description: "Show verdict and reason for a deal by node id" },
  { command: "forgetprice", description: "Clear a product's price-history baseline by node id" },
  { command: "stats", description: "Show pipeline statistics" },
];

const MUTE_UNIT_SECONDS: Record<string, number> = {
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
};

function parseMuteCommand(
  args: string,
): { merchant: string; durationSeconds: number | null; durationLabel: string | null } | null {
  const trimmed = args.trim();
  if (!trimmed) return null;
  const match = /^(.*\S)\s+(\d+)\s*([mhdw])$/i.exec(trimmed);
  if (!match) return { merchant: trimmed, durationSeconds: null, durationLabel: null };
  const amount = Number(match[2]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { merchant: trimmed, durationSeconds: null, durationLabel: null };
  }
  const unit = match[3].toLowerCase();
  const unitName: Record<string, string> = { m: "minute", h: "hour", d: "day", w: "week" };
  const label = `${amount} ${unitName[unit]}${amount === 1 ? "" : "s"}`;
  return {
    merchant: match[1].trim(),
    durationSeconds: amount * MUTE_UNIT_SECONDS[unit],
    durationLabel: label,
  };
}

function parseNodeIdArg(args: string): number | null {
  const trimmed = args.trim();
  if (!trimmed) return null;
  const fromLink = nodeIdFromLink(trimmed);
  if (fromLink) return fromLink;
  const match = /\d{1,12}/.exec(trimmed);
  if (!match) return null;
  const nodeId = Number(match[0]);
  return Number.isSafeInteger(nodeId) && nodeId > 0 ? nodeId : null;
}

function formatUtc(ts: number): string {
  return `${new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const HELP_TEXT = [
  "OzBargain deal alerts — commands",
  "/want <text> — add something you want",
  "/avoid <text> — add something to avoid",
  "/unwant <text> or /unavoid <text> — remove an added preference",
  "/prefs — show added preferences and muted stores",
  "/feedback — show your latest 👍 / 👎 / 🔕 feedback",
  "/profile — show your learned profile and tweak it on the fly",
  "/limit [1-50|reset] — show or change the daily alert cap",
  "/clear — reset learned data (send /clear confirm)",
  "/mute <store> [7d] — never alert deals from this store (optional duration: m/h/d/w)",
  "/unmute <store> — allow this store again",
  "/mutes — list muted stores",
  "/undo — undo your most recent button feedback",
  "/why <nodeId> — show verdict, scores and reason for a deal",
  "/forgetprice <nodeId> — clear the product price-history baseline",
  "/stats — show pipeline statistics",
  "",
  "On each alert tap 👍 More like this, 👎 Not for me, or 🔕 Mute <store>.",
  "Those taps become examples in future classifications; mutes skip AI entirely.",
].join("\n");

function learningPhaseStatus(s: Record<string, unknown>, config: AppConfig, now: number): string {
  const rawStarted = s.learning_started_at;
  const startedAt =
    rawStarted === null || rawStarted === undefined || rawStarted === ""
      ? null
      : Number(rawStarted);
  const feedbackTotal = Number(s.feedback_total ?? 0);
  const feedbackLikes = Number(s.feedback_likes ?? 0);
  const phaseInfo = learningPhaseInfo(
    startedAt !== null && Number.isFinite(startedAt) ? startedAt : null,
    config.learningPhaseDays,
    now,
    { total: feedbackTotal, likes: feedbackLikes },
  );
  const completion = parseLearningCompletion(
    typeof s.learning_completed === "string" ? s.learning_completed : null,
  );
  const phase =
    completion && completion.startedAt === startedAt
      ? { ...phaseInfo, active: false, exitReason: completion.reason }
      : phaseInfo;
  if (phase.active && phase.endsAt !== null) {
    return `Learning phase: day ${phase.day} of ${config.learningPhaseDays} (ends ${localParts(phase.endsAt, config.timeZone).dateKey}) · feedback ${feedbackTotal}/${LEARNING_FEEDBACK_TARGET} · likes ${feedbackLikes}/${LEARNING_LIKE_TARGET}`;
  }
  if (startedAt !== null && config.learningPhaseDays > 0) {
    const reason =
      phase.exitReason === "feedback"
        ? `${LEARNING_FEEDBACK_TARGET} feedback / ${LEARNING_LIKE_TARGET} likes`
        : "time limit";
    return `Learning phase: complete (${reason})`;
  }
  return "Learning phase: off";
}

function profileList(items: string[], max = 8, maxLen = 100): string {
  if (items.length === 0) return "(none)";
  const shown = items.slice(0, max).map((item) => truncate(item, maxLen));
  return shown.join("; ") + (items.length > max ? ` … +${items.length - max} more` : "");
}

function formatProfile(
  config: AppConfig,
  inputs: Awaited<ReturnType<Repo["loadClassifierInputs"]>>,
  mutes: Array<{ merchant: string; expires_at: number | null }>,
  stats: Record<string, unknown>,
  now: number,
): string {
  const lines = ["Your profile"];
  if (config.profile.about.trim())
    lines.push(`About: ${truncate(config.profile.about.trim(), 300)}`);
  const baseWants = [...config.profile.want];
  const baseAvoids = [...config.profile.avoid];
  if (baseWants.length > 0) lines.push(`Base wants: ${profileList(baseWants)}`);
  if (baseAvoids.length > 0) lines.push(`Base avoids: ${profileList(baseAvoids)}`);
  lines.push(
    `Added wants: ${profileList(inputs.want)}`,
    `Added avoids: ${profileList(inputs.avoid)}`,
  );
  if (mutes.length > 0) {
    const names = mutes.map((m) =>
      m.expires_at ? `${m.merchant} (until ${formatUtc(m.expires_at)})` : m.merchant,
    );
    lines.push(`Muted stores: ${profileList(names)}`);
  } else {
    lines.push("Muted stores: (none)");
  }

  const learned = inputs.learned;
  const feedbackTotal = Number(stats.feedback_total ?? 0);
  lines.push(
    "",
    `Inferred from feedback (${feedbackTotal} reaction${feedbackTotal === 1 ? "" : "s"}, ${Number(stats.feedback_likes ?? 0)} likes):`,
  );
  if (feedbackTotal === 0) {
    lines.push("No feedback yet — tap 👍 / 👎 on alerts or use /want and /avoid.");
  } else {
    lines.push(`Liked deals: ${profileList(learned.likedExamples, 3, 100)}`);
    lines.push(`Disliked deals: ${profileList(learned.dislikedExamples, 3, 100)}`);
    if (learned.notes.length > 0) {
      lines.push("Learned notes:");
      for (const note of learned.notes.slice(0, 5)) lines.push(`• ${truncate(note, 160)}`);
    }
  }
  lines.push("", learningPhaseStatus(stats, config, now));
  lines.push(
    "Tweak on the fly: /want <text> · /avoid <text> · /unwant <text> · /unavoid <text> · /mute <store> [7d] · /unmute <store> · /clear confirm",
  );
  return lines.join("\n");
}

function formatStats(
  s: Record<string, unknown>,
  config?: AppConfig,
  now = 0,
  pushCap?: number,
): string {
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
    `Sent last 24h: ${s.sent_last_24h ?? 0}${pushCap !== undefined ? ` / ${pushCap}` : ""}`,
    `Classifier calls 24h: ${s.classifier_calls_24h ?? 0} (failures: ${s.classifier_failures_24h ?? 0})`,
    `Feedback: ${s.feedback_total ?? 0} · Mutes: ${s.mutes_total ?? 0} · Preferences: ${s.preferences_total ?? 0}`,
    `Metadata: ${s.meta_total ?? 0} (fresh ${s.meta_fresh ?? 0}) · Prices: ${s.prices_total ?? 0} · Maybe pending: ${s.maybe_pending ?? 0}`,
    `Discovery pushes: ${s.discovery_total ?? 0}`,
  ];
  if (Array.isArray(s.feedback_by_category) && s.feedback_by_category.length > 0) {
    const parts = (
      s.feedback_by_category as Array<{ category: string; likes: number; nopes: number }>
    )
      .map((row) => `${row.category} 👍${row.likes} 👎${row.nopes}`)
      .join(" · ");
    lines.push(`Feedback by category: ${parts}`);
  }
  if (config) lines.push(learningPhaseStatus(s, config, now));
  return lines.join("\n");
}

async function handleCallback(update: TelegramUpdate, ctx: BotContext): Promise<string> {
  const cq = update.callback_query!;
  const whyMatch = /^why:(\d+)$/.exec((cq.data ?? "").trim());
  if (whyMatch) {
    const nodeId = Number(whyMatch[1]);
    const detail = await ctx.repo.getClassificationDetail(nodeId);
    const text = detail
      ? `#${nodeId} ${detail.verdict} ${Math.round(detail.confidence * 100)}% · match ${detail.matchScore.toFixed(1)}/4 · ${truncate(detail.reason || "no reason recorded", 120)}`
      : `No classification found for #${nodeId}.`;
    await safeAnswer(ctx, cq.id, truncate(text, 200));
    return `why:${nodeId}`;
  }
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
      ctx.log("warn", "feedback saved but message edit failed", {
        node_id: nodeId,
        error: errorMessage(err),
      });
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
      if (result === "limit")
        reply = "Your wants list is full (30). Remove one with /unwant <text>.";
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
      if (result === "limit")
        reply = "Your avoids list is full (30). Remove one with /unavoid <text>.";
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
      const removed = await ctx.repo.removePreference(kind, args, ctx.now);
      reply = removed
        ? `Removed from ${kind}s: ${truncate(args, 200)}`
        : `Not found in ${kind}s: ${truncate(args, 200)}`;
      break;
    }
    case "prefs": {
      const prefs = await ctx.repo.listPreferences();
      const mutes = await ctx.repo.listMutes(ctx.now);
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
      const parsed = parseMuteCommand(args);
      if (!parsed) {
        reply =
          "Usage: /mute <store name> [duration]  (e.g. /mute Harvey Norman or /mute Amazon AU 7d)";
        break;
      }
      const expiresAt = parsed.durationSeconds !== null ? ctx.now + parsed.durationSeconds : null;
      await ctx.repo.addMute(parsed.merchant, ctx.now, expiresAt);
      const store = truncate(parsed.merchant, 80);
      reply =
        parsed.durationLabel && expiresAt !== null
          ? `Muted store: ${store} for ${parsed.durationLabel} (until ${formatUtc(expiresAt)}). Future deals from it will not be classified or alerted.`
          : `Muted store: ${store}. Future deals from it will not be classified or alerted.`;
      break;
    }
    case "unmute": {
      if (!args) {
        reply = "Usage: /unmute <store name>";
        break;
      }
      const removed = await ctx.repo.removeMute(args, ctx.now);
      reply = removed
        ? `Unmuted store: ${truncate(args, 80)}`
        : `Not in the mute list: ${truncate(args, 80)}`;
      break;
    }
    case "mutes": {
      const mutes = await ctx.repo.listMutes(ctx.now);
      reply = mutes.length
        ? "Muted stores:\n" +
          mutes
            .slice(0, 40)
            .map((m) =>
              m.expires_at
                ? `• ${m.merchant} (until ${formatUtc(m.expires_at)})`
                : `• ${m.merchant}`,
            )
            .join("\n")
        : "No muted stores.";
      break;
    }
    case "undo": {
      const latest = await ctx.repo.getLatestFeedbackWithDeal();
      if (!latest) {
        reply = "Nothing to undo.";
        break;
      }
      await ctx.repo.deleteFeedback(latest.id, ctx.now);
      let extra = "";
      if (latest.signal === "mute" && latest.merchant) {
        const unmuted = await ctx.repo.removeMute(latest.merchant, ctx.now);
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
        const counts = await ctx.repo.feedbackCounts();
        const lines = recent.map(
          (row) => `${SIGNAL_LABEL[row.signal]} — ${truncate(row.title || `#${row.nodeId}`, 90)}`,
        );
        reply = [
          "Recent feedback (newest first):",
          ...lines,
          "",
          `Totals: 👍 ${counts.like} · 👎 ${counts.nope} · 🔕 ${counts.mute}`,
          "Send /undo to remove the latest.",
        ].join("\n");
      }
      break;
    }
    case "why": {
      const nodeId = parseNodeIdArg(args);
      if (!nodeId) {
        reply = "Usage: /why <nodeId>  (e.g. /why 990411 or paste the OzBargain deal URL)";
        break;
      }
      const detail = await ctx.repo.getClassificationDetail(nodeId);
      if (!detail) {
        reply = `No classification found for #${nodeId}.`;
        break;
      }
      const key = productKey(detail.title);
      let priceLine = "Price history: none";
      if (key && ctx.config.priceHistoryDays > 0) {
        const price = (await ctx.repo.loadProductPrices([key])).get(key);
        if (price) {
          priceLine = `Price history: best seen $${(price.bestSeenPriceCents / 100).toFixed(2)} (#${price.bestSeenNodeId}) · ${price.observations} observation(s)`;
        }
      }
      const alertLine = `Alert: ${detail.notificationStatus ?? "not queued"}${detail.notificationError ? ` (${detail.notificationError})` : ""}`;
      reply = [
        `#${detail.nodeId} — ${truncate(detail.title || "(unknown title)", 140)}`,
        `Verdict: ${detail.verdict} · ${Math.round(detail.confidence * 100)}% confident · match ${detail.matchScore.toFixed(1)}/4 · ${detail.category || "unknown"}`,
        `Model: ${detail.model || "unknown"}`,
        `Why: ${detail.reason || "(no reason recorded)"}`,
        priceLine,
        alertLine,
      ].join("\n");
      break;
    }
    case "forgetprice": {
      const nodeId = parseNodeIdArg(args);
      if (!nodeId) {
        reply = "Usage: /forgetprice <nodeId>  (clears the product's price-history baseline)";
        break;
      }
      const deal = await ctx.repo.getDeal(nodeId);
      if (!deal) {
        reply = `Deal #${nodeId} not found.`;
        break;
      }
      const key = productKey(deal.title);
      if (!key) {
        reply = `Could not derive a product key for #${nodeId}.`;
        break;
      }
      const removed = await ctx.repo.deleteProductPrice(key);
      reply = removed
        ? `Cleared price history for the product of #${nodeId}.`
        : `No price history found for the product of #${nodeId}.`;
      break;
    }
    case "profile": {
      const [stats, inputs, mutes] = await Promise.all([
        ctx.repo.stats(ctx.now),
        ctx.repo.loadClassifierInputs(ctx.now),
        ctx.repo.listMutes(ctx.now),
      ]);
      reply = formatProfile(ctx.config, inputs, mutes, stats, ctx.now);
      break;
    }
    case "limit": {
      const stored = await ctx.repo.getIntKV("max_pushes_per_day");
      const current =
        stored !== null && stored >= 1 ? Math.min(50, stored) : ctx.config.maxPushesPerDay;
      const raw = args.trim().toLowerCase();
      if (!raw) {
        reply = [
          `Daily alert cap: ${current}${stored !== null ? " (custom)" : ` (default ${ctx.config.maxPushesPerDay})`}.`,
          "Use /limit <1-50> to change it or /limit reset to use the default.",
        ].join("\n");
        break;
      }
      if (raw === "reset") {
        await ctx.repo.deleteKV("max_pushes_per_day");
        reply = `Daily alert cap reset to ${ctx.config.maxPushesPerDay}.`;
        break;
      }
      if (!/^\d+$/.test(raw)) {
        reply = "Usage: /limit <1-50> or /limit reset";
        break;
      }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 50) {
        reply = "Usage: /limit <1-50> or /limit reset";
        break;
      }
      await ctx.repo.setKV("max_pushes_per_day", String(n));
      reply = `Daily alert cap set to ${n}.`;
      break;
    }
    case "clear": {
      if (args.trim().toLowerCase() !== "confirm") {
        reply =
          "This deletes ALL feedback, wants/avoids and muted stores.\nSend /clear confirm to proceed.";
        break;
      }
      const cleared = await ctx.repo.clearShopperSignals(ctx.now);
      await ctx.repo.deleteKV("learning_completed");
      if (ctx.config.learningPhaseDays > 0) {
        await ctx.repo.setKV("learning_started_at", String(ctx.now));
      }
      reply = [
        `Cleared ${cleared.feedback} feedback, ${cleared.preferences} preferences and ${cleared.mutes} mutes.`,
        ctx.config.learningPhaseDays > 0
          ? `Learning phase restarted — ${ctx.config.learningPhaseDays} days of broad picks to rate.`
          : "Learning phase is disabled.",
      ].join("\n");
      break;
    }
    case "stats": {
      const storedCap = await ctx.repo.getIntKV("max_pushes_per_day");
      const pushCap =
        storedCap !== null && storedCap >= 1 ? Math.min(50, storedCap) : ctx.config.maxPushesPerDay;
      reply = formatStats(await ctx.repo.stats(ctx.now), ctx.config, ctx.now, pushCap);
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
export async function handleTelegramUpdate(
  update: TelegramUpdate,
  ctx: BotContext,
): Promise<string> {
  if (!isOwnerUpdate(update, ctx.config.telegramChatId)) {
    ctx.log("warn", "ignored Telegram update from non-owner", { update_id: update.update_id });
    return "ignored:not_owner";
  }
  if (update.callback_query) return handleCallback(update, ctx);
  if (
    update.message &&
    typeof update.message.text === "string" &&
    update.message.text.startsWith("/")
  ) {
    return handleCommand(update, ctx);
  }
  return "ignored";
}

export { TelegramError };
