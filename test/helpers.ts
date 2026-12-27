/** Test helpers: in-memory D1 shim over node:sqlite + fake collaborators. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "../src/config";
import type { AlertContext, Env, FeedbackSignal, Profile, TelegramUpdate } from "../src/types";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const SCHEMA = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(MIGRATIONS_DIR, name), "utf8"))
  .join("\n");

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

interface StatementResult {
  success: true;
  results: Record<string, unknown>[];
  meta: { changes: number; last_row_id: number };
}

const READER = /^\s*(SELECT|WITH|PRAGMA)\b/i;

class ShimStatement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly onQuery: () => void = () => undefined,
  ) {}

  bind(...params: unknown[]): ShimStatement {
    const next = new ShimStatement(this.db, this.sql, this.onQuery);
    next.params = params.map(normalizeParam);
    return next;
  }

  /** Execute synchronously; used by both the async API and batch(). */
  executeSync(): StatementResult {
    const stmt = this.db.prepare(this.sql);
    if (READER.test(this.sql)) {
      const rows = stmt.all(...(this.params as never[])) as Array<Record<string, unknown>>;
      return {
        success: true,
        results: rows.map((r) => ({ ...r })),
        meta: { changes: 0, last_row_id: 0 },
      };
    }
    const res = stmt.run(...(this.params as never[]));
    return {
      success: true,
      results: [],
      meta: { changes: Number(res.changes), last_row_id: Number(res.lastRowid) },
    };
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    this.onQuery();
    const res = this.executeSync();
    const row = res.results[0];
    if (row === undefined) return null;
    if (colName !== undefined) return (row[colName] ?? null) as T | null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ success: true; results: T[] }> {
    this.onQuery();
    const res = this.executeSync();
    return { success: true, results: res.results as T[] };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    this.onQuery();
    const res = this.executeSync();
    return { success: true, meta: res.meta };
  }
}

/** Minimal D1Database-compatible in-memory database for tests. */
export class MemoryD1 {
  readonly db: DatabaseSync;
  /** Number of D1 round trips made (each counts as a Worker subrequest). */
  subrequests = 0;

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(SCHEMA);
  }

  prepare(sql: string): ShimStatement {
    return new ShimStatement(this.db, sql, () => {
      this.subrequests += 1;
    });
  }

  /** Like real D1: a batch runs in one transaction and counts as one request. */
  async batch(statements: ShimStatement[]): Promise<StatementResult[]> {
    this.subrequests += 1;
    const results: StatementResult[] = [];
    this.db.exec("BEGIN");
    try {
      for (const statement of statements) results.push(statement.executeSync());
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return results;
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.db.exec(sql);
    return { count: 0, duration: 0 };
  }

  close(): void {
    this.db.close();
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

export const EMPTY_PROFILE: Profile = { about: "", want: [], avoid: [] };

/** Non-empty profile so pipeline tests exercise personalized-mode behaviour. */
export const TEST_PROFILE: Profile = {
  about: "I like tech bargains.",
  want: ["Computers", "Monitors", "SSDs"],
  avoid: ["Groceries"],
};

export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig({} as Env);
  return {
    ...base,
    telegramBotToken: "123:test-token",
    telegramChatId: "12345",
    telegramWebhookSecret: "webhook-secret",
    adminKey: "admin-key",
    profile: TEST_PROFILE,
    learningPhaseDays: 0,
    ...overrides,
  };
}

export interface SentAlert {
  ctx: AlertContext;
  chatId: string;
  learningMode: boolean;
}

/** Records Telegram API interactions instead of calling the network. */
export class FakeTelegram {
  sentAlerts: SentAlert[] = [];
  answers: Array<{ id: string; text: string }> = [];
  edits: Array<{
    chatId: string;
    messageId: number;
    ctx: AlertContext;
    footer: string;
    replyMarkup?: Record<string, unknown>;
  }> = [];
  texts: Array<{ chatId: string; text: string; replyMarkup?: Record<string, unknown> }> = [];
  textEdits: Array<{
    chatId: string;
    messageId: number;
    text: string;
    replyMarkup?: Record<string, unknown>;
  }> = [];
  failSendAlert: Error | null = null;
  sendAttempts = 0;
  nextMessageId = 500;

  async sendAlert(
    ctx: AlertContext,
    chatId: string,
    opts: { learningMode?: boolean } = {},
  ): Promise<number> {
    this.sendAttempts += 1;
    if (this.failSendAlert) throw this.failSendAlert;
    this.sentAlerts.push({ ctx, chatId, learningMode: opts.learningMode === true });
    return this.nextMessageId++;
  }

  async sendText(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    this.texts.push({ chatId, text, ...(replyMarkup ? { replyMarkup } : {}) });
  }

  async sendHtml(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    this.texts.push({ chatId, text, ...(replyMarkup ? { replyMarkup } : {}) });
  }

  async editText(
    chatId: string,
    messageId: number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    this.textEdits.push({ chatId, messageId, text, replyMarkup });
  }

  async answerCallbackQuery(id: string, text: string): Promise<void> {
    this.answers.push({ id, text });
  }

  async editAlertText(
    chatId: string,
    messageId: number,
    ctx: AlertContext,
    footer: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    this.edits.push({ chatId, messageId, ctx, footer, replyMarkup });
  }
}

export function callbackUpdate(
  data: string,
  opts: { fromId?: number; chatId?: number; messageId?: number; callbackId?: string } = {},
): TelegramUpdate {
  const fromId = opts.fromId ?? 12345;
  const chatId = opts.chatId ?? 12345;
  return {
    update_id: 1,
    callback_query: {
      id: opts.callbackId ?? "cb-1",
      from: { id: fromId, first_name: "Kevin" },
      message: { message_id: opts.messageId ?? 77, chat: { id: chatId, type: "private" } },
      data,
    },
  };
}

export function commandUpdate(
  text: string,
  opts: { fromId?: number; chatId?: number } = {},
): TelegramUpdate {
  const fromId = opts.fromId ?? 12345;
  const chatId = opts.chatId ?? 12345;
  return {
    update_id: 2,
    message: {
      message_id: 88,
      from: { id: fromId, first_name: "Kevin" },
      chat: { id: chatId, type: "private" },
      text,
    },
  };
}

export const SIGNAL_LABELS: Record<FeedbackSignal, string> = {
  like: "like",
  nope: "nope",
  mute: "mute",
};
