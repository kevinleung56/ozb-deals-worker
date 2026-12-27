import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import type { Logger } from "../src/pipeline";
import { DealPoller } from "../src/poller";
import { Repo } from "../src/repo";
import type { Env } from "../src/types";
import { MemoryD1 } from "./helpers";

const quiet: Logger = () => undefined;

/** Minimal DurableObjectStorage fake: KV values + the alarm slot. */
class FakeDurableStorage {
  alarm: number | null = null;
  alarmWrites: number[] = [];
  values = new Map<string, unknown>();

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(scheduledTimeMs: number | Date): Promise<void> {
    this.alarm = typeof scheduledTimeMs === "number" ? scheduledTimeMs : scheduledTimeMs.getTime();
    this.alarmWrites.push(this.alarm);
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
}

function makePoller(storage: FakeDurableStorage, env: Env): DealPoller {
  return new DealPoller({ storage } as unknown as DurableObjectState, env, quiet);
}

function pollerEnv(db: MemoryD1, overrides: Record<string, unknown> = {}): Env {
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
        usage: { prompt_tokens: 600, completion_tokens: 24 },
      }),
    },
    CLASSIFIER_MODEL: "@cf/test/model",
    TELEGRAM_BOT_TOKEN: "123:test-token",
    TELEGRAM_CHAT_ID: "12345",
    POLL_INTERVAL_SECONDS: "20",
    // Poller tests use the real clock; keep them deterministic during quiet hours.
    QUIET_HOURS_START: "",
    QUIET_HOURS_END: "",
    ...overrides,
  } as unknown as Env;
}

