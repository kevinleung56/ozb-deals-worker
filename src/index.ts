/** Worker entry point: fetch routes + scheduled cron handler. */
import {
  autoSyncTelegramCommands,
  checkTelegramWebhook,
  sendHealthAlerts,
  syncTelegramCommands,
  type HealthProblem,
} from "./health";
import { handleTelegramUpdate } from "./bot";
import { classifyDeal, type AiRunner } from "./classifier";
import { loadConfig, type AppConfig } from "./config";
import { buildShopperState } from "./learning";
import { fetchLive } from "./ozbargain";
import { defaultLogger, runCycle } from "./pipeline";
import { maybeSendSummaries } from "./summary";
import {
  CLASSIFIER_ALERT_AFTER_CYCLES,
  CRASH_ALERT_AFTER_FAILURES,
  DealPoller,
  FEED_ALERT_AFTER_FAILURES,
  POLLER_INSTANCE_NAME,
} from "./poller";
import { localParts } from "./schedule";
import { Repo } from "./repo";
import { TelegramClient, webhookSecretMatches } from "./telegram";
import type { Env, TelegramUpdate } from "./types";
import { extractMerchant, safeEqual } from "./util";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// Cron fallback streaks older than this are not consecutive.
const CRON_STREAK_STALE_SECONDS = 300;

function adminAuthorized(request: Request, config: AppConfig): boolean {
  if (!config.adminKey) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const token = header.slice(7).trim();
  return token.length > 0 && safeEqual(token, config.adminKey);
}

function makeAi(env: Env): AiRunner {
  return (model, inputs) =>
    (env.AI as unknown as { run(m: string, i: unknown): Promise<unknown> }).run(model, inputs);
}

export { DealPoller };

function pollerStub(env: Env): DurableObjectStub | null {
  if (!env.POLLER) return null;
  return env.POLLER.get(env.POLLER.idFromName(POLLER_INSTANCE_NAME));
}

async function storedHealthProblems(env: Env, now: number): Promise<HealthProblem[]> {
  const problems: HealthProblem[] = [];
  try {
    const repo = new Repo(env.DB);
    const kv = await repo.getKVs([
      "meta_failure_count",
      "meta_last_error",
      "digest_last_failure_at",
      "retention_last_failure_at",
    ]);
    const metaFails = Number(kv.get("meta_failure_count") ?? 0) || 0;
    if (metaFails >= 3) {
      const lastError = kv.get("meta_last_error") ?? "";
      const detail = lastError ? `: ${lastError.slice(0, 180)}` : "";
      problems.push({
        key: "meta_fetch_failed",
        message: `RSS metadata refresh failed ${metaFails} times in a row${detail}`,
      });
    }
    const checks: Array<[string, string, string]> = [
      ["digest_failed", "digest_last_failure_at", "Daily/weekly digest send failed recently"],
      [
        "retention_failed",
        "retention_last_failure_at",
        "Daily D1 retention cleanup failed recently",
      ],
    ];
    for (const [key, kvKey, message] of checks) {
      const ts = Number(kv.get(kvKey) ?? 0) || 0;
      if (ts > 0 && now - ts < 7200) problems.push({ key, message });
    }
  } catch {
    // never let health checks break the heartbeat
  }
  return problems;
}

async function maybeRunRetention(env: Env, config: AppConfig, now: number): Promise<void> {
  const repo = new Repo(env.DB);
  try {
    const local = localParts(now, config.timeZone);
    if ((await repo.getKV("retention_date")) === local.dateKey) return;
    const result = await repo.runRetention(now, {
      callsDays: config.retentionCallsDays,
      notificationsDays: config.retentionNotificationsDays,
      metaDays: config.retentionMetaDays,
      dealsDays: config.retentionDealsDays,
      priceDays: config.priceHistoryDays,
    });
    await repo.setKV("retention_date", local.dateKey);
    await repo.setKV("retention_last_failure_at", "0");
    defaultLogger("info", "retention complete", result);
  } catch (err) {
    try {
      await repo.setKV("retention_last_failure_at", String(now));
    } catch {
      // ignore
    }
    defaultLogger("warn", "retention failed", { error: errorMessage(err) });
  }
}

/**
 * Cron runs every minute as a watchdog: it makes sure the Durable Object's
 * fast-poll alarm is armed. If the poller is unreachable (or the binding is
 * absent) the cron invocation runs a cycle itself so alerts still flow.
 */
