/** Telegram Bot API helpers: alert formatting, inline buttons, API calls. */
import { discoveryLine } from "./discovery";
import type { AlertContext, FeedbackSignal } from "./types";
import { categoryLabel, fitLabel, htmlEscape, safeEqual, truncate } from "./util";

const TELEGRAM_API = "https://api.telegram.org";
const DEFAULT_PERMALINK_BASE = "https://www.ozbargain.com.au/node/";

export class TelegramError extends Error {}

export function permalinkFor(ctx: AlertContext): string {
  return ctx.permalink || `${DEFAULT_PERMALINK_BASE}${ctx.nodeId}`;
}

const VERDICT_LABELS: Record<string, string> = {
  alert: "🔥 Strong match",
  maybe: "👀 Worth a look",
  ignore: "Ignore",
};

export function alertSummaryLine(ctx: AlertContext): string {
  const label = VERDICT_LABELS[ctx.verdict] ?? ctx.verdict;
  return `${label} · ${fitLabel(ctx.matchScore)} (${ctx.matchScore.toFixed(1)}/4) · ${Math.round(
    ctx.confidence * 100,
  )}% confident`;
}

export interface AlertRenderOptions {
  /** First alerts before any taste signal: add a hint explaining the buttons. */
  learningMode?: boolean;
  learningDay?: number;
  feedbackTotal?: number;
}