function stubFeedAndTelegram(title = "Samsung 990 Pro 2TB NVMe SSD $149 @ Amazon AU") {
  const now = Math.floor(Date.now() / 1000);
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 321 } }), {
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
            title,
            link: "/node/5001",
            timestamp: now - 5,
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("poller config", () => {
  it("defaults POLL_INTERVAL_SECONDS to 10 and accepts overrides within 10-60", () => {
    expect(loadConfig({} as Env).pollIntervalSeconds).toBe(10);
    expect(loadConfig({ POLL_INTERVAL_SECONDS: "30" } as Env).pollIntervalSeconds).toBe(30);
    expect(loadConfig({ POLL_INTERVAL_SECONDS: "1" } as Env).pollIntervalSeconds).toBe(10);
    expect(loadConfig({ POLL_INTERVAL_SECONDS: "999" } as Env).pollIntervalSeconds).toBe(60);
  });
});

describe("DealPoller alarm", () => {
  it("runs a full cycle and schedules the next alarm one interval after starting", async () => {
    const db = new MemoryD1();
    const env = pollerEnv(db);
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, env);
    stubFeedAndTelegram();

    const before = Date.now();
    await poller.alarm();
    const after = Date.now();

    const repo = new Repo(db.asD1());
    expect((await repo.getDeal(5001))?.title).toContain("Samsung");
    expect(await repo.getKV("cycle_lock")).toBe("0");
    const state = (await storage.get<Record<string, unknown>>("state"))!;
    expect(state.runs).toBe(1);
    expect(state.lastError).toBeNull();
    expect(state.lastSummary).toMatchObject({
      feed: "ok",
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      notifications_sent: 1,
    });
    expect(storage.alarm).not.toBeNull();
    expect(storage.alarm!).toBeGreaterThanOrEqual(before + 20_000 - 5);
    expect(storage.alarm!).toBeLessThanOrEqual(after + 20_000 + 5);
  });

  it("only raises feed_error after three consecutive feed failures and resets on recovery", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(db));
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (fail) throw new Error("The operation was aborted due to timeout");
        return new Response(
          JSON.stringify({ timestamp: Math.floor(Date.now() / 1000), records: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const status = async () =>
      (await (await poller.fetch(new Request("https://poller/status"))).json()) as {
        recent_issues: Array<{ key: string }>;
        consecutive_feed_failures: number;
      };

    await poller.alarm();
    await poller.alarm();
    expect((await status()).consecutive_feed_failures).toBe(2);
    expect((await status()).recent_issues.some((i) => i.key === "feed_error")).toBe(false);

    await poller.alarm();
    expect((await status()).consecutive_feed_failures).toBe(3);
    expect((await status()).recent_issues.some((i) => i.key === "feed_error")).toBe(true);

    fail = false;
    await poller.alarm();
    expect((await status()).consecutive_feed_failures).toBe(0);
    expect((await status()).recent_issues.some((i) => i.key === "feed_error")).toBe(false);
  });

  it("raises classifier_errors only after two consecutive failed cycles and clears on recovery", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    let aiFail = true;
    const env = pollerEnv(db, {
      AI: {
        run: async () => {
          if (aiFail) throw new Error("AI unavailable");
          return {
            response: JSON.stringify({
              verdict: "alert",
              confidence: 0.9,
              match: 4,
              category: "electronics",
            }),
            usage: { prompt_tokens: 600, completion_tokens: 24 },
          };
        },
      },
    });
    const poller = makePoller(storage, env);
    let nextId = 5201;
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const now = Math.floor(Date.now() / 1000);
        const records = fail
          ? [
              {
                action: "Post",
                type: "Deal",
                title: `Samsung 990 Pro 2TB SSD $149 @ Amazon AU`,
                link: `/node/${nextId++}`,
                timestamp: now - 5,
              },
              {
                action: "Post",
                type: "Deal",
                title: `LG C4 55 inch OLED TV $1499 @ JB Hi-Fi`,
                link: `/node/${nextId++}`,
                timestamp: now - 5,
              },
            ]
          : [];
        return new Response(JSON.stringify({ timestamp: now, records }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const status = async () =>
      (await (await poller.fetch(new Request("https://poller/status"))).json()) as {
        recent_issues: Array<{ key: string }>;
        consecutive_classifier_failure_cycles: number;
        last_summary: { classifier_errors: number };
      };

    await poller.alarm();
    expect((await status()).last_summary.classifier_errors).toBe(2);
    expect((await status()).consecutive_classifier_failure_cycles).toBe(1);
    expect((await status()).recent_issues.some((i) => i.key === "classifier_errors")).toBe(false);

    await poller.alarm();
    expect((await status()).consecutive_classifier_failure_cycles).toBe(2);
    expect((await status()).recent_issues.some((i) => i.key === "classifier_errors")).toBe(true);

    fail = false;
    aiFail = false;
    await poller.alarm();
    expect((await status()).consecutive_classifier_failure_cycles).toBe(0);
    expect((await status()).recent_issues.some((i) => i.key === "classifier_errors")).toBe(false);
  });

  it("only records poller_cycle_crashed after two consecutive crashes", async () => {
    const broken = {
      DB: {
        prepare() {
          throw new Error("D1 unavailable");
        },
      },
      POLL_INTERVAL_SECONDS: "20",
    } as unknown as Env;
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, broken);

    await expect(poller.alarm()).resolves.toBeUndefined();
    let state = (await storage.get<Record<string, unknown>>("state"))!;
    expect(state.runs).toBe(1);
    expect(state.consecutiveErrors).toBe(1);
    expect(state.issues ?? []).toEqual([]);
    expect(storage.alarm).not.toBeNull();

    await expect(poller.alarm()).resolves.toBeUndefined();
    state = (await storage.get<Record<string, unknown>>("state"))!;
    expect(state.consecutiveErrors).toBe(2);
    expect(state.issues).toEqual([
      expect.objectContaining({
        key: "poller_cycle_crashed",
        message: expect.stringContaining("D1 unavailable"),
      }),
    ]);
    const status = await poller.fetch(new Request("https://poller/status"));
    const body = (await status.json()) as { recent_issues: Array<{ key: string }> };
    expect(body.recent_issues.map((issue) => issue.key)).toEqual(["poller_cycle_crashed"]);
  });

  it("records a notification_failed issue when an alert fails permanently", async () => {
    const db = new MemoryD1();
    const env = pollerEnv(db, { MAX_PUSH_ATTEMPTS: "1" });
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, env);
    const now = Math.floor(Date.now() / 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("api.telegram.org")) {
          return new Response(JSON.stringify({ ok: false, description: "chat not found" }), {
            status: 400,
          });
        }
        return new Response(
          JSON.stringify({
            timestamp: now,
            records: [
              {
                action: "Post",
                type: "Deal",
                title: "Samsung SSD $149 @ Amazon AU",
                link: "/node/5002",
                timestamp: now - 5,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await poller.alarm();

    const status = await poller.fetch(new Request("https://poller/status"));
    const body = (await status.json()) as {
      recent_issues: Array<{ key: string; message: string }>;
    };
    expect(body.recent_issues).toEqual([
      expect.objectContaining({
        key: "notification_failed",
        message: expect.stringContaining("failed permanently"),
      }),
    ]);
  });

  it("does not run a cycle or re-arm when a stale alarm fires after stop", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(db));
    await poller.fetch(new Request("https://poller/ensure", { method: "POST" }));
    await poller.fetch(new Request("https://poller/stop", { method: "POST" }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await poller.alarm();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(storage.alarm).toBeNull();
  });

  it("keeps the poller stopped when stop is called during an in-flight cycle", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(db));
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      markStarted();
      await gate;
      return new Response(
        JSON.stringify({ timestamp: Math.floor(Date.now() / 1000), records: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const alarmPromise = poller.alarm();
    await started;
    const stopped = await poller.fetch(new Request("https://poller/stop", { method: "POST" }));
    expect(((await stopped.json()) as { enabled: boolean }).enabled).toBe(false);
    release();
    await alarmPromise;

    const state = (await storage.get<Record<string, unknown>>("state"))!;
    expect(state.enabled).toBe(false);
    expect(storage.alarm).toBeNull();
  });

  it("preserves failure streaks and issues when a cycle is skipped due to the lock", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    await storage.put("state", {
      enabled: true,
      runs: 4,
      consecutiveFeedFailures: 2,
      issues: [{ key: "feed_error", message: "prior", at: Math.floor(Date.now() / 1000) }],
    });
    const repo = new Repo(db.asD1());
    await repo.setKV("cycle_lock", String(Math.floor(Date.now() / 1000)));
    const poller = makePoller(storage, pollerEnv(db));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await poller.alarm();

    expect(fetchMock).not.toHaveBeenCalled();
    const state = (await storage.get<Record<string, unknown>>("state"))!;
    expect(state.consecutiveFeedFailures).toBe(2);
    expect(state.issues).toEqual([
      expect.objectContaining({ key: "feed_error", message: "prior" }),
    ]);
    expect(storage.alarm).not.toBeNull();
  });

  it("counts single-deal classifier failures toward the consecutive failure alert", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    const env = pollerEnv(db, {
      AI: {
        run: async () => {
          throw new Error("AI unavailable");
        },
      },
    });
    const poller = makePoller(storage, env);
    let nextId = 5401;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const now = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({
            timestamp: now,
            records: [
              {
                action: "Post",
                type: "Deal",
                title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
                link: `/node/${nextId++}`,
                timestamp: now - 5,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const status = async () =>
      (await (await poller.fetch(new Request("https://poller/status"))).json()) as {
        recent_issues: Array<{ key: string }>;
        consecutive_classifier_failure_cycles: number;
        last_summary: { classifier_errors: number };
      };

    await poller.alarm();
    expect((await status()).last_summary.classifier_errors).toBe(1);
    expect((await status()).consecutive_classifier_failure_cycles).toBe(1);

    await poller.alarm();
    expect((await status()).consecutive_classifier_failure_cycles).toBe(2);
    expect((await status()).recent_issues.some((i) => i.key === "classifier_errors")).toBe(true);
  });
});

describe("DealPoller control endpoints", () => {
  it("ensure arms the alarm once and does not override an existing alarm", async () => {
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(new MemoryD1()));

    const first = await poller.fetch(new Request("https://poller/ensure", { method: "POST" }));
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown>;
    expect(firstBody.enabled).toBe(true);
    expect(typeof firstBody.alarm_at).toBe("number");
    expect(storage.alarmWrites).toHaveLength(1);

    const armedAt = storage.alarm;
    await poller.fetch(new Request("https://poller/ensure", { method: "POST" }));
    expect(storage.alarmWrites).toHaveLength(1);
    expect(storage.alarm).toBe(armedAt);
  });

  it("stop disables the poller and clears the alarm, start re-enables and re-arms it", async () => {
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(new MemoryD1()));
    await poller.fetch(new Request("https://poller/ensure", { method: "POST" }));

    const stopped = await poller.fetch(new Request("https://poller/stop", { method: "POST" }));
    const stoppedBody = (await stopped.json()) as Record<string, unknown>;
    expect(stoppedBody.enabled).toBe(false);
    expect(storage.alarm).toBeNull();

    const started = await poller.fetch(new Request("https://poller/start", { method: "POST" }));
    const startedBody = (await started.json()) as Record<string, unknown>;
    expect(startedBody.enabled).toBe(true);
    expect(typeof startedBody.alarm_at).toBe("number");
    expect(storage.alarm).not.toBeNull();
  });

  it("reports status with the configured interval and last run summary", async () => {
    const db = new MemoryD1();
    const storage = new FakeDurableStorage();
    const poller = makePoller(storage, pollerEnv(db));
    stubFeedAndTelegram();
    await poller.alarm();

    const res = await poller.fetch(new Request("https://poller/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      enabled: true,
      interval_seconds: 20,
      runs: 1,
      consecutive_errors: 0,
    });
    expect(body.alarm_at).toBe(storage.alarm);
    expect(body.last_summary).toMatchObject({ feed: "ok", classified: 1, notifications_sent: 1 });
  });
});
