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

  it("prefetches arbitrary KV keys in one query and merges them into the cache", async () => {
    const db = new MemoryD1();
    const seed = new Repo(db.asD1());
    await seed.setKV("a", "1");
    await seed.setKV("b", "2");
    const repo = new Repo(db.asD1());
    db.subrequests = 0;

    await repo.prefetchKV(["a", "missing"]);
    expect(db.subrequests).toBe(1);
    expect(await repo.getKV("a")).toBe("1");
    expect(await repo.getKV("missing")).toBeNull();
    expect(db.subrequests).toBe(1);

    // Merges into the existing cache and only fetches keys not present yet.
    await repo.prefetchKV(["a", "b", "missing"]);
    expect(db.subrequests).toBe(2);
    expect(await repo.getKV("b")).toBe("2");
    expect(db.subrequests).toBe(2);

    // Fully cached keys avoid D1 entirely; writes keep the cache in sync.
    await repo.prefetchKV(["a", "b", "missing"]);
    expect(db.subrequests).toBe(2);
    await repo.setKV("missing", "now-present");
    expect(await repo.getKV("missing")).toBe("now-present");
    expect(db.subrequests).toBe(3);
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
      state: { unclassified: true, maybeDue: true, notificationsDue: true },
    });
    expect(db.subrequests).toBe(1);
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
