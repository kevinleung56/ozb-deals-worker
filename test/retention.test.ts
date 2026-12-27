import { describe, expect, it } from "vitest";
import { Repo } from "../src/repo";
import { MemoryD1 } from "./helpers";

const RESULT = {
  verdict: "ignore" as const,
  confidence: 1,
  matchScore: 0,
  category: "other",
  model: "test",
  latencyMs: 1,
  inputTokens: 1,
  outputTokens: 1,
  raw: {},
};

async function seedDeal(repo: Repo, nodeId: number, now: number) {
  await repo.upsertLiveDeal(
    {
      nodeId,
      title: `Deal ${nodeId} $10 @ Store`,
      permalink: `https://www.ozbargain.com.au/node/${nodeId}`,
      dealType: "Deal",
      action: "Post",
      postedTs: now,
      author: "",
    },
    now,
  );
}

describe("runRetention", () => {
  it("prunes old operational rows, keeps pending/unclassified/user data and respects batch limit", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 2_000_000_000;
    const old = now - 120 * 86_400;

    // Node 1: classified long ago -> old call/meta/terminal notification removable.
    await seedDeal(repo, 1, old);
    await repo.saveClassification(1, RESULT, old);
    await repo.recordClassifierCall(1, old, true, 1, 1, 1, null);
    await repo.enqueueNotification(1, old);
    await repo.markNotificationSent(1, old, 10);
    // Node 2: still unclassified -> old failed call must be retained.
    await seedDeal(repo, 2, old);
    await repo.recordClassifierCall(2, old, false, null, null, null, "err");
    // Node 3: pending notification -> old meta must be retained.
    await seedDeal(repo, 3, old);
    await repo.enqueueNotification(3, old);
    await repo.upsertDealMetadata(
      [1, 2, 3].map((nodeId) => ({
        nodeId,
        votesUp: 1,
        votesDown: 0,
        commentCount: 0,
        clickCount: 0,
        expiresAt: null,
        expiredFlag: false,
        titleNote: "",
      })),
      old,
    );
    // User learning data must survive retention.
    await repo.addPreference("want", "Monitors", old);
    await repo.upsertFeedback(2, "like", old);

    const res = await repo.runRetention(now, {
      callsDays: 30,
      notificationsDays: 90,
      metaDays: 30,
      batchLimit: 500,
    });
    expect(res).toEqual({
      calls: 1,
      notifications: 1,
      meta: 2,
      prices: 0,
      maybe: 0,
      deals: 0,
      classifications: 0,
    });

    const calls = await db
      .prepare("SELECT node_id FROM classifier_calls ORDER BY node_id")
      .all<{ node_id: number }>();
    expect(calls.results.map((r) => r.node_id)).toEqual([2]);
    const notes = await db
      .prepare("SELECT node_id, status FROM notifications ORDER BY node_id")
      .all<{ node_id: number }>();
    expect(notes.results).toEqual([{ node_id: 3, status: "pending" }]);
    const meta = await db
      .prepare("SELECT node_id FROM deal_meta ORDER BY node_id")
      .all<{ node_id: number }>();
    expect(meta.results.map((r) => r.node_id)).toEqual([3]);
    expect((await repo.listPreferences()).want).toEqual(["Monitors"]);
    expect((await repo.getFeedback(2))?.signal).toBe("like");
  });

  it("prunes old deals and orphaned classifications, keeping pending and recent work", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 2_000_000_000;
    const old = now - 120 * 86_400;

    // Node 10: old classified deal with no pending work -> deal + classification deleted.
    await seedDeal(repo, 10, old);
    await repo.saveClassification(10, RESULT, old);
    // Node 11: old deal with a pending notification -> kept.
    await seedDeal(repo, 11, old);
    await repo.saveClassification(11, RESULT, old);
    await repo.enqueueNotification(11, old);
    // Node 12: old deal with a pending maybe recheck -> kept.
    await seedDeal(repo, 12, old);
    await repo.saveClassification(12, RESULT, old);
    await db
      .prepare(
        "INSERT INTO maybe_rechecks (node_id, created_at, recheck_at, status) VALUES (12, ?, ?, 'pending')",
      )
      .bind(old, now + 600)
      .run();
    // Node 13: recent deal -> kept.
    await seedDeal(repo, 13, now - 10 * 86_400);
    await repo.saveClassification(13, RESULT, now - 10 * 86_400);
    // Node 14: old unclassified deal with a failed call and no pending work -> deal + call deleted.
    await repo.upsertLiveDeal(
      {
        nodeId: 14,
        title: "Old failed deal $5 @ Store",
        permalink: "https://www.ozbargain.com.au/node/14",
        dealType: "Deal",
        action: "Post",
        postedTs: old,
        author: "",
      },
      old,
    );
    await repo.recordClassifierCall(14, old, false, null, null, null, "err");
    await repo.upsertFeedback(10, "like", old);
    await repo.addPreference("want", "SSDs", old);

    const res = await repo.runRetention(now, {
      callsDays: 30,
      notificationsDays: 90,
      metaDays: 30,
      dealsDays: 90,
    });
    expect(res).toEqual({
      calls: 1,
      notifications: 0,
      meta: 0,
      prices: 0,
      maybe: 0,
      deals: 1,
      classifications: 0,
    });
    const deals = await db.prepare("SELECT node_id FROM deals ORDER BY node_id").all();
    expect(deals.results.map((r) => (r as { node_id: number }).node_id)).toEqual([10, 11, 12, 13]);
    const classifications = await db
      .prepare("SELECT node_id FROM classifications ORDER BY node_id")
      .all();
    expect(classifications.results.map((r) => (r as { node_id: number }).node_id)).toEqual([
      10, 11, 12, 13,
    ]);
    const calls = await db.prepare("SELECT node_id FROM classifier_calls").all();
    expect(calls.results).toEqual([]);
    expect((await repo.getFeedback(10))?.signal).toBe("like");
    expect((await repo.loadClassifierInputs(now)).learned.likedExamples).toContain(
      "Deal 10 $10 @ Store",
    );
    expect((await repo.getLatestFeedbackWithDeal())?.merchant).toBe("Store");
    expect((await repo.listPreferences()).want).toEqual(["SSDs"]);
  });

  it("removes classifications orphaned because their deal aged out at the cutoff", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 2_000_000_000;
    const cutoff = now - 90 * 86_400;
    await repo.upsertLiveDeal(
      {
        nodeId: 15,
        title: "Boundary deal $10 @ Store",
        permalink: "https://www.ozbargain.com.au/node/15",
        dealType: "Deal",
        action: "Post",
        postedTs: cutoff - 1,
        author: "",
      },
      cutoff - 1,
    );
    await repo.saveClassification(15, RESULT, cutoff + 1);
    const res = await repo.runRetention(now, {
      callsDays: 30,
      notificationsDays: 90,
      metaDays: 30,
      dealsDays: 90,
    });
    expect(res.deals).toBe(1);
    expect(res.classifications).toBe(1);
    const left = await db
      .prepare("SELECT COUNT(*) AS n FROM classifications WHERE node_id = 15")
      .first<{ n: number }>();
    expect(left).toEqual({ n: 0 });
  });
});
