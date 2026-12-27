import { describe, expect, it } from "vitest";
import { refreshDealMetadata } from "../src/meta-sync";
import { Repo } from "../src/repo";
import type { CycleSummary } from "../src/types";
import { makeConfig, MemoryD1 } from "./helpers";

function emptySummary(): CycleSummary {
  return {
    feed: "ok",
    new_deals: 0,
    classified: 0,
    alerts_queued: 0,
    stale: 0,
    skipped_muted: 0,
    classifier_errors: 0,
    notifications_sent: 0,
    notifications_retrying: 0,
    notifications_failed: 0,
    notifications_suppressed: 0,
    duplicates_suppressed: 0,
    classify_budget_skipped: 0,
    price_gated_suppressed: 0,
    maybe_promoted: 0,
    discovery_queued: 0,
  };
}

async function seedPendingDeal(repo: Repo, now: number): Promise<void> {
  await repo.upsertLiveDeal(
    {
      nodeId: 7001,
      title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
      permalink: "https://www.ozbargain.com.au/node/7001",
      dealType: "Deal",
      action: "Post",
      postedTs: now - 30,
      author: "",
    },
    now - 30,
  );
}

describe("refreshDealMetadata", () => {
  const rssUrl = "https://www.ozbargain.com.au/deals/feed";
  const log = () => undefined;

  it("resets the failure streak on a 304 not-modified response", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await seedPendingDeal(repo, now);
    await repo.setKV("meta_failure_count", "3");
    const fetchImpl = (async () =>
      new Response(null, { status: 304, headers: { etag: "e1" } })) as typeof fetch;

    const changed = await refreshDealMetadata(
      repo,
      makeConfig({ rssUrl, metaRefreshMinSeconds: 60 }),
      fetchImpl,
      now,
      emptySummary(),
      log,
    );

    expect(changed).toBe(false);
    expect(await repo.getIntKV("meta_failure_count")).toBe(0);
    expect(await repo.getKV("rss_sync_state")).toContain(`"checkedAt":${now}`);
  });

  it("records the failure count, timestamp and last error on fetch failure", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await seedPendingDeal(repo, now);
    await repo.setKV("meta_failure_count", "4");
    const fetchImpl = (async () => new Response("down", { status: 503 })) as typeof fetch;

    const changed = await refreshDealMetadata(
      repo,
      makeConfig({ rssUrl, metaRefreshMinSeconds: 60 }),
      fetchImpl,
      now,
      emptySummary(),
      log,
    );

    expect(changed).toBe(false);
    expect(await repo.getIntKV("meta_failure_count")).toBe(5);
    expect(await repo.getIntKV("meta_last_failure_at")).toBe(now);
    expect(await repo.getKV("meta_last_error")).toContain("RSS returned HTTP 503");
  });

  it("throttles retries after a failure while preserving cached validators", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = 1_800_000_000;
    await seedPendingDeal(repo, now);
    await repo.setKV(
      "rss_sync_state",
      JSON.stringify({ etag: "old-etag", lastModified: "old-date", checkedAt: 0 }),
    );
    let calls = 0;
    const failingFetch = (async () => {
      calls += 1;
      return new Response("down", { status: 503 });
    }) as typeof fetch;
    const config = makeConfig({ rssUrl, metaRefreshMinSeconds: 60 });

    await refreshDealMetadata(repo, config, failingFetch, now, emptySummary(), log);
    expect(calls).toBe(1);
    const state1 = JSON.parse((await repo.getKV("rss_sync_state"))!) as {
      etag: string;
      lastModified: string;
      checkedAt: number;
    };
    expect(state1).toEqual({ etag: "old-etag", lastModified: "old-date", checkedAt: now });

    const throttled = await refreshDealMetadata(
      repo,
      config,
      failingFetch,
      now + 20,
      emptySummary(),
      log,
    );
    expect(throttled).toBe(false);
    expect(calls).toBe(1);
    expect(await repo.getIntKV("meta_failure_count")).toBe(1);

    await refreshDealMetadata(repo, config, failingFetch, now + 61, emptySummary(), log);
    expect(calls).toBe(2);
    expect(await repo.getIntKV("meta_failure_count")).toBe(2);
  });
});
