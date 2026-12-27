import { describe, expect, it } from "vitest";
import { runCycle } from "../src/pipeline";
import { Repo } from "../src/repo";
import type { Env } from "../src/types";
import { makeConfig, MemoryD1 } from "./helpers";

describe("cycle KV batching", () => {
  it("acquires the lock and prefetches hot KV keys in one subrequest", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await repo.setKV("learning_started_at", "1700000000");
    await repo.setKV("live_last_ts", "1799999999");
    db.subrequests = 0;

    const start = await repo.beginCycle(now, 55, [
      "learning_started_at",
      "live_last_ts",
      "rss_sync_state",
      "meta_failure_count",
    ]);
    expect(start.locked).toBe(true);
    expect(start.state).toEqual({
      unclassified: false,
      maybeDue: false,
      notificationsDue: false,
      feedbackTotal: 0,
      feedbackLikes: 0,
    });
    expect(db.subrequests).toBe(1);

    // Prefetched reads (including absent keys) do not hit D1 again.
    expect(await repo.getKV("learning_started_at")).toBe("1700000000");
    expect(await repo.getIntKV("live_last_ts")).toBe(1799999999);
    expect(await repo.getKV("rss_sync_state")).toBeNull();
    expect(await repo.getIntKV("meta_failure_count")).toBeNull();
    expect(db.subrequests).toBe(1);

    // Writes keep the prefetched map in sync.
    await repo.setKV("live_last_ts", String(now));
    expect(await repo.getKV("live_last_ts")).toBe(String(now));
    expect(db.subrequests).toBe(2);
  });

  it("reports unclassified, due maybe rechecks and due notifications in the start batch", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await db
      .prepare(
        `INSERT INTO deals (node_id, title, permalink, first_seen_at, classified)
         VALUES (7101, 'Pending deal', '/node/7101', ?, 0)`,
      )
      .bind(now - 60)
      .run();
    await db
      .prepare(
        "INSERT INTO maybe_rechecks (node_id, created_at, recheck_at, status) VALUES (?, ?, ?, 'pending')",
      )
      .bind(7102, now - 3600, now)
      .run();
    await db
      .prepare(
        `INSERT INTO notifications (node_id, status, created_at, next_attempt_ts)
         VALUES (7103, 'pending', ?, ?)`,
      )
      .bind(now - 60, now)
      .run();
    db.subrequests = 0;
    const start = await repo.beginCycle(now, 55, []);
    expect(start).toEqual({
      locked: true,
      token: expect.any(String),
      state: {
        unclassified: true,
        maybeDue: true,
        notificationsDue: true,
        feedbackTotal: 0,
        feedbackLikes: 0,
      },
    });
    expect(db.subrequests).toBe(1);
  });

  it("owns the cycle lock, supports renewal, and never clears a newer lock", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;

    const first = await repo.beginCycle(now, 55, []);
    expect(first.locked).toBe(true);
    expect(typeof first.token).toBe("string");

    expect(await repo.renewCycleLock(first.token, now + 50)).toBe(true);
    const concurrent = await repo.beginCycle(now + 100, 55, []);
    expect(concurrent.locked).toBe(false);

    await repo.releaseCycleLock(first.token);
    expect(await repo.getKV("cycle_lock")).toBe("0");

    const older = await repo.beginCycle(now + 200, 55, []);
    expect(older.locked).toBe(true);
    const newer = await repo.beginCycle(now + 300, 55, []);
    expect(newer.locked).toBe(true);
    await repo.releaseCycleLock(older.token);
    expect(await repo.getKV("cycle_lock")).not.toBe("0");
    expect(await repo.renewCycleLock(newer.token, now + 360)).toBe(true);
  });

  it("skips idle classification, maybe, discovery and notification queries", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await repo.setKV("live_last_ts", String(now));
    await repo.setKV("discovery_swept_at", String(now - 60));
    const env = { DB: db.asD1() } as unknown as Env;
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ timestamp: now, records: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    db.subrequests = 0;
    const summary = await runCycle(env, now, { config, fetchImpl });
    expect(summary).toMatchObject({
      feed: "ok",
      new_deals: 0,
      classified: 0,
      alerts_queued: 0,
      notifications_sent: 0,
      discovery_queued: 0,
    });
    // Only the start batch and lock release touch D1 on an idle cycle.
    expect(db.subrequests).toBe(2);
  });

  it("skips the live_last_ts write when the feed timestamp is unchanged", async () => {
    const now = 1_800_000_000;
    const runOnce = async (storedLast: number, feedTimestamp: number) => {
      const db = new MemoryD1();
      const repo = new Repo(db.asD1());
      await repo.setKV("live_last_ts", String(storedLast));
      const env = { DB: db.asD1() } as unknown as Env;
      const config = makeConfig({
        learningPhaseDays: 0,
        rssUrl: "",
        quietHoursStart: null,
        quietHoursEnd: null,
      });
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ timestamp: feedTimestamp, records: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      db.subrequests = 0;
      const summary = await runCycle(env, now, { config, fetchImpl });
      return { summary, subrequests: db.subrequests };
    };

    const unchanged = await runOnce(now, now);
    const changed = await runOnce(now - 5, now);
    expect(unchanged.summary.feed).toBe("ok");
    expect(changed.summary.feed).toBe("ok");
    expect(changed.subrequests).toBe(unchanged.subrequests + 1);
  });

  it("skips unchanged metadata writes and refreshes fetched_at on a heartbeat", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    const meta = {
      nodeId: 7001,
      votesUp: 1,
      votesDown: 0,
      commentCount: 2,
      clickCount: 3,
      expiresAt: null,
      expiredFlag: false,
      titleNote: "",
    };
    expect(await repo.upsertDealMetadata([meta], now)).toEqual({ updated: 1, expired: 0 });
    db.subrequests = 0;
    expect(
      await repo.upsertDealMetadata([meta], now + 30, { fetchedAtHeartbeatSeconds: 300 }),
    ).toEqual({ updated: 0, expired: 0 });
    expect(db.subrequests).toBe(1);
    expect(
      await db
        .prepare("SELECT votes_up, fetched_at FROM deal_meta WHERE node_id = 7001")
        .first<{ votes_up: number; fetched_at: number }>(),
    ).toEqual({ votes_up: 1, fetched_at: now });

    expect(
      await repo.upsertDealMetadata([{ ...meta, votesUp: 2 }], now + 40, {
        fetchedAtHeartbeatSeconds: 300,
      }),
    ).toEqual({ updated: 1, expired: 0 });
    expect(
      await db
        .prepare("SELECT votes_up, fetched_at FROM deal_meta WHERE node_id = 7001")
        .first<{ votes_up: number; fetched_at: number }>(),
    ).toEqual({ votes_up: 2, fetched_at: now + 40 });

    expect(
      await repo.upsertDealMetadata([{ ...meta, votesUp: 2 }], now + 400, {
        fetchedAtHeartbeatSeconds: 300,
      }),
    ).toEqual({ updated: 1, expired: 0 });
    expect(
      await db
        .prepare("SELECT fetched_at FROM deal_meta WHERE node_id = 7001")
        .first<{ fetched_at: number }>(),
    ).toEqual({ fetched_at: now + 400 });
  });
});