async function heartbeat(env: Env, now: number): Promise<void> {
  const config = loadConfig(env);
  const repo = new Repo(env.DB);
  const problems: HealthProblem[] = [];
  try {
    await repo.setKV("last_heartbeat_at", String(now));
  } catch {
    // liveness write is best-effort
  }
  let handled = false;
  const stub = pollerStub(env);
  if (stub) {
    try {
      const res = await stub.fetch("https://poller/ensure", { method: "POST" });
      if (res.ok) {
        const data = (await res.json()) as {
          enabled?: boolean;
          alarm_at?: number | null;
          recent_issues?: Array<{ key: string; message: string }>;
        };
        if (data.enabled === false) {
          defaultLogger("info", "cron heartbeat: poller disabled by admin");
        } else {
          defaultLogger("info", "cron heartbeat: poller active", {
            alarm_at: data.alarm_at ?? null,
          });
        }
        for (const issue of data.recent_issues ?? []) {
          problems.push({ key: issue.key, message: issue.message });
        }
        handled = true;
      } else {
        defaultLogger("warn", "cron heartbeat: poller returned an error; running cycle directly", {
          status: res.status,
        });
        problems.push({
          key: "poller_unavailable",
          message: `poller returned HTTP ${res.status}; cron is running cycles directly`,
        });
      }
    } catch (err) {
      defaultLogger("warn", "cron heartbeat: poller unavailable; running cycle directly", {
        error: errorMessage(err),
      });
      problems.push({
        key: "poller_unavailable",
        message: `poller unreachable (${errorMessage(err)}); cron is running cycles directly`,
      });
    }
  }

  problems.push(...(await checkTelegramWebhook(env, config, now)));
  problems.push(...(await storedHealthProblems(env, now)));
  await autoSyncTelegramCommands(env, config, now);
  if (handled) {
    await sendHealthAlerts(env, config, now, problems);
    await maybeSendSummaries(env, config, now);
    await maybeRunRetention(env, config, now);
    return;
  }

  const streaks = { feed: 0, classifier: 0, crash: 0, updated_at: 0 };
  try {
    const raw = await repo.getKV("cron_issue_streaks");
    if (raw) {
      const stored = JSON.parse(raw) as Partial<typeof streaks>;
      const fresh =
        typeof stored.updated_at === "number" &&
        now >= stored.updated_at &&
        now - stored.updated_at <= CRON_STREAK_STALE_SECONDS;
      if (fresh) {
        streaks.feed = stored.feed ?? 0;
        streaks.classifier = stored.classifier ?? 0;
        streaks.crash = stored.crash ?? 0;
      }
    }
  } catch {
    // start counters fresh if state is unreadable
  }
  let locked = false;
  try {
    const summary = await runCycle(env, now);
    if (summary.feed === "locked") {
      locked = true;
      defaultLogger("info", "cron fallback cycle skipped: another cycle is still running");
    } else {
      defaultLogger("info", "cycle complete", { source: "cron", ...summary });
      const feedFailed = summary.feed.startsWith("error:");
      const classifierFailed = summary.classifier_errors > 0;
      streaks.feed = feedFailed ? streaks.feed + 1 : 0;
      streaks.classifier = classifierFailed ? streaks.classifier + 1 : 0;
      streaks.crash = 0;
      if (classifierFailed && streaks.classifier >= CLASSIFIER_ALERT_AFTER_CYCLES) {
        problems.push({
          key: "classifier_errors",
          message: `Workers AI classification failed in ${streaks.classifier} consecutive cron fallback cycles`,
        });
      }
      if (summary.notifications_failed > 0) {
        problems.push({
          key: "notification_failed",
          message: `${summary.notifications_failed} Telegram alert(s) failed permanently`,
        });
      }
      if (feedFailed && streaks.feed >= FEED_ALERT_AFTER_FAILURES) {
        problems.push({
          key: "feed_error",
          message: `OzBargain feed failed ${streaks.feed} cron fallback cycles in a row: ${summary.feed.slice(0, 180)}`,
        });
      }
    }
  } catch (err) {
    const message = errorMessage(err);
    defaultLogger("error", "scheduled cycle crashed", { error: message });
    streaks.crash += 1;
    streaks.updated_at = now;
    if (streaks.crash >= CRASH_ALERT_AFTER_FAILURES) {
      problems.push({
        key: "cron_cycle_crashed",
        message: `cron fallback cycle failed ${streaks.crash} times in a row: ${message}`,
      });
    }
  }
  if (!locked) {
    streaks.updated_at = now;
    try {
      await repo.setKV("cron_issue_streaks", JSON.stringify(streaks));
    } catch {
      // counter persistence is best-effort
    }
  }
  await sendHealthAlerts(env, config, now, problems);
  await maybeSendSummaries(env, config, now);
  await maybeRunRetention(env, config, now);
}

