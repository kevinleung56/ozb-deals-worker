import { afterEach, describe, expect, it, vi } from "vitest";
import { autoSyncTelegramCommands, checkTelegramWebhook, sendHealthAlerts } from "../src/health";
import { Repo } from "../src/repo";
import type { Env } from "../src/types";
import { makeConfig, MemoryD1 } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

function telegramOk() {
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("health alerts", () => {
  it("does not consume the cooldown when Telegram delivery fails", async () => {
    const db = new MemoryD1();
    const env = { DB: db.asD1() } as unknown as Env;
    const repo = new Repo(db.asD1());
    const config = makeConfig({ healthAlertCooldownSeconds: 3600 });
    const now = 1_800_000_000;
    const problem = [{ key: "feed_error", message: "OzBargain feed failed" }];

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(telegramOk());
    vi.stubGlobal("fetch", fetchMock);

    expect(await sendHealthAlerts(env, config, now, problem)).toEqual([]);
    expect(await repo.getKV("health_alert:feed_error")).toBeNull();

    expect(await sendHealthAlerts(env, config, now + 60, problem)).toEqual(["feed_error"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await repo.getIntKV("health_alert:feed_error")).toBe(now + 60);
  });
});

describe("Telegram command menu auto-sync", () => {
  it("syncs commands even when PUBLIC_BASE_URL is empty", async () => {
    const db = new MemoryD1();
    const env = { DB: db.asD1() } as unknown as Env;
    const fetchMock = vi.fn(async () => telegramOk());
    vi.stubGlobal("fetch", fetchMock);

    const synced = await autoSyncTelegramCommands(
      env,
      makeConfig({ publicBaseUrl: "" }),
      1_800_000_000,
    );

    expect(synced).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/setMyCommands");
  });
});

describe("Telegram webhook health check", () => {
  it("returns a health problem instead of throwing when the initial KV read fails", async () => {
    const db = new MemoryD1();
    db.close();
    const env = { DB: db.asD1() } as unknown as Env;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const problems = await checkTelegramWebhook(
      env,
      makeConfig({
        publicBaseUrl: "https://ozb-deals.example",
        webhookCheckIntervalSeconds: 300,
      }),
      1_800_000_000,
    );

    expect(problems).toEqual([
      expect.objectContaining({
        key: "webhook_check_failed",
        message: expect.stringContaining("Telegram webhook health check failed"),
      }),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