describe("signal write batching", () => {
  it("batches feedback, mute, preference and clear writes with the cache watermark", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    db.subrequests = 0;
    await repo.upsertFeedback(1, "like", 100);
    expect(db.subrequests).toBe(1);

    db.subrequests = 0;
    await repo.addMute("Store", 100);
    expect(db.subrequests).toBe(1);

    db.subrequests = 0;
    expect(await repo.addPreference("want", "SSDs", 100)).toBe("added");
    expect(db.subrequests).toBe(2);

    db.subrequests = 0;
    await repo.clearShopperSignals(200);
    expect(db.subrequests).toBe(1);
  });
});

describe("stats batching", () => {
  it("loads stats counters in one D1 batch", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      {
        nodeId: 7201,
        title: "Samsung SSD $149 @ Amazon AU",
        permalink: "https://www.ozbargain.com.au/node/7201",
        dealType: "Deal",
        action: "Post",
        postedTs: now - 60,
        author: "",
      },
      now - 60,
    );
    await repo.setKV("live_last_ts", String(now - 30));
    await repo.setKV("learning_started_at", String(now - 1000));
    db.subrequests = 0;
    const stats = await repo.stats(now);
    expect(db.subrequests).toBe(1);
    expect(stats).toMatchObject({
      deals_total: 1,
      unclassified: 1,
      sent_last_24h: 0,
      live_last_ts: now - 30,
      learning_started_at: now - 1000,
    });
  });
  it("batches notification status updates into one D1 subrequest per status", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    for (let i = 1; i <= 12; i += 1) {
      await db
        .prepare(
          `INSERT INTO notifications (node_id, status, attempts, created_at, next_attempt_ts)
           VALUES (?, 'pending', 0, ?, ?)`,
        )
        .bind(i, now, now)
        .run();
    }
    db.subrequests = 0;
    await repo.markNotificationsSummarized([1, 2, 3, 4], now);
    expect(db.subrequests).toBe(1);
    await repo.markNotificationsSuppressed([
      { nodeId: 5, reason: "store muted before delivery" },
      { nodeId: 6, reason: "deal expired before delivery" },
    ]);
    await repo.markNotificationsFailed([{ nodeId: 7, attempts: 3, error: "bad" }]);
    expect(db.subrequests).toBe(3);
    const rows = await db
      .prepare(
        "SELECT node_id, status, error FROM notifications WHERE node_id <= 7 ORDER BY node_id",
      )
      .all<{ node_id: number; status: string; error: string | null }>();
    expect(rows.results).toEqual([
      { node_id: 1, status: "summarized", error: null },
      { node_id: 2, status: "summarized", error: null },
      { node_id: 3, status: "summarized", error: null },
      { node_id: 4, status: "summarized", error: null },
      { node_id: 5, status: "suppressed", error: "store muted before delivery" },
      { node_id: 6, status: "suppressed", error: "deal expired before delivery" },
      { node_id: 7, status: "failed", error: "bad" },
    ]);
  });
});