async function handleWebhook(request: Request, env: Env, config: AppConfig): Promise<Response> {
  if (!config.telegramWebhookSecret) {
    return json({ ok: false, error: "webhook not configured" }, 503);
  }
  const header = request.headers.get("x-telegram-bot-api-secret-token");
  if (!webhookSecretMatches(header, config.telegramWebhookSecret)) {
    return json({ ok: false }, 403);
  }
  if (!config.telegramBotToken) {
    return json({ ok: false, error: "bot token not configured" }, 503);
  }
  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  if (typeof update !== "object" || update === null) {
    return json({ ok: false, error: "invalid update" }, 400);
  }

  const ctx = {
    repo: new Repo(env.DB),
    telegram: new TelegramClient(config.telegramBotToken),
    config,
    now: nowSeconds(),
    log: defaultLogger,
  };
  try {
    const result = await handleTelegramUpdate(update, ctx);
    return json({ ok: true, result });
  } catch (err) {
    defaultLogger("error", "telegram update failed", { error: errorMessage(err) });
    return json({ ok: false, error: "update failed" }, 500);
  }
}

async function runSmoke(
  env: Env,
  config: AppConfig,
  modelOverride?: string,
  titleOverride?: string,
): Promise<Record<string, unknown>> {
  const now = nowSeconds();
  const model = modelOverride || config.classifierModel;
  const feedStarted = Date.now();
  let sampleTitle =
    (titleOverride || "").trim() || "Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU";
  let feed: Record<string, unknown>;
  try {
    const live = await fetchLive(config.liveUrl, now - 180, { timeoutMs: config.feedTimeoutMs });
    const deals = live.records.filter((r) => r.dealType === "Deal" && r.action === "Post");
    if (!titleOverride && deals.length > 0) sampleTitle = deals[deals.length - 1].title;
    feed = {
      ok: true,
      ms: Date.now() - feedStarted,
      timestamp: live.timestamp,
      records: live.records.length,
      deals: deals.length,
      sample_titles: deals.slice(-3).map((d) => d.title),
    };
  } catch (err) {
    feed = { ok: false, ms: Date.now() - feedStarted, error: errorMessage(err) };
  }

  let ai: Record<string, unknown>;
  try {
    const result = await classifyDeal({
      ai: makeAi(env),
      model,
      shopperState: buildShopperState({ profile: config.profile }),
      deal: { title: sampleTitle, merchant: extractMerchant(sampleTitle) },
      now,
      timeoutMs: config.aiTimeoutMs,
    });
    ai = {
      ok: true,
      model,
      latency_ms: result.latencyMs,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      verdict: result.verdict,
      confidence: result.confidence,
      match: result.matchScore,
      category: result.category,
      sample_title: sampleTitle,
    };
  } catch (err) {
    ai = { ok: false, model, error: errorMessage(err), sample_title: sampleTitle };
  }

  return { ok: feed.ok === true && ai.ok === true, feed, ai };
}

