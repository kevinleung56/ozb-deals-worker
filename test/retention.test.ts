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
    expect(res).toEqual({ calls: 1, notifications: 1, meta: 2, prices: 0, maybe: 0 });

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
});