function formatExpiryRelative(expiresAt: number): string {
  const diffMs = expiresAt * 1000 - Date.now();
  if (diffMs <= 0) return "expired";
  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMinutes < 60) return `in ${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return `in ${hours}h${minutes ? ` ${minutes}m` : ""}`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `in ${days}d${remHours ? ` ${remHours}h` : ""}`;
}

function discoverySummaryLine(ctx: AlertContext): string {
  if (ctx.verdict === "ignore") return "COMMUNITY HOT · outside your usual picks";
  return `COMMUNITY HOT · ${fitLabel(ctx.matchScore)} (${ctx.matchScore.toFixed(1)}/4) · ${Math.round(
    ctx.confidence * 100,
  )}% confident`;
}

export function formatAlertHtml(ctx: AlertContext, opts: AlertRenderOptions = {}): string {
  const lines = [`<b>${htmlEscape(ctx.title)}</b>`, ""];
  if (ctx.discovery) {
    if (ctx.verdict !== "ignore") lines.push(htmlEscape(discoverySummaryLine(ctx)));
  } else {
    lines.push(htmlEscape(alertSummaryLine(ctx)));
  }
  if (ctx.category) lines.push(htmlEscape(`Category: ${categoryLabel(ctx.category)}`));
  const reason = (ctx.reason ?? "").replace(/\s+/g, " ").trim();
  if (reason && !(ctx.discovery && ctx.verdict === "ignore")) {
    lines.push(`<i>Why: ${htmlEscape(truncate(reason, 160))}</i>`);
  }
  if (ctx.discovery) lines.push(htmlEscape(discoveryLine(ctx.discovery)));
  if (ctx.community) {
    const c = ctx.community;
    const expiry = c.expiresAt === null ? "" : ` · expires ${formatExpiryRelative(c.expiresAt)}`;
    lines.push(
      htmlEscape(
        `Community: +${c.votesUp}/-${c.votesDown} votes · ${c.commentCount} comments${expiry}`,
      ),
    );
  }
  if (
    ctx.previousBestPriceCents !== null &&
    ctx.previousBestPriceCents !== undefined &&
    ctx.priceCents !== null &&
    ctx.priceCents !== undefined
  ) {
    lines.push(
      htmlEscape(
        `Lowest seen price: $${(ctx.priceCents / 100).toFixed(2)} (was $${(ctx.previousBestPriceCents / 100).toFixed(2)})`,
      ),
    );
  }
  if (opts.learningMode) {
    const early = (opts.learningDay ?? 1) <= 1 && (opts.feedbackTotal ?? 0) < 10;
    if (early) {
      lines.push(
        "",
        "<i>Onboarding — tap 👍 or 👎 to teach me · /profile to review · /limit to tune.</i>",
      );
    }
  }
  return lines.join("\n");
}

export interface InlineKeyboardButton {
  text: string;
  url?: string;
  callback_data?: string;
}

export function buildAlertKeyboard(ctx: AlertContext): {
  inline_keyboard: InlineKeyboardButton[][];
} {
  const rows: InlineKeyboardButton[][] = [
    [
      { text: "Open deal ↗", url: permalinkFor(ctx) },
      { text: "❓ Why?", callback_data: `why:${ctx.nodeId}` },
    ],
    [
      { text: "👍 More like this", callback_data: `fb:like:${ctx.nodeId}` },
      { text: "👎 Not for me", callback_data: `fb:nope:${ctx.nodeId}` },
    ],
  ];
  const merchant = (ctx.merchant || "").trim();
  if (merchant) {
    rows.push([
      {
        text: `🔕 Mute ${truncate(merchant, 24)}`,
        callback_data: `fb:mute:${ctx.nodeId}`,
      },
    ]);
  }
  return { inline_keyboard: rows };
}

export function buildAlertPayload(
  ctx: AlertContext,
  chatId: string,
  opts: AlertRenderOptions = {},
): Record<string, unknown> {
  return {
    chat_id: chatId,
    text: formatAlertHtml(ctx, opts),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: buildAlertKeyboard(ctx),
  };
}

export function parseCallbackData(
  data: string | undefined,
): { signal: FeedbackSignal; nodeId: number } | null {
  if (!data) return null;
  const match = /^fb:(like|nope|mute):(\d+)$/.exec(data.trim());
  if (!match) return null;
  const nodeId = Number(match[2]);
  if (!Number.isSafeInteger(nodeId) || nodeId <= 0) return null;
  return { signal: match[1] as FeedbackSignal, nodeId };
}

export function feedbackFooter(signal: FeedbackSignal, merchant: string): string {
  let text: string;
  if (signal === "like") text = "👍 Recorded: more deals like this";
  else if (signal === "nope") text = "👎 Recorded: not for me";
  else text = `🔕 Recorded: muting ${merchant || "this store"}`;
  return `\n\n<i>${htmlEscape(text)} · /undo to change</i>`;
}

export function webhookSecretMatches(headerValue: string | null, expected: string): boolean {
  if (!expected) return false;
  if (headerValue === null) return false;
  return safeEqual(headerValue, expected);
}

function isAllowedImageUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "files.ozbargain.com.au";
  } catch {
    return false;
  }
}

const MAX_PHOTO_CAPTION = 1024;
const IGNORABLE_EDIT_ERROR = /message is not modified|message to edit not found|can't be edited/i;

export interface TelegramClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class TelegramClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly token: string,
    opts: TelegramClientOptions = {},
  ) {
    // Wrap the global fetch so it is never invoked as a method on this instance
    // (workerd throws "Illegal invocation" when `this` is not the global object).
    const customFetch = opts.fetchImpl;
    this.fetchImpl = customFetch
      ? (input, init) => customFetch(input, init)
      : (input, init) => fetch(input, init);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async call(method: string, payload: Record<string, unknown>): Promise<unknown> {
    if (!this.token) throw new TelegramError("TELEGRAM_BOT_TOKEN is not configured");
    let resp: Response;
    try {
      resp = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new TelegramError(
        `Telegram ${method} network error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let data: { ok?: boolean; result?: unknown; description?: string } | null = null;
    try {
      data = (await resp.json()) as { ok?: boolean; result?: unknown; description?: string };
    } catch {
      // handled below
    }
    if (!resp.ok || !data?.ok) {
      const desc = data?.description ? ` ${data.description}` : "";
      throw new TelegramError(`Telegram ${method} failed: HTTP ${resp.status}${desc}`);
    }
    return data.result;
  }

  async sendAlert(
    ctx: AlertContext,
    chatId: string,
    opts: AlertRenderOptions = {},
  ): Promise<number> {
    const caption = formatAlertHtml(ctx, opts);
    if (isAllowedImageUrl(ctx.imageUrl) && caption.length <= MAX_PHOTO_CAPTION) {
      try {
        const result = await this.call("sendPhoto", {
          chat_id: chatId,
          photo: ctx.imageUrl,
          caption,
          parse_mode: "HTML",
          reply_markup: buildAlertKeyboard(ctx),
        });
        const messageId = (result as { message_id?: unknown } | null)?.message_id;
        return typeof messageId === "number" ? messageId : 0;
      } catch {
        // Image fetch/send can fail on Telegram's side; never drop the alert.
      }
    }
    const result = await this.call("sendMessage", buildAlertPayload(ctx, chatId, opts));
    const messageId = (result as { message_id?: unknown } | null)?.message_id;
    return typeof messageId === "number" ? messageId : 0;
  }

  async getWebhookInfo(): Promise<Record<string, unknown>> {
    const result = await this.call("getWebhookInfo", {});
    return (result as Record<string, unknown>) ?? {};
  }

  async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<void> {
    await this.call("setMyCommands", { commands });
  }

  async setWebhook(url: string, secretToken: string): Promise<void> {
    if (!secretToken) throw new TelegramError("TELEGRAM_WEBHOOK_SECRET is not configured");
    await this.call("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: ["message", "callback_query"],
    });
  }

  async sendText(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async editText(
    chatId: string,
    messageId: number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    await this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      disable_web_page_preview: true,
      reply_markup: replyMarkup ?? { inline_keyboard: [] },
    });
  }

  async sendHtml(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async answerCallbackQuery(callbackQueryId: string, text: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
  }

  async editAlertText(
    chatId: string,
    messageId: number,
    ctx: AlertContext,
    footer: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    const text = formatAlertHtml(ctx) + footer;
    const markup = replyMarkup ?? { inline_keyboard: [] };
    const editText = () =>
      this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: markup,
      });
    const editCaption = () =>
      this.call("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption: text,
        parse_mode: "HTML",
        reply_markup: markup,
      });
    if (isAllowedImageUrl(ctx.imageUrl)) {
      try {
        await editCaption();
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (IGNORABLE_EDIT_ERROR.test(message)) return;
      }
    }
    try {
      await editText();
    } catch (err) {
      // Editing is cosmetic: the feedback is already saved.
      const message = err instanceof Error ? err.message : String(err);
      if (IGNORABLE_EDIT_ERROR.test(message)) return;
      throw err;
    }
  }
}