async function handleAdmin(
  request: Request,
  env: Env,
  config: AppConfig,
  path: string,
): Promise<Response> {
  if (!config.adminKey) return json({ ok: false, error: "not found" }, 404);
  if (!adminAuthorized(request, config)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  if (path === "/admin/run" && request.method === "POST") {
    const summary = await runCycle(env, nowSeconds(), { config });
    return json({ ok: true, summary });
  }
  if (path === "/admin/stats" && request.method === "GET") {
    const repo = new Repo(env.DB);
    return json({ ok: true, stats: await repo.stats(nowSeconds()) });
  }
  if (path === "/admin/smoke" && (request.method === "GET" || request.method === "POST")) {
    const params = new URL(request.url).searchParams;
    const modelOverride = params.get("model") || undefined;
    const titleOverride = params.get("title")?.slice(0, 400) || undefined;
    const result = await runSmoke(env, config, modelOverride, titleOverride);
    return json(result, result.ok === true ? 200 : 502);
  }
  if (path === "/admin/test-telegram" && request.method === "POST") {
    if (!config.telegramBotToken || !config.telegramChatId) {
      return json({ ok: false, error: "Telegram is not configured" }, 400);
    }
    try {
      const tg = new TelegramClient(config.telegramBotToken);
      await tg.sendText(
        config.telegramChatId,
        "ozb-deals test ✅ Telegram is wired up. Send /help for commands.",
      );
      return json({ ok: true });
    } catch (err) {
      return json({ ok: false, error: errorMessage(err) }, 502);
    }
  }
  if (path === "/admin/telegram-commands" && request.method === "POST") {
    if (!config.telegramBotToken) {
      return json({ ok: false, error: "Telegram is not configured" }, 400);
    }
    const synced = await syncTelegramCommands(env, config, nowSeconds(), true);
    return synced
      ? json({ ok: true })
      : json({ ok: false, error: "failed to register Telegram commands" }, 502);
  }
  if (path === "/admin/telegram-webhook") {
    if (!config.telegramBotToken) {
      return json({ ok: false, error: "Telegram is not configured" }, 400);
    }
    try {
      const tg = new TelegramClient(config.telegramBotToken);
      if (request.method === "GET") {
        return json({ ok: true, webhook: await tg.getWebhookInfo() });
      }
      if (request.method === "POST") {
        const url = `${new URL(request.url).origin}/telegram/webhook`;
        await tg.setWebhook(url, config.telegramWebhookSecret);
        await syncTelegramCommands(env, config, nowSeconds(), true);
        return json({ ok: true, webhook: await tg.getWebhookInfo() });
      }
      return json({ ok: false, error: "method not allowed" }, 405);
    } catch (err) {
      return json({ ok: false, error: errorMessage(err) }, 502);
    }
  }
  if (path === "/admin/poller") {
    const stub = pollerStub(env);
    if (!stub) return json({ ok: false, error: "poller is not configured" }, 503);
    try {
      if (request.method === "GET") {
        const res = await stub.fetch("https://poller/status");
        const poller = await res.json();
        return json({ ok: res.ok, poller }, res.ok ? 200 : 502);
      }
      if (request.method === "POST") {
        const action = new URL(request.url).searchParams.get("action") ?? "start";
        if (action !== "start" && action !== "stop" && action !== "ensure") {
          return json({ ok: false, error: "action must be start, stop or ensure" }, 400);
        }
        const res = await stub.fetch(`https://poller/${action}`, { method: "POST" });
        const poller = await res.json();
        return json({ ok: res.ok, poller }, res.ok ? 200 : 502);
      }
      return json({ ok: false, error: "method not allowed" }, 405);
    } catch (err) {
      return json({ ok: false, error: errorMessage(err) }, 502);
    }
  }
  return json({ ok: false, error: "not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if ((path === "/" || path === "/health") && request.method === "GET") {
      return json({ ok: true, service: "ozb-deals-worker" });
    }
    if (path === "/health/deep" && request.method === "GET") {
      let lastHeartbeat: number | null = null;
      try {
        lastHeartbeat = await new Repo(env.DB).getIntKV("last_heartbeat_at");
      } catch {
        // treat D1 errors as unhealthy
      }
      const now = nowSeconds();
      const fresh = lastHeartbeat !== null && now - lastHeartbeat <= 300;
      return json(
        { ok: fresh, last_heartbeat_at: lastHeartbeat, max_age_seconds: 300 },
        fresh ? 200 : 503,
      );
    }
    const config = loadConfig(env);
    if (path === "/telegram/webhook" && request.method === "POST") {
      return handleWebhook(request, env, config);
    }
    if (path.startsWith("/admin/")) {
      return handleAdmin(request, env, config, path);
    }
    return json({ ok: false, error: "not found" }, 404);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = Math.floor((controller.scheduledTime || Date.now()) / 1000);
    ctx.waitUntil(
      heartbeat(env, now).catch((err) =>
        defaultLogger("error", "scheduled heartbeat failed", { error: errorMessage(err) }),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
