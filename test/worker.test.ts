import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { Repo } from "../src/repo";
import type { Env } from "../src/types";
import { callbackUpdate, commandUpdate, MemoryD1 } from "./helpers";

function makeEnv(db: MemoryD1, overrides: Record<string, unknown> = {}): Env {
  return {
    DB: db.asD1(),
    AI: {
      run: async () => ({
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
        usage: { prompt_tokens: 500, completion_tokens: 20 },
      }),
    },
    CLASSIFIER_MODEL: "@cf/test/model",
    TELEGRAM_BOT_TOKEN: "123:test-token",
    TELEGRAM_CHAT_ID: "12345",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    ADMIN_KEY: "admin-key",
    ...overrides,
  } as unknown as Env;
}

async function seedAlert(repo: Repo, nodeId: number, title: string, now = 1_800_000_000) {
  await repo.upsertLiveDeal(
    {
      nodeId,
      title,
      permalink: `https://www.ozbargain.com.au/node/${nodeId}`,
      dealType: "Deal",
      action: "Post",
      postedTs: now - 60,
      author: "",
    },
    now - 60,
  );
  await repo.saveClassification(
    nodeId,
    {
      verdict: "alert",
      confidence: 0.92,
      matchScore: 4,
      category: "electronics",
      model: "test-model",
      latencyMs: 100,
      inputTokens: 100,
      outputTokens: 20,
      raw: {},
    },
    now - 50,
  );
}

function webhookRequest(body: unknown, secret: string | null = "webhook-secret"): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return new Request("https://ozb-deals.example/telegram/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function adminRequest(path: string, token: string | null, method = "GET"): Request {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://ozb-deals.example${path}`, { method, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("worker HTTP routes", () => {
  it("serves health without auth and 404s unknown routes", async () => {
    const db = new MemoryD1();
    const env = makeEnv(db);
    const health = await worker.fetch(new Request("https://x.test/health"), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "ozb-deals-worker" });
    const missing = await worker.fetch(new Request("https://x.test/nope"), env);
    expect(missing.status).toBe(404);
    const staleDeep = await worker.fetch(new Request("https://x.test/health/deep"), env);
    expect(staleDeep.status).toBe(503);
    const now = Math.floor(Date.now() / 1000);
    await new Repo(db.asD1()).setKV("last_heartbeat_at", String(now));
    const freshDeep = await worker.fetch(new Request("https://x.test/health/deep"), env);
    expect(freshDeep.status).toBe(200);
  });

  it("rejects webhook calls with a missing or wrong secret", async () => {
    const env = makeEnv(new MemoryD1());
    const noSecret = await worker.fetch(webhookRequest(callbackUpdate("fb:like:1"), null), env);
    expect(noSecret.status).toBe(403);
    const wrong = await worker.fetch(webhookRequest(callbackUpdate("fb:like:1"), "nope"), env);
    expect(wrong.status).toBe(403);
    const unconfigured = await worker.fetch(
      webhookRequest(callbackUpdate("fb:like:1")),
      makeEnv(new MemoryD1(), { TELEGRAM_WEBHOOK_SECRET: "" }),
    );
    expect(unconfigured.status).toBe(503);
  });

  it("returns 400 for malformed webhook JSON", async () => {
    const env = makeEnv(new MemoryD1());
    const req = new Request("https://x.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "webhook-secret" },
      body: "{not json",
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(400);
  });

  it("handles a feedback callback end-to-end via the Telegram API", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    await seedAlert(repo, 1001, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    const env = makeEnv(db);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const res = await worker.fetch(webhookRequest(callbackUpdate("fb:like:1001")), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: "feedback:like:1001" });

    expect(calls.map((c) => c.url)).toEqual([
      "https://api.telegram.org/bot123:test-token/answerCallbackQuery",
      "https://api.telegram.org/bot123:test-token/editMessageText",
    ]);
    expect(calls[0].body).toMatchObject({
      callback_query_id: "cb-1",
      text: "Saved: more like this 👍",
    });
    expect(calls[1].body).toMatchObject({ chat_id: "12345", message_id: 77, parse_mode: "HTML" });
    expect(String(calls[1].body.text)).toContain("Recorded: more deals like this");
    expect(calls[1].body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "↩︎ Undo", callback_data: "undo:1001" }]],
    });
    expect((await repo.getFeedback(1001))?.signal).toBe("like");
  });

  it("handles a command message and ignores non-owner updates without calling Telegram", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    await seedAlert(repo, 1002, "Samsung SSD $149 @ Amazon AU");
    const env = makeEnv(db);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("getUpdates")) {
        // not expected
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 123 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await worker.fetch(webhookRequest(commandUpdate("/want Espresso machines")), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: "command:want" });
    expect((await repo.listPreferences()).want).toEqual(["Espresso machines"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bot123:test-token/sendMessage");
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: "12345" });

    fetchMock.mockClear();
    const ignored = await worker.fetch(
      webhookRequest(callbackUpdate("fb:like:1002", { fromId: 777, chatId: 777 })),
      env,
    );
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ ok: true, result: "ignored:not_owner" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await repo.getFeedback(1002)).toBeNull();
  });
});

describe("admin routes", () => {
  it("requires a configured ADMIN_KEY and matching bearer token", async () => {
    const db = new MemoryD1();
    const env = makeEnv(db);
    expect((await worker.fetch(adminRequest("/admin/stats", null), env)).status).toBe(401);
    expect((await worker.fetch(adminRequest("/admin/stats", "wrong"), env)).status).toBe(401);
    const ok = await worker.fetch(adminRequest("/admin/stats", "admin-key"), env);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      ok: true,
      stats: { deals_total: 0, feedback_total: 0, mutes_total: 0, preferences_total: 0 },
    });

    const disabledEnv = makeEnv(new MemoryD1(), { ADMIN_KEY: "" });
    const disabled = await worker.fetch(adminRequest("/admin/stats", "admin-key"), disabledEnv);
    expect(disabled.status).toBe(404);
  });

  it("runs a cycle manually via POST /admin/run", async () => {
    const now = Math.floor(Date.now() / 1000);
    const env = makeEnv(new MemoryD1());
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              timestamp: now - 10,
              records: [
                {
                  action: "Post",
                  type: "Deal",
                  title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
                  link: "/node/2001",
                  timestamp: now - 20,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const res = await worker.fetch(adminRequest("/admin/run", "admin-key", "POST"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; summary: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.summary).toMatchObject({
      feed: "ok",
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      classifier_errors: 0,
    });
  });

  it("smoke test checks live feed reachability from Cloudflare and one AI classification", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = new MemoryD1();
    const aiRun = vi.fn(async () => ({
      response: JSON.stringify({
        verdict: "alert",
        confidence: 0.88,
        match: 4,
        category: "electronics",
      }),
      usage: { prompt_tokens: 640, completion_tokens: 24 },
    }));
    const env = makeEnv(db, { AI: { run: aiRun } });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            timestamp: now,
            records: [
              {
                action: "Post",
                type: "Deal",
                title: "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
                link: "/node/3001",
                timestamp: now - 30,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await worker.fetch(adminRequest("/admin/smoke", "admin-key"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      feed: Record<string, unknown>;
      ai: Record<string, unknown>;
    };
    expect(body.ok).toBe(true);
    expect(body.feed).toMatchObject({ ok: true, records: 1, deals: 1 });
    expect(body.ai).toMatchObject({
      ok: true,
      model: "@cf/test/model",
      verdict: "alert",
      confidence: 0.88,
      match: 4,
      category: "electronics",
      input_tokens: 640,
      output_tokens: 24,
      sample_title: "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
    });
    expect(aiRun).toHaveBeenCalledTimes(1);
    const [model, inputs] = aiRun.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(model).toBe("@cf/test/model");
    expect(Array.isArray(inputs.messages)).toBe(true);
    // Smoke test must not pollute state tables.
    const repo = new Repo(db.asD1());
    expect((await repo.stats(now)).deals_total).toBe(0);
  });

  it("smoke test reports a failing feed with HTTP 502", async () => {
    const env = makeEnv(new MemoryD1());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>Just a moment...</html>", { status: 200 })),
    );
    const res = await worker.fetch(adminRequest("/admin/smoke", "admin-key"), env);
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      ok: boolean;
      feed: { ok: boolean; error?: string };
      ai: { ok: boolean };
    };
    expect(body.ok).toBe(false);
    expect(body.feed.ok).toBe(false);
    expect(body.feed.error).toContain("HTML instead of JSON");
    expect(body.ai.ok).toBe(true);
  });

  it("sends a plain test message via /admin/test-telegram", async () => {
    const env = makeEnv(new MemoryD1());
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await worker.fetch(adminRequest("/admin/test-telegram", "admin-key", "POST"), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bot123:test-token/sendMessage");
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: "12345" });
  });

  it("reads and registers the Telegram webhook via /admin/telegram-webhook", async () => {
    const env = makeEnv(new MemoryD1());
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        calls.push({ url, body });
        if (url.endsWith("/getWebhookInfo")) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                url: "https://ozb-deals.example/telegram/webhook",
                pending_update_count: 0,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const unauth = await worker.fetch(
      new Request("https://ozb-deals.example/admin/telegram-webhook"),
      env,
    );
    expect(unauth.status).toBe(401);

    const get = await worker.fetch(adminRequest("/admin/telegram-webhook", "admin-key"), env);
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({
      ok: true,
      webhook: { url: "https://ozb-deals.example/telegram/webhook" },
    });
    expect(calls[0].url).toBe("https://api.telegram.org/bot123:test-token/getWebhookInfo");

    calls.length = 0;
    const post = await worker.fetch(
      adminRequest("/admin/telegram-webhook", "admin-key", "POST"),
      env,
    );
    expect(post.status).toBe(200);
    expect(calls[0].url).toBe("https://api.telegram.org/bot123:test-token/setWebhook");
    expect(calls[0].body).toMatchObject({
      url: "https://ozb-deals.example/telegram/webhook",
      secret_token: "webhook-secret",
      allowed_updates: ["message", "callback_query"],
    });
    expect(calls.some((call) => call.url.endsWith("/setMyCommands"))).toBe(true);
    expect(calls[calls.length - 1].url).toContain("/getWebhookInfo");
  });

  it("registers the Telegram command menu via /admin/telegram-commands", async () => {
    const env = makeEnv(new MemoryD1());
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const unauth = await worker.fetch(
      new Request("https://x.test/admin/telegram-commands", { method: "POST" }),
      env,
    );
    expect(unauth.status).toBe(401);

    const res = await worker.fetch(
      adminRequest("/admin/telegram-commands", "admin-key", "POST"),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.telegram.org/bot123:test-token/setMyCommands");
    const commands = calls[0].body.commands as Array<{ command: string; description: string }>;
    expect(commands.map((c) => c.command)).toEqual(
      expect.arrayContaining([
        "help",
        "want",
        "avoid",
        "mute",
        "feedback",
        "clear",
        "why",
        "stats",
      ]),
    );
    expect(commands.length).toBeLessThanOrEqual(100);
    expect(commands.every((c) => c.description.length > 0 && c.description.length <= 256)).toBe(
      true,
    );
  });

  it("returns 400 for test-telegram when Telegram is not configured", async () => {
    const env = makeEnv(new MemoryD1(), { TELEGRAM_BOT_TOKEN: "" });
    const res = await worker.fetch(adminRequest("/admin/test-telegram", "admin-key", "POST"), env);
    expect(res.status).toBe(400);
  });
});

function fakePollerNamespace(
  calls: string[],
  respond?: (url: string, init?: RequestInit) => Response,
) {
  const stub = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (respond) return respond(url, init);
      return new Response(
        JSON.stringify({ enabled: true, interval_seconds: 20, alarm_at: Date.now() + 1000 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  };
  const namespace = {
    idFromName: vi.fn((name: string) => {
      calls.push(`idFromName:${name}`);
      return "default-id";
    }),
    get: vi.fn(() => stub),
  } as unknown as DurableObjectNamespace;
  return { namespace, stub };
}

function waitUntilContext(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
    } as unknown as ExecutionContext,
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

function scheduledController(ms: number): ScheduledController {
  return {
    scheduledTime: ms,
    cron: "* * * * *",
    noRetry: () => undefined,
  } as unknown as ScheduledController;
}

describe("scheduled heartbeat and poller admin", () => {
  it("cron heartbeat ensures the poller alarm instead of running a cycle itself", async () => {
    const db = new MemoryD1();
    const calls: string[] = [];
    const { namespace, stub } = fakePollerNamespace(calls);
    const env = makeEnv(db, { POLLER: namespace, TELEGRAM_BOT_TOKEN: "" });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { ctx, flush } = waitUntilContext();

    await worker.scheduled!(scheduledController(Date.now()), env, ctx);
    await flush();

    expect(stub.fetch).toHaveBeenCalledWith("https://poller/ensure", { method: "POST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to running a cycle when the poller is unreachable", async () => {
    const db = new MemoryD1();
    const { namespace } = fakePollerNamespace([], () => {
      throw new Error("poller unavailable");
    });
    const env = makeEnv(db, { POLLER: namespace });
    const now = Math.floor(Date.now() / 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("api.telegram.org")) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            timestamp: now,
            records: [
              {
                action: "Post",
                type: "Deal",
                title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
                link: "/node/7001",
                timestamp: now - 5,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const { ctx, flush } = waitUntilContext();

    await worker.scheduled!(scheduledController(now * 1000), env, ctx);
    await flush();

    const deal = await new Repo(db.asD1()).getDeal(7001);
    expect(deal?.title).toContain("Samsung 990 Pro 2TB SSD");
  });

  it("throttles cron fallback feed alerts until three consecutive failed cycles", async () => {
    const db = new MemoryD1();
    const { namespace } = fakePollerNamespace([], () => {
      throw new Error("poller unavailable");
    });
    const env = makeEnv(db, { POLLER: namespace });
    const messages: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("api.telegram.org")) {
          if (url.endsWith("/sendMessage")) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
            messages.push(String(body.text ?? ""));
          }
          return new Response(
            JSON.stringify({
              ok: true,
              result: url.endsWith("/getWebhookInfo")
                ? { url: "https://x.test/telegram/webhook", pending_update_count: 0 }
                : { message_id: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error("The operation was aborted due to timeout");
      }),
    );

    const runCron = async () => {
      const { ctx, flush } = waitUntilContext();
      await worker.scheduled!(scheduledController(Date.now()), env, ctx);
      await flush();
    };
    const feedAlerts = () => messages.filter((m) => m.includes("OzBargain feed failed"));

    await runCron();
    await runCron();
    expect(feedAlerts()).toHaveLength(0);
    await runCron();
    expect(feedAlerts()).toHaveLength(1);
    await runCron();
    expect(feedAlerts()).toHaveLength(1);
  });

  it("does not count stale cron fallback streaks across a healthy poller period", async () => {
    const db = new MemoryD1();
    let pollerHealthy = false;
    const { namespace } = fakePollerNamespace([], () => {
      if (!pollerHealthy) throw new Error("poller unavailable");
      return new Response(JSON.stringify({ enabled: true, interval_seconds: 20, alarm_at: 123 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const env = makeEnv(db, { POLLER: namespace });
    const messages: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("api.telegram.org")) {
          if (url.endsWith("/sendMessage")) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
            messages.push(String(body.text ?? ""));
          }
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("feed timeout");
      }),
    );
    const runCron = async (at: number) => {
      const { ctx, flush } = waitUntilContext();
      await worker.scheduled!(scheduledController(at * 1000), env, ctx);
      await flush();
    };
    const base = 1_800_000_000;
    await runCron(base);
    await runCron(base + 60);
    expect(messages.filter((m) => m.includes("OzBargain feed failed"))).toHaveLength(0);

    pollerHealthy = true;
    await runCron(base + 120);
    pollerHealthy = false;
    await runCron(base + 600);

    expect(messages.filter((m) => m.includes("OzBargain feed failed"))).toHaveLength(0);
  });

  it("does nothing in cron when the poller is disabled by admin", async () => {
    const db = new MemoryD1();
    const { namespace } = fakePollerNamespace(
      [],
      () => new Response(JSON.stringify({ enabled: false }), { status: 200 }),
    );
    const env = makeEnv(db, { POLLER: namespace, TELEGRAM_BOT_TOKEN: "" });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { ctx, flush } = waitUntilContext();

    await worker.scheduled!(scheduledController(Date.now()), env, ctx);
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await new Repo(db.asD1()).getKV("live_last_ts")).toBeNull();
  });

  it("sends a rate-limited Telegram health alert for recent poller issues", async () => {
    const db = new MemoryD1();
    const issue = {
      key: "classifier_errors",
      message: "Workers AI classification failed 2 times in one cycle",
      at: 1_800_000_000,
    };
    const { namespace } = fakePollerNamespace(
      [],
      () =>
        new Response(
          JSON.stringify({
            enabled: true,
            interval_seconds: 20,
            alarm_at: 123,
            recent_issues: [issue],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const env = makeEnv(db, { POLLER: namespace });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const now = 1_800_000_000;
    const first = waitUntilContext();
    await worker.scheduled!(scheduledController(now * 1000), env, first.ctx);
    await first.flush();

    const messages = calls.filter((call) => call.url.endsWith("/sendMessage"));
    expect(messages).toHaveLength(1);
    expect(messages[0].url).toBe("https://api.telegram.org/bot123:test-token/sendMessage");
    expect(messages[0].body).toMatchObject({ chat_id: "12345" });
    expect(String(messages[0].body.text)).toContain(
      "⚠️ ozb-deals: Workers AI classification failed 2 times in one cycle",
    );

    const second = waitUntilContext();
    await worker.scheduled!(scheduledController((now + 30) * 1000), env, second.ctx);
    await second.flush();
    expect(calls.filter((call) => call.url.endsWith("/sendMessage"))).toHaveLength(1);
  });

  it("includes the last RSS metadata error in the cron health alert", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    await repo.setKV("meta_failure_count", "5");
    await repo.setKV("meta_last_error", "RSS returned HTTP 503");
    const { namespace } = fakePollerNamespace(
      [],
      () =>
        new Response(JSON.stringify({ enabled: true, interval_seconds: 20, alarm_at: 123 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const env = makeEnv(db, { POLLER: namespace });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const now = 1_800_000_000;
    const { ctx, flush } = waitUntilContext();
    await worker.scheduled!(scheduledController(now * 1000), env, ctx);
    await flush();

    const messages = calls.filter((call) => call.url.endsWith("/sendMessage"));
    expect(messages).toHaveLength(1);
    expect(String(messages[0].body.text)).toContain(
      "⚠️ ozb-deals: RSS metadata refresh failed 5 times in a row: RSS returned HTTP 503",
    );
  });

  it("auto-registers a missing Telegram webhook on the cron heartbeat", async () => {
    const db = new MemoryD1();
    const poller = fakePollerNamespace(
      [],
      () =>
        new Response(JSON.stringify({ enabled: true, interval_seconds: 20, alarm_at: 123 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const env = makeEnv(db, {
      POLLER: poller.namespace,
      PUBLIC_BASE_URL: "https://ozb-deals.example",
      WEBHOOK_CHECK_INTERVAL_SECONDS: "300",
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let webhookUrl = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url, body });
        if (url.endsWith("/getWebhookInfo")) {
          return new Response(JSON.stringify({ ok: true, result: { url: webhookUrl } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/setWebhook")) {
          webhookUrl = String(body.url);
          return new Response(JSON.stringify({ ok: true, result: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const now = 1_800_000_000;
    const first = waitUntilContext();
    await worker.scheduled!(scheduledController(now * 1000), env, first.ctx);
    await first.flush();

    const set = calls.find((c) => c.url.endsWith("/setWebhook"));
    expect(set?.body).toMatchObject({
      url: "https://ozb-deals.example/telegram/webhook",
      secret_token: "webhook-secret",
      allowed_updates: ["message", "callback_query"],
    });
    expect(calls.some((c) => c.url.endsWith("/setMyCommands"))).toBe(true);
    const alert = calls.find((c) => c.url.endsWith("/sendMessage"));
    expect(String(alert?.body.text)).toContain(
      "Telegram webhook was missing; automatically re-registered it.",
    );

    const countBefore = calls.length;
    const withinInterval = waitUntilContext();
    await worker.scheduled!(scheduledController((now + 60) * 1000), env, withinInterval.ctx);
    await withinInterval.flush();
    expect(calls.length).toBe(countBefore);

    const afterInterval = waitUntilContext();
    await worker.scheduled!(scheduledController((now + 400) * 1000), env, afterInterval.ctx);
    await afterInterval.flush();
    expect(calls.filter((c) => c.url.endsWith("/setWebhook"))).toHaveLength(1);
  });

  it("sends the daily digest from the cron heartbeat", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 8, 0, 0) / 1000; // 08:00 UTC
    await repo.upsertLiveDeal(
      {
        nodeId: 9801,
        title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
        permalink: "https://www.ozbargain.com.au/node/9801",
        dealType: "Deal",
        action: "Post",
        postedTs: now - 3600,
        author: "",
      },
      now - 3600,
    );
    await repo.saveClassification(
      9801,
      {
        verdict: "alert",
        confidence: 0.9,
        matchScore: 4,
        category: "electronics",
        model: "test-model",
        latencyMs: 100,
        inputTokens: 100,
        outputTokens: 20,
        raw: {},
      },
      now - 3500,
    );
    await repo.enqueueNotification(9801, now - 3400);
    await repo.markNotificationSent(9801, now - 3000, 501);
    const poller = fakePollerNamespace(
      [],
      () =>
        new Response(JSON.stringify({ enabled: true, interval_seconds: 20, alarm_at: 123 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const env = makeEnv(db, {
      POLLER: poller.namespace,
      TIMEZONE: "UTC",
      DIGEST_HOUR: "8",
      WEEKLY_SUMMARY_DAY: "",
      QUIET_HOURS_START: "",
      QUIET_HOURS_END: "",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const { ctx, flush } = waitUntilContext();

    await worker.scheduled!(scheduledController(now * 1000), env, ctx);
    await flush();

    const calls = (
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
        [string, RequestInit]
      >
    ).filter(([url]) => String(url).endsWith("/sendMessage"));
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0][1].body)) as {
      text: string;
    };
    expect(body.text).toContain("daily digest — 2026-12-25");
    expect(body.text).toContain("New deals: 1 · Alerts sent: 1");
  });

  it("proxies /admin/poller status and start/stop actions to the Durable Object", async () => {
    const calls: string[] = [];
    const { namespace, stub } = fakePollerNamespace(calls, (url) => {
      const stopped = url.endsWith("/stop");
      return new Response(
        JSON.stringify({
          enabled: !stopped,
          interval_seconds: 20,
          alarm_at: stopped ? null : 123,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const env = makeEnv(new MemoryD1(), { POLLER: namespace });

    const unauth = await worker.fetch(adminRequest("/admin/poller", null), env);
    expect(unauth.status).toBe(401);

    const status = await worker.fetch(adminRequest("/admin/poller", "admin-key"), env);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ ok: true, poller: { enabled: true } });

    const stop = await worker.fetch(
      adminRequest("/admin/poller?action=stop", "admin-key", "POST"),
      env,
    );
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({
      ok: true,
      poller: { enabled: false, alarm_at: null },
    });

    expect(calls).toContain("https://poller/status");
    expect(calls).toContain("https://poller/stop");
    expect(stub.fetch).toHaveBeenCalledTimes(2);

    const bad = await worker.fetch(
      adminRequest("/admin/poller?action=boom", "admin-key", "POST"),
      env,
    );
    expect(bad.status).toBe(400);

    const missing = await worker.fetch(
      adminRequest("/admin/poller", "admin-key"),
      makeEnv(new MemoryD1()),
    );
    expect(missing.status).toBe(503);
  });
});
