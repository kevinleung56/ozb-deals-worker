import { describe, expect, it } from "vitest";
import type { AiRunner } from "../src/classifier";
import { runCycle, type PipelineDeps } from "../src/pipeline";
import { productKey } from "../src/pricing";
import { Repo } from "../src/repo";
import type { TelegramClient } from "../src/telegram";
import type { Env, LiveRecord } from "../src/types";
import { EMPTY_PROFILE, FakeTelegram, makeConfig, MemoryD1 } from "./helpers";

function rawDeal(nodeId: number, title: string, ts: number, extra: Record<string, unknown> = {}) {
  return { action: "Post", type: "Deal", link: `/node/${nodeId}`, title, timestamp: ts, ...extra };
}

function liveRecord(nodeId: number, title: string, ts: number): LiveRecord {
  return {
    nodeId,
    title,
    permalink: `https://www.ozbargain.com.au/node/${nodeId}`,
    dealType: "Deal",
    action: "Post",
    postedTs: ts,
    author: "",
  };
}

function feedFetch(payload: unknown, status = 200) {
  const urls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, urls };
}

const alwaysAlertAi: AiRunner = async () => ({
  response: JSON.stringify({
    verdict: "alert",
    confidence: 0.9,
    match: 4,
    category: "electronics",
  }),
  usage: { prompt_tokens: 600, completion_tokens: 22 },
});

function keywordAi() {
  const prompts: string[] = [];
  const ai: AiRunner = async (_model, inputs) => {
    const messages = inputs.messages as Array<{ content: string }>;
    const user = messages[messages.length - 1].content;
    prompts.push(user);
    const title = (user.split("Title: ")[1] ?? "").split("\n")[0];
    if (/credit card/i.test(title)) {
      return {
        response: JSON.stringify({
          verdict: "ignore",
          confidence: 0.99,
          match: 0,
          category: "finance",
        }),
      };
    }
    if (/coffee/i.test(title)) {
      return {
        response: JSON.stringify({ verdict: "alert", confidence: 0.5, match: 3, category: "home" }),
      };
    }
    if (/ssd|monitor/i.test(title)) {
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.93,
          match: 4,
          category: "electronics",
        }),
        usage: { prompt_tokens: 600, completion_tokens: 22 },
      };
    }
    return {
      response: JSON.stringify({ verdict: "maybe", confidence: 0.8, match: 2, category: "other" }),
    };
  };
  return { ai, prompts };
}

function okResult(verdict: string, confidence: number, matchScore: number, category: string) {
  return {
    verdict,
    confidence,
    matchScore,
    category,
    model: "seed",
    latencyMs: 10,
    inputTokens: 10,
    outputTokens: 5,
    raw: {},
  };
}

async function seedDeal(
  repo: Repo,
  nodeId: number,
  title: string,
  now: number,
  category = "electronics",
) {
  await repo.upsertLiveDeal(liveRecord(nodeId, title, now - 100), now - 100);
  await repo.saveClassification(nodeId, okResult("alert", 0.9, 4, category) as never, now - 100);
}

function setup() {
  const db = new MemoryD1();
  const repo = new Repo(db.asD1());
  const env = { DB: db.asD1() } as unknown as Env;
  return { db, repo, env };
}

function depsWith(
  fetchImpl: typeof fetch,
  ai: AiRunner,
  telegram = new FakeTelegram(),
  config = makeConfig(),
): PipelineDeps & { telegram: FakeTelegram } {
  return {
    config,
    fetchImpl,
    ai,
    telegram: telegram as unknown as TelegramClient,
  } as PipelineDeps & {
    telegram: FakeTelegram;
  };
}

describe("runCycle", () => {
  it("polls, classifies, queues and sends only alert deals; second cycle is idempotent", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const payload = {
      timestamp: now - 60,
      records: [
        rawDeal(101, "Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU", now - 60),
        rawDeal(102, "Kogan Money Credit Card: $400 Credit ($3,000 Spend) @ Kogan Money", now - 55),
        rawDeal(103, "Samsung 990 Pro SSD $149 @ Amazon AU", now - 50, { action: "Edit" }),
        rawDeal(104, "Comment spam", now - 50, { type: "Comment" }),
      ],
    };
    const { impl, urls } = feedFetch(payload);
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const deps = depsWith(impl, ai, telegram);

    const summary = await runCycle(env, now, deps);
    expect(summary).toEqual({
      feed: "ok",
      new_deals: 2,
      classified: 2,
      alerts_queued: 1,
      stale: 0,
      skipped_muted: 0,
      classifier_errors: 0,
      notifications_sent: 1,
      notifications_retrying: 0,
      notifications_failed: 0,
      notifications_suppressed: 0,
      duplicates_suppressed: 0,
      classify_budget_skipped: 0,
      price_gated_suppressed: 0,
      maybe_promoted: 0,
      discovery_queued: 0,
    });
    expect(prompts).toHaveLength(2);
    expect(telegram.sentAlerts).toHaveLength(1);
    expect(telegram.sentAlerts[0].chatId).toBe("12345");
    expect(telegram.sentAlerts[0].ctx).toMatchObject({
      nodeId: 101,
      title: "Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU",
      merchant: "Amazon AU",
      verdict: "alert",
      confidence: 0.93,
      matchScore: 4,
      category: "electronics",
    });

    expect(await repo.getDeal(103)).toBeNull();
    expect(await repo.getDeal(104)).toBeNull();
    const cls = await db
      .prepare("SELECT * FROM classifications WHERE node_id = ?")
      .bind(101)
      .first<Record<string, unknown>>();
    expect(cls).toMatchObject({
      verdict: "alert",
      verdict_confidence: 0.93,
      category: "electronics",
      match_score: 4,
      model: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      input_tokens: 600,
    });
    const note = await db
      .prepare("SELECT * FROM notifications WHERE node_id = ?")
      .bind(101)
      .first<Record<string, unknown>>();
    expect(note).toMatchObject({ status: "sent", attempts: 1, sent_at: now, message_id: 500 });
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM notifications").first<{ n: number }>(),
    ).toEqual({ n: 1 });

    expect(urls[0]).toContain(`last=${now - 180}`);
    expect(await repo.getIntKV("live_last_ts")).toBe(now - 50);
    expect(await repo.getKV("cycle_lock")).toBe("0");

    const second = await runCycle(env, now + 1, deps);
    expect(second).toMatchObject({
      feed: "ok",
      new_deals: 0,
      classified: 0,
      alerts_queued: 0,
      notifications_sent: 0,
    });
    // Two-second overlap protects against same-second strict `timestamp > last`.
    expect(urls[1]).toContain(`last=${now - 52}`);
    expect(telegram.sentAlerts).toHaveLength(1);
    expect(prompts).toHaveLength(2);
  });

  it("filters stale deals, muted stores, below-threshold alerts and non-alert verdicts", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await repo.addMute("Harvey Norman", now - 1000);
    const payload = {
      timestamp: now - 10,
      records: [
        rawDeal(201, "Coffee machine $99 @ Amazon AU", now - 60),
        rawDeal(202, "Generic mystery box $10 @ Somewhere", now - 50),
        rawDeal(203, "Old monitor deal $50 @ Amazon AU", now - 8000),
        rawDeal(204, "Dyson vacuum $499 @ Harvey Norman", now - 40),
      ],
    };
    const { impl } = feedFetch(payload);
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();

    const summary = await runCycle(env, now, depsWith(impl, ai, telegram));
    expect(summary).toMatchObject({
      new_deals: 4,
      classified: 2,
      alerts_queued: 0,
      stale: 1,
      skipped_muted: 1,
      classifier_errors: 0,
      notifications_sent: 0,
    });
    expect(prompts).toHaveLength(2);
    expect(telegram.sentAlerts).toHaveLength(0);

    const rows = await db
      .prepare(
        "SELECT node_id, verdict, verdict_confidence, model FROM classifications ORDER BY node_id",
      )
      .all<Record<string, unknown>>();
    expect(rows.results).toEqual([
      {
        node_id: 201,
        verdict: "alert",
        verdict_confidence: 0.5,
        model: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      },
      {
        node_id: 202,
        verdict: "maybe",
        verdict_confidence: 0.8,
        model: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      },
      { node_id: 203, verdict: "stale", verdict_confidence: 0, model: "age_filter" },
      { node_id: 204, verdict: "ignore", verdict_confidence: 0, model: "mute_filter" },
    ]);
  });

  it("enforces the rolling daily push cap", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const payload = {
      timestamp: now - 10,
      records: [
        rawDeal(301, "Samsung 990 Pro SSD 2TB $149 @ Amazon AU", now - 60),
        rawDeal(302, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 50),
      ],
    };
    const { impl } = feedFetch(payload);
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const deps = depsWith(impl, ai, telegram, makeConfig({ maxPushesPerDay: 1 }));

    const summary = await runCycle(env, now, deps);
    expect(summary).toMatchObject({
      alerts_queued: 2,
      notifications_sent: 1,
      notifications_suppressed: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([301]);
    const rows = await db
      .prepare("SELECT node_id, status, error FROM notifications ORDER BY node_id")
      .all<Record<string, unknown>>();
    expect(rows.results).toEqual([
      { node_id: 301, status: "sent", error: null },
      { node_id: 302, status: "suppressed", error: "daily push cap reached" },
    ]);
  });

  it("runs a 14-day high-recall learning phase, then switches to the picky prompt", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const tiles = [
      "Samsung 990 Pro SSD 2TB $149 @ Amazon AU",
      "Samsung 990 Pro SSD 1TB $129 @ Amazon AU",
      "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
      "LG UltraGear 27-inch Monitor $299 @ Mwave",
    ];
    const records = tiles.map((title, i) => rawDeal(9101 + i, title, now - 60 + i));
    const { impl } = feedFetch({ timestamp: now - 10, records });
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ profile: EMPTY_PROFILE, learningPhaseDays: 14 });

    const s1 = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(s1).toMatchObject({
      new_deals: 4,
      classified: 4,
      alerts_queued: 4,
      notifications_sent: 4,
      notifications_suppressed: 0,
    });
    expect(await repo.getIntKV("learning_started_at")).toBe(now);
    expect(prompts[0]).toContain("Onboarding phase");
    expect(prompts[0]).toContain("(no profile provided)");
    expect(prompts[0]).not.toContain("Wants:");
    expect(telegram.sentAlerts).toHaveLength(4);
    expect(telegram.sentAlerts.every((s) => s.learningMode)).toBe(true);

    // Maybe verdicts are pushed during the learning phase too.
    const feedMaybe = feedFetch({
      timestamp: now + 50,
      records: [rawDeal(9105, "Garden hose 30m $20 @ Bunnings", now + 40)],
    });
    const sMaybe = await runCycle(env, now + 60, depsWith(feedMaybe.impl, ai, telegram, config));
    expect(sMaybe).toMatchObject({ classified: 1, alerts_queued: 1, notifications_sent: 1 });

    // One 👍 tap does not end the learning phase; later deals still use onboarding.
    await repo.upsertFeedback(9101, "like", now + 70);
    const feed2 = feedFetch({
      timestamp: now + 80,
      records: [rawDeal(9106, "Samsung 990 Pro SSD 4TB $299 @ Amazon AU", now + 75)],
    });
    const s2 = await runCycle(env, now + 80, depsWith(feed2.impl, ai, telegram, config));
    expect(s2).toMatchObject({ classified: 1, alerts_queued: 1, notifications_sent: 1 });
    const latestPrompt = prompts[prompts.length - 1];
    expect(latestPrompt).toContain("Onboarding phase");
    expect(latestPrompt).toContain("Liked deals");
    expect(latestPrompt).toContain("Samsung 990 Pro SSD 2TB");
    expect(telegram.sentAlerts[telegram.sentAlerts.length - 1].learningMode).toBe(true);

    // Once 14 days have elapsed the personalized prompt and confidence gate return.
    await repo.setKV("learning_started_at", String(now - 14 * 86_400));
    const feed3 = feedFetch({
      timestamp: now + 140,
      records: [
        rawDeal(9107, "Samsung 990 Pro SSD 2TB $139 @ Amazon AU", now + 130),
        rawDeal(9108, "Garden hose 50m $25 @ Bunnings", now + 131),
      ],
    });
    const s3 = await runCycle(env, now + 140, depsWith(feed3.impl, ai, telegram, config));
    expect(s3).toMatchObject({ classified: 2, alerts_queued: 1, notifications_sent: 1 });
    expect(prompts[prompts.length - 2]).not.toContain("Onboarding phase");
    expect(telegram.sentAlerts[telegram.sentAlerts.length - 1].learningMode).toBe(false);
  });

  it("keeps the learning phase active after an added /want preference", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.addPreference("want", "Espresso machines", now - 100);
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(9201, "Samsung 990 Pro SSD 2TB $149 @ Amazon AU", now - 30)],
    });
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ profile: EMPTY_PROFILE, learningPhaseDays: 14 });

    await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(prompts[0]).toContain("Onboarding phase");
    expect(prompts[0]).toContain("Wants: Espresso machines");
    expect(telegram.sentAlerts[0]?.learningMode).toBe(true);
  });

  it("records product prices and gates repeat alerts unless first sighting or ≥5% lower", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const config = makeConfig({ duplicateWindowHours: 0, maxAlertAgeSeconds: 1_000_000 });
    const telegram = new FakeTelegram();
    const run = async (nodeId: number, title: string, offset: number) => {
      const t = now + offset;
      const { impl } = feedFetch({ timestamp: t - 5, records: [rawDeal(nodeId, title, t - 10)] });
      return runCycle(env, t, depsWith(impl, alwaysAlertAi, telegram, config));
    };

    expect(await run(9951, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", 0)).toMatchObject({
      alerts_queued: 1,
      price_gated_suppressed: 0,
      notifications_sent: 1,
    });
    expect(await run(9952, "Samsung 990 Pro 2TB SSD $159 @ Amazon AU", 60)).toMatchObject({
      alerts_queued: 0,
      price_gated_suppressed: 1,
      notifications_sent: 0,
    });
    expect(await run(9953, "Samsung 990 Pro 2TB SSD $145 @ Amazon AU", 120)).toMatchObject({
      alerts_queued: 0,
      price_gated_suppressed: 1,
      notifications_sent: 0,
    });
    expect(await run(9954, "Samsung 990 Pro 2TB SSD $140 @ Amazon AU", 180)).toMatchObject({
      alerts_queued: 1,
      price_gated_suppressed: 0,
      notifications_sent: 1,
    });
    expect(await run(9955, "Samsung 990 Pro 2TB SSD $139 @ Amazon AU", 240)).toMatchObject({
      alerts_queued: 0,
      price_gated_suppressed: 1,
    });

    const reason = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = ?")
      .bind(9952)
      .first<{ status: string; error: string }>();
    expect(reason).toEqual({
      status: "suppressed",
      error: "not a new low: best seen $149.00 (#9951)",
    });
    const price = await db
      .prepare("SELECT observations, best_seen_price_cents, last_price_cents FROM product_prices")
      .first<Record<string, number>>();
    expect(price).toEqual({
      observations: 5,
      best_seen_price_cents: 14000,
      last_price_cents: 13900,
    });
  });

  it("uses ignored listings as the product price baseline", async () => {
    const { env } = setup();
    const now = 1_800_000_000;
    const config = makeConfig({
      duplicateWindowHours: 0,
      maxAlertAgeSeconds: 1_000_000,
      verdictCacheHours: 0,
    });
    const telegram = new FakeTelegram();
    let verdict: "ignore" | "alert" = "ignore";
    const ai: AiRunner = async () => ({
      response: JSON.stringify({
        verdict,
        confidence: verdict === "ignore" ? 1 : 0.9,
        match: verdict === "ignore" ? 0 : 4,
        category: "electronics",
        reason: "test",
      }),
    });
    const feed1 = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9961, "Samsung 990 Pro 2TB SSD $99 @ Amazon AU", now - 10)],
    });
    const s1 = await runCycle(env, now, depsWith(feed1.impl, ai, telegram, config));
    expect(s1).toMatchObject({ classified: 1, alerts_queued: 0 });
    verdict = "alert";
    const next = now + 60;
    const feed2 = feedFetch({
      timestamp: next - 5,
      records: [rawDeal(9962, "Samsung 990 Pro 2TB SSD $109 @ Amazon AU", next - 10)],
    });
    const s2 = await runCycle(env, next, depsWith(feed2.impl, ai, telegram, config));
    expect(s2).toMatchObject({ classified: 1, alerts_queued: 0, price_gated_suppressed: 1 });
    expect(telegram.sentAlerts).toHaveLength(0);
  });

  it("suppresses a near-duplicate of a recent alert instead of queueing it", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const telegram = new FakeTelegram();

    const feed1 = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(
          9301,
          "SanDisk Extreme Pro 512gb microSDXC U3 V30 A2 UHS-I + Delivery @ PLE",
          now - 30,
        ),
      ],
    });
    const s1 = await runCycle(env, now, depsWith(feed1.impl, alwaysAlertAi, telegram));
    expect(s1).toMatchObject({
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      duplicates_suppressed: 0,
      notifications_sent: 1,
    });

    const feed2 = feedFetch({
      timestamp: now + 50,
      records: [
        rawDeal(
          9302,
          "SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers",
          now + 20,
        ),
        rawDeal(9303, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now + 25),
      ],
    });
    const s2 = await runCycle(env, now + 60, depsWith(feed2.impl, alwaysAlertAi, telegram));
    expect(s2).toMatchObject({
      new_deals: 2,
      classified: 2,
      alerts_queued: 1,
      duplicates_suppressed: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9301, 9303]);

    const suppressed = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = ?")
      .bind(9302)
      .first<{ status: string; error: string }>();
    expect(suppressed?.status).toBe("suppressed");
    expect(suppressed?.error).toContain("near-duplicate of #9301");
  });

  it("suppresses duplicates queued within the same cycle", async () => {
    const { env } = setup();
    const now = 1_800_000_000;
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(9311, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 40),
        rawDeal(9312, "Samsung 990 Pro 2TB SSD $145 + Delivery @ Amazon AU", now - 30),
      ],
    });
    const telegram = new FakeTelegram();

    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram));
    expect(summary).toMatchObject({
      new_deals: 2,
      classified: 2,
      alerts_queued: 1,
      duplicates_suppressed: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9311]);
  });

  it("allows a materially cheaper near-duplicate through within the dedupe window", async () => {
    const { env } = setup();
    const now = 1_800_000_000;
    const telegram = new FakeTelegram();
    const feed1 = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(9331, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30)],
    });
    await runCycle(env, now, depsWith(feed1.impl, alwaysAlertAi, telegram));

    const feed2 = feedFetch({
      timestamp: now + 70,
      records: [rawDeal(9332, "Samsung 990 Pro 2TB SSD $129 @ Amazon AU", now + 40)],
    });
    const s2 = await runCycle(env, now + 60, depsWith(feed2.impl, alwaysAlertAi, telegram));
    expect(s2).toMatchObject({
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      duplicates_suppressed: 0,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9331, 9332]);
  });

  it("allows a near-duplicate again once the duplicate window has passed", async () => {
    const { env } = setup();
    const now = 1_800_000_000;
    const telegram = new FakeTelegram();
    const config = makeConfig({ duplicateWindowHours: 1 });

    const feed1 = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(9321, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30)],
    });
    await runCycle(env, now, depsWith(feed1.impl, alwaysAlertAi, telegram, config));

    const later = now + 4000;
    const feed2 = feedFetch({
      timestamp: later,
      records: [rawDeal(9322, "Samsung 990 Pro 2TB SSD $139 @ Amazon AU", later - 20)],
    });
    const s2 = await runCycle(env, later, depsWith(feed2.impl, alwaysAlertAi, telegram, config));
    expect(s2).toMatchObject({
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      duplicates_suppressed: 0,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9321, 9322]);
  });

  it("stops classifying once the daily classification budget is used", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    // One successful classification already spent of a 2-deal daily budget.
    await repo.recordClassifierCall(null, now - 100, true, 100, 500, 20, null);
    const config = makeConfig({ maxClassifyPerDay: 2 });
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [
        rawDeal(9701, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30),
        rawDeal(9702, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 20),
        rawDeal(9703, "LG UltraGear 27-inch Monitor $299 @ Mwave", now - 10),
      ],
    });
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();

    const s1 = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(s1).toMatchObject({
      new_deals: 3,
      classified: 1,
      classify_budget_skipped: 2,
      alerts_queued: 1,
      notifications_sent: 1,
    });
    expect(prompts).toHaveLength(1);
    const unclassified = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM deals d LEFT JOIN classifications c ON c.node_id = d.node_id WHERE c.node_id IS NULL",
      )
      .first<{ n: number }>();
    expect(unclassified).toEqual({ n: 2 });

    const feed2 = feedFetch({ timestamp: now + 20, records: [] });
    const s2 = await runCycle(env, now + 25, depsWith(feed2.impl, ai, telegram, config));
    expect(s2).toMatchObject({ classified: 0, classify_budget_skipped: 2 });
    expect(prompts).toHaveLength(1);
  });

  it("lets an expired temporary mute stop filtering but keeps personalized mode", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.addMute("Harvey Norman", now - 10 * 86_400, now - 86_400);
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(9551, "Dell 27-inch 4K Monitor $399 @ Harvey Norman", now - 30)],
    });
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ profile: EMPTY_PROFILE, maxAlertAgeSeconds: 7200 });
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(summary).toMatchObject({ classified: 1, skipped_muted: 0, alerts_queued: 1 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Onboarding phase");
    expect(telegram.sentAlerts[0]?.learningMode).toBe(false);
  });

  it("defers notifications during quiet hours and sends them afterwards", async () => {
    const { db, env } = setup();
    const config = makeConfig({
      quietHoursStart: 23,
      quietHoursEnd: 7,
      timeZone: "Australia/Sydney",
      maxAlertAgeSeconds: 100_000,
    });
    const quietNow = Date.UTC(2026, 11, 25, 15, 0, 0) / 1000; // 02:00 AEDT
    const feed1 = feedFetch({
      timestamp: quietNow - 10,
      records: [rawDeal(9401, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", quietNow - 30)],
    });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const s1 = await runCycle(env, quietNow, depsWith(feed1.impl, ai, telegram, config));
    expect(s1).toMatchObject({
      classified: 1,
      alerts_queued: 1,
      notifications_sent: 0,
      notifications_suppressed: 0,
    });
    expect(telegram.sentAlerts).toHaveLength(0);
    const pending = await db
      .prepare("SELECT status FROM notifications WHERE node_id = ?")
      .bind(9401)
      .first<{ status: string }>();
    expect(pending?.status).toBe("pending");

    const morning = Date.UTC(2026, 11, 25, 20, 0, 0) / 1000; // 07:00 AEDT
    const feed2 = feedFetch({ timestamp: morning, records: [] });
    const s2 = await runCycle(env, morning, depsWith(feed2.impl, ai, telegram, config));
    expect(s2).toMatchObject({ notifications_sent: 1 });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9401]);
  });

  it("enriches new deals from RSS metadata and includes fresh community signals in the prompt", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const rssUrl = "https://www.ozbargain.com.au/deals/feed";
    const xml = `<rss><channel><item><link>https://www.ozbargain.com.au/node/9901</link><ozb:meta votes-pos="12" votes-neg="1" comment-count="4" click-count="50" expiry="2027-02-01T00:00:00+11:00" image="https://files.ozbargain.com.au/n/1/9901l.jpg?h=abc"/></item></channel></rss>`;
    const payload = {
      timestamp: now - 10,
      records: [rawDeal(9901, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30)],
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === rssUrl) {
        return new Response(xml, {
          status: 200,
          headers: { "content-type": "application/rss+xml", etag: "e1" },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const summary = await runCycle(
      env,
      now,
      depsWith(fetchImpl, ai, telegram, makeConfig({ rssUrl })),
    );
    expect(summary).toMatchObject({ new_deals: 1, classified: 1, alerts_queued: 1 });
    expect(prompts[0]).toContain(
      "Community: +12/-1 votes, 4 comments, expires 2027-01-31 13:00 UTC",
    );
    expect(telegram.sentAlerts[0]?.ctx.community).toMatchObject({
      votesUp: 12,
      votesDown: 1,
      commentCount: 4,
    });
    expect(telegram.sentAlerts[0]?.ctx.imageUrl).toBe(
      "https://files.ozbargain.com.au/n/1/9901l.jpg?h=abc",
    );
    const meta = await db
      .prepare(
        "SELECT votes_up, votes_down, comment_count, expires_at FROM deal_meta WHERE node_id = 9901",
      )
      .first<Record<string, unknown>>();
    expect(meta).toMatchObject({
      votes_up: 12,
      votes_down: 1,
      comment_count: 4,
      expires_at: Date.parse("2027-02-01T00:00:00+11:00") / 1000,
    });
  });

  it("skips deals RSS marks expired before classification", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const rssUrl = "https://www.ozbargain.com.au/deals/feed";
    const xml = `<rss><channel><item><link>https://www.ozbargain.com.au/node/9902</link><ozb:meta votes-pos="3" comment-count="1" expiry="2027-01-01T00:00:00+11:00"/><ozb:title-msg type="expired">out of stock</ozb:title-msg></item></channel></rss>`;
    const payload = {
      timestamp: now - 10,
      records: [rawDeal(9902, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30)],
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === rssUrl) return new Response(xml, { status: 200 });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const { ai, prompts } = keywordAi();
    const summary = await runCycle(
      env,
      now,
      depsWith(fetchImpl, ai, new FakeTelegram(), makeConfig({ rssUrl })),
    );
    expect(summary).toMatchObject({ new_deals: 1, classified: 0, alerts_queued: 0 });
    expect(prompts).toHaveLength(0);
    const deal = await db
      .prepare("SELECT expired FROM deals WHERE node_id = 9902")
      .first<{ expired: number }>();
    expect(deal).toEqual({ expired: 1 });
  });

  it("still classifies and alerts when RSS metadata fetch fails", async () => {
    const { env } = setup();
    const now = 1_800_000_000;
    const rssUrl = "https://www.ozbargain.com.au/deals/feed";
    const payload = {
      timestamp: now - 10,
      records: [rawDeal(9903, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30)],
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === rssUrl) return new Response("<html>blocked</html>", { status: 403 });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const summary = await runCycle(
      env,
      now,
      depsWith(fetchImpl, ai, telegram, makeConfig({ rssUrl })),
    );
    expect(summary).toMatchObject({ classified: 1, alerts_queued: 1, notifications_sent: 1 });
    expect(prompts[0]).not.toContain("Community:");
    expect(telegram.sentAlerts).toHaveLength(1);
  });

  it("retries failed pushes with exponential backoff and succeeds later", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const payload = {
      timestamp: now - 10,
      records: [rawDeal(401, "Samsung 990 Pro SSD $149 @ Amazon AU", now - 30)],
    };
    const { impl } = feedFetch(payload);
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    telegram.failSendAlert = new Error("telegram down");
    const deps = depsWith(impl, ai, telegram, makeConfig({ maxPushAttempts: 3 }));

    const s1 = await runCycle(env, now, deps);
    expect(s1).toMatchObject({
      alerts_queued: 1,
      notifications_sent: 0,
      notifications_retrying: 1,
      notifications_failed: 0,
    });
    expect(telegram.sendAttempts).toBe(1);
    const rowAfter1 = await db
      .prepare("SELECT * FROM notifications WHERE node_id = ?")
      .bind(401)
      .first<Record<string, unknown>>();
    expect(rowAfter1).toMatchObject({
      status: "pending",
      attempts: 1,
      next_attempt_ts: now + 60,
      error: "telegram down",
    });

    // Not due yet: no new send attempt.
    const s2 = await runCycle(env, now + 30, deps);
    expect(s2.notifications_retrying).toBe(0);
    expect(telegram.sendAttempts).toBe(1);

    // Due at +60, still failing: second attempt schedules +120s later.
    const s3 = await runCycle(env, now + 60, deps);
    expect(s3).toMatchObject({ notifications_retrying: 1, notifications_sent: 0 });
    expect(telegram.sendAttempts).toBe(2);
    const rowAfter3 = await db
      .prepare("SELECT * FROM notifications WHERE node_id = ?")
      .bind(401)
      .first<Record<string, unknown>>();
    expect(rowAfter3).toMatchObject({ status: "pending", attempts: 2, next_attempt_ts: now + 180 });

    telegram.failSendAlert = null;
    const s4 = await runCycle(env, now + 200, deps);
    expect(s4).toMatchObject({ notifications_sent: 1, notifications_retrying: 0 });
    expect(telegram.sendAttempts).toBe(3);
    const rowAfter4 = await db
      .prepare("SELECT * FROM notifications WHERE node_id = ?")
      .bind(401)
      .first<Record<string, unknown>>();
    expect(rowAfter4).toMatchObject({ status: "sent", attempts: 3, sent_at: now + 200 });
  });

  it("marks a push failed permanently after the last allowed attempt", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(451, "Samsung SSD $149 @ Amazon AU", now - 30)],
    });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    telegram.failSendAlert = new Error("chat not found");
    const deps = depsWith(impl, ai, telegram, makeConfig({ maxPushAttempts: 1 }));
    const summary = await runCycle(env, now, deps);
    expect(summary).toMatchObject({
      notifications_failed: 1,
      notifications_retrying: 0,
      notifications_sent: 0,
    });
    const row = await db
      .prepare("SELECT status, attempts, error FROM notifications WHERE node_id = ?")
      .bind(451)
      .first<Record<string, unknown>>();
    expect(row).toEqual({ status: "failed", attempts: 1, error: "chat not found" });
  });

  it("leaves the deal unclassified after a classifier error and retries on the next cycle", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(501, "Samsung SSD $149 @ Amazon AU", now - 30)],
    });
    let broken = true;
    let calls = 0;
    const ai: AiRunner = async () => {
      calls += 1;
      if (broken) throw new Error("model down");
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 3,
          category: "electronics",
        }),
      };
    };
    const telegram = new FakeTelegram();
    const deps = depsWith(impl, ai, telegram, makeConfig({ fallbackClassifierModel: "" }));

    const s1 = await runCycle(env, now, deps);
    expect(s1).toMatchObject({
      new_deals: 1,
      classified: 0,
      alerts_queued: 0,
      classifier_errors: 1,
      notifications_sent: 0,
    });
    expect(calls).toBe(1);
    const failedCall = await db
      .prepare("SELECT ok, error FROM classifier_calls WHERE node_id = ?")
      .bind(501)
      .first<Record<string, unknown>>();
    expect(failedCall?.ok).toBe(0);
    expect(String(failedCall?.error)).toContain("model down");
    expect(await repo.getDeal(501)).not.toBeNull();
    const unc = await repo.unclassifiedDeals(10);
    expect(unc.map((r) => r.node_id)).toEqual([501]);

    broken = false;
    const s2 = await runCycle(env, now + 60, deps);
    expect(s2).toMatchObject({
      new_deals: 0,
      classified: 1,
      alerts_queued: 1,
      classifier_errors: 0,
      notifications_sent: 1,
    });
    expect(calls).toBe(2);
    expect(telegram.sentAlerts).toHaveLength(1);
    const callRows = await db
      .prepare("SELECT ok FROM classifier_calls ORDER BY id")
      .all<{ ok: number }>();
    expect(callRows.results).toEqual([{ ok: 0 }, { ok: 1 }]);
  });

  it("still flushes queued notifications when the live feed fails", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await seedDeal(repo, 601, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 100);
    await repo.enqueueNotification(601, now - 90);
    const { impl } = feedFetch({ error: "down" }, 500);
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram));
    expect(summary.feed).toBe("error: live API returned HTTP 500");
    expect(summary.notifications_sent).toBe(1);
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([601]);
    const note = await db
      .prepare("SELECT status FROM notifications WHERE node_id = ?")
      .bind(601)
      .first<{ status: string }>();
    expect(note?.status).toBe("sent");
  });

  it("skips overlapping cycles via the lock and releases it afterwards", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.setKV("cycle_lock", String(now - 10));
    const { impl, urls } = feedFetch({ timestamp: now, records: [] });
    const { ai } = keywordAi();
    const deps = depsWith(impl, ai);

    const skipped = await runCycle(env, now, deps);
    expect(skipped.feed).toBe("locked");
    expect(skipped.new_deals).toBe(0);
    expect(urls).toHaveLength(0);
    expect(await repo.getKV("cycle_lock")).toBe(String(now - 10));

    const later = await runCycle(env, now + 50, deps);
    expect(later.feed).toBe("ok");
    expect(urls).toHaveLength(1);
    expect(await repo.getKV("cycle_lock")).toBe("0");
  });

  it("dry run classifies and counts alerts without queuing or sending", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [rawDeal(701, "Samsung SSD $149 @ Amazon AU", now - 30)],
    });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, ai, telegram, makeConfig({ dryRun: true })),
    );
    expect(summary).toMatchObject({ classified: 1, alerts_queued: 1, notifications_sent: 0 });
    expect(telegram.sentAlerts).toHaveLength(0);
    expect(telegram.sendAttempts).toBe(0);
    const notes = await db
      .prepare("SELECT COUNT(*) AS n FROM notifications")
      .first<{ n: number }>();
    expect(notes).toEqual({ n: 0 });
  });

  it("feeds preferences and feedback history into the classifier prompt", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await seedDeal(repo, 801, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 5000, "electronics");
    await repo.upsertFeedback(801, "like", now - 4900);
    await seedDeal(
      repo,
      802,
      "Ottogi Ramen Noodle 5 Packets $4.04 @ Amazon AU",
      now - 4800,
      "groceries",
    );
    await repo.upsertFeedback(802, "nope", now - 4700);
    await seedDeal(repo, 803, "Instant Noodle Cup $2 @ Amazon AU", now - 4600, "groceries");
    await repo.upsertFeedback(803, "nope", now - 4500);
    await seedDeal(repo, 804, "Sony Camera $2000 @ Harvey Norman", now - 4400, "electronics");
    await repo.upsertFeedback(804, "nope", now - 4300);
    await seedDeal(
      repo,
      805,
      "Harvey Norman HDMI Cable $20 @ Harvey Norman",
      now - 4200,
      "electronics",
    );
    await repo.upsertFeedback(805, "mute", now - 4100);
    await repo.addMute("Harvey Norman", now - 4100);
    await repo.addPreference("want", "Espresso machines", now - 4000);
    await repo.addPreference("avoid", "Air fryers", now - 3900);

    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(806, "DeLonghi Espresso Machine $499 @ Amazon AU", now - 30),
        rawDeal(807, "Harvey Norman Milk Frother $49 @ Harvey Norman", now - 20),
      ],
    });
    const { ai, prompts } = keywordAi();
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram()));
    expect(summary.classified).toBe(1);
    expect(summary.skipped_muted).toBe(1);
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0];
    expect(prompt).toContain("Dell 27-inch 4K Monitor $399 @ JB Hi-Fi");
    expect(prompt).toContain("Ottogi Ramen Noodle 5 Packets $4.04 @ Amazon AU");
    expect(prompt).toContain("Harvey Norman HDMI Cable $20 @ Harvey Norman");
    expect(prompt).toContain("Wants: ");
    expect(prompt).toContain("Espresso machines");
    expect(prompt).toContain("Air fryers");
    expect(prompt).toContain("Rejected 2 deals from Harvey Norman");
    expect(prompt).toContain("Rejected 2 groceries deals and liked none in the last 30 days.");
    // The new Harvey Norman deal was skipped by the mute filter and never reached the AI.
    expect(prompt).not.toContain("Harvey Norman Milk Frother");
  });

  it("does not let a repeatedly failing deal block newer deals", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const poisonTitle = "Poison deal SSD $99 @ Amazon AU";
    const callTitles: string[] = [];
    const ai: AiRunner = async (_model, inputs) => {
      const user = (inputs.messages as Array<{ content: string }>)[1].content;
      const title = (user.split("Title: ")[1] ?? "").split("\n")[0];
      callTitles.push(title);
      if (/poison/i.test(title)) throw new Error("model cannot classify this title");
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    const telegram = new FakeTelegram();

    // Cycle 1: the older poison deal fails, the newer good deal is still processed.
    const feed1 = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(901, poisonTitle, now - 40),
        rawDeal(902, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 30),
      ],
    });
    const s1 = await runCycle(env, now, depsWith(feed1.impl, ai, telegram));
    expect(s1).toMatchObject({
      new_deals: 2,
      classified: 1,
      alerts_queued: 1,
      classifier_errors: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([902]);
    expect((await repo.unclassifiedDeals(10)).map((r) => r.node_id)).toEqual([901]);

    // Cycle 2: a fresh deal sorts ahead of the previously failed deal.
    const feed2 = feedFetch({
      timestamp: now + 50,
      records: [rawDeal(903, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now + 40)],
    });
    callTitles.length = 0;
    const s2 = await runCycle(env, now + 60, depsWith(feed2.impl, ai, telegram));
    expect(s2).toMatchObject({
      new_deals: 1,
      classified: 1,
      alerts_queued: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([902, 903]);
    expect(callTitles[0]).toContain("Samsung 990 Pro 2TB SSD");
    expect(callTitles[1]).toBe(poisonTitle);
    expect((await repo.unclassifiedDeals(10)).map((r) => r.node_id)).toEqual([901]);
  });

  it("stops classifying for the cycle after consecutive AI failures", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(910, "Samsung SSD #1 $149 @ Amazon AU", now - 40),
        rawDeal(911, "Samsung SSD #2 $149 @ Amazon AU", now - 30),
        rawDeal(912, "Samsung SSD #3 $149 @ Amazon AU", now - 20),
      ],
    });
    let calls = 0;
    const ai: AiRunner = async () => {
      calls += 1;
      throw new Error("Workers AI daily neuron limit exceeded");
    };
    const summary = await runCycle(
      env,
      now,
      depsWith(
        impl,
        ai,
        new FakeTelegram(),
        makeConfig({ fallbackClassifierModel: "", classifyConcurrency: 1 }),
      ),
    );
    expect(summary).toMatchObject({
      new_deals: 3,
      classified: 0,
      classifier_errors: 2,
      alerts_queued: 0,
    });
    expect(calls).toBe(2);
    const failed = await db
      .prepare("SELECT COUNT(*) AS n FROM classifier_calls WHERE ok = 0")
      .first<{ n: number }>();
    expect(failed?.n).toBe(2);
  });

  it("classifies up to 3 deals concurrently while applying results in row order", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const titles = [
      "Samsung 990 Pro SSD 2TB $149 @ Amazon AU",
      "Samsung 990 Pro SSD 1TB $129 @ Amazon AU",
      "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
      "Dell 32-inch 4K Monitor $499 @ JB Hi-Fi",
      "LG UltraGear 27-inch Monitor $299 @ Mwave",
      "Anker 65W USB-C Charger $29 @ Amazon AU",
    ];
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: titles.map((title, i) => rawDeal(9980 + i, title, now - 40 + i)),
    });
    let active = 0;
    let maxActive = 0;
    const ai: AiRunner = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    const telegram = new FakeTelegram();
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, ai, telegram, makeConfig({ classifyConcurrency: 3 })),
    );
    expect(summary).toMatchObject({
      new_deals: 6,
      classified: 6,
      alerts_queued: 6,
      notifications_sent: 6,
    });
    expect(maxActive).toBe(3);
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([
      9980, 9981, 9982, 9983, 9984, 9985,
    ]);
    const cls = await db
      .prepare("SELECT node_id FROM classifications ORDER BY node_id")
      .all<{ node_id: number }>();
    expect(cls.results.map((r) => r.node_id)).toEqual([9980, 9981, 9982, 9983, 9984, 9985]);
  });

  it("falls back to the fallback model and skips a failing primary after two failures", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const config = makeConfig({
      classifyConcurrency: 1,
      fallbackClassifierModel: "@cf/ibm-granite/granite-4.0-h-micro",
    });
    const titles = [
      "Samsung 990 Pro SSD 2TB $149 @ Amazon AU",
      "Samsung 990 Pro SSD 1TB $129 @ Amazon AU",
      "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
    ];
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: titles.map((title, i) => rawDeal(9990 + i, title, now - 40 + i)),
    });
    const models: string[] = [];
    const ai: AiRunner = async (model) => {
      models.push(model);
      if (model === config.classifierModel) throw new Error("primary down");
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    const telegram = new FakeTelegram();
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(summary).toMatchObject({
      classified: 3,
      classifier_errors: 0,
      alerts_queued: 3,
      notifications_sent: 3,
    });
    expect(models).toEqual([
      config.classifierModel,
      "@cf/ibm-granite/granite-4.0-h-micro",
      config.classifierModel,
      "@cf/ibm-granite/granite-4.0-h-micro",
      "@cf/ibm-granite/granite-4.0-h-micro",
    ]);
    const rows = await db
      .prepare("SELECT DISTINCT model FROM classifications ORDER BY model")
      .all<{ model: string }>();
    expect(rows.results).toEqual([{ model: "@cf/ibm-granite/granite-4.0-h-micro" }]);
  });

  it("promotes a maybe deal to alert after the delayed community second-pass", async () => {
    const { db, env } = setup();
    const now = 1_800_000_000;
    const rssUrl = "https://www.ozbargain.com.au/deals/feed";
    let votes = 1;
    let comments = 0;
    let liveTs = now;
    let liveRecords: Array<Record<string, unknown>> = [
      rawDeal(9970, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 30),
    ];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === rssUrl) {
        const xml = `<rss><channel><item><link>https://www.ozbargain.com.au/node/9970</link><ozb:meta votes-pos="${votes}" votes-neg="0" comment-count="${comments}" expiry="2027-02-01T00:00:00+11:00"/></item></channel></rss>`;
        return new Response(xml, {
          status: 200,
          headers: { "content-type": "application/rss+xml" },
        });
      }
      return new Response(JSON.stringify({ timestamp: liveTs, records: liveRecords }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const ai: AiRunner = async () => ({
      response: JSON.stringify({
        verdict: "maybe",
        confidence: 0.8,
        match: 3,
        category: "electronics",
        reason: "Decent value, not standout yet",
      }),
    });
    const telegram = new FakeTelegram();
    const config = makeConfig({ rssUrl, maybeRecheckSeconds: 1800, maxAlertAgeSeconds: 100_000 });

    const s1 = await runCycle(env, now, depsWith(fetchImpl, ai, telegram, config));
    expect(s1).toMatchObject({ classified: 1, alerts_queued: 0, notifications_sent: 0 });
    const pending = await db
      .prepare("SELECT status, recheck_at FROM maybe_rechecks WHERE node_id = 9970")
      .first<{ status: string; recheck_at: number }>();
    expect(pending).toEqual({ status: "pending", recheck_at: now + 1800 });
    expect(telegram.sentAlerts).toHaveLength(0);

    const later = now + 1801;
    votes = 8;
    comments = 3;
    liveTs = later;
    liveRecords = [];
    const s2 = await runCycle(env, later, depsWith(fetchImpl, ai, telegram, config));
    expect(s2).toMatchObject({
      maybe_promoted: 1,
      notifications_sent: 1,
      feed: "ok",
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9970]);
    expect(telegram.sentAlerts[0].ctx).toMatchObject({
      verdict: "alert",
      community: { votesUp: 8, votesDown: 0, commentCount: 3 },
    });
    const cls = await db
      .prepare("SELECT verdict, verdict_confidence, raw FROM classifications WHERE node_id = 9970")
      .first<{ verdict: string; verdict_confidence: number; raw: string }>();
    expect(cls?.verdict).toBe("alert");
    expect(cls?.verdict_confidence).toBeGreaterThanOrEqual(0.7);
    expect(cls?.raw).toContain('"promoted_by_community":1');
    const recheck = await db
      .prepare("SELECT status FROM maybe_rechecks WHERE node_id = 9970")
      .first<{ status: string }>();
    expect(recheck?.status).toBe("promoted");
  });

  it("keeps a worst-case cycle within the Workers Free 50-subrequest budget", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    // Two alerts already queued from earlier cycles.
    for (const id of [1001, 1002]) {
      await seedDeal(repo, id, `Seed SSD ${id} $149 @ Amazon AU`, now - 3000);
      await repo.enqueueNotification(id, now - 2900);
    }
    // Six new alert-worthy, distinct deals from the feed: the default per-cycle maximum.
    const distinctTitles = [
      "Samsung 990 Pro SSD 2TB $149 @ Amazon AU",
      "Samsung 990 Pro SSD 1TB $129 @ Amazon AU",
      "Samsung 980 Pro SSD 2TB $139 @ Amazon AU",
      "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi",
      "Dell 32-inch 4K Monitor $499 @ JB Hi-Fi",
      "LG UltraGear 27-inch Monitor $299 @ Mwave",
    ];
    const records = distinctTitles.map((title, i) => rawDeal(1100 + i, title, now - 50 + i));
    const { impl } = feedFetch({ timestamp: now - 10, records });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    db.subrequests = 0;

    const summary = await runCycle(env, now, depsWith(impl, ai, telegram));
    expect(summary).toMatchObject({
      new_deals: 6,
      classified: 6,
      alerts_queued: 6,
      notifications_sent: 8,
    });

    // D1 round trips + live feed fetch + Workers AI calls + Telegram sends.
    const subrequests = db.subrequests + 1 + 6 + telegram.sentAlerts.length;
    expect(subrequests).toBeLessThan(50);
  });
});

async function seedHotCandidate(
  repo: Repo,
  nodeId: number,
  title: string,
  now: number,
  opts: {
    verdict?: "alert" | "maybe" | "ignore";
    postedOffset?: number;
    metaAge?: number;
    votesUp?: number;
    votesDown?: number;
    commentCount?: number;
    expiresAt?: number | null;
    expiredFlag?: boolean;
  } = {},
) {
  const postedTs = now - (opts.postedOffset ?? 600);
  // Seeding mirrors an out-of-band data change; clear the discovery checkpoint
  // so the next cycle scans (in production the pipeline sets this itself).
  await repo.deleteKV("discovery_swept_at");
  await repo.upsertLiveDeal(liveRecord(nodeId, title, postedTs), postedTs);
  await repo.saveClassification(
    nodeId,
    okResult(opts.verdict ?? "ignore", 0.7, 1, "other") as never,
    now - 60,
  );
  await repo.upsertDealMetadata(
    [
      {
        nodeId,
        votesUp: opts.votesUp ?? 25,
        votesDown: opts.votesDown ?? 2,
        commentCount: opts.commentCount ?? 5,
        clickCount: 10,
        expiresAt: opts.expiresAt ?? null,
        expiredFlag: opts.expiredFlag ?? false,
        titleNote: "",
      },
    ],
    now - (opts.metaAge ?? 30),
  );
}

describe("community-hot discovery lane", () => {
  it("pushes a hot ignore deal once with discovery context and counts it in stats", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await seedHotCandidate(repo, 8001, "Retro arcade cabinet $499 @ JB Hi-Fi", now, {
      votesUp: 24,
      votesDown: 11,
      commentCount: 8,
    });
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "" });

    const s1 = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(s1).toMatchObject({
      discovery_queued: 1,
      alerts_queued: 0,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts).toHaveLength(1);
    expect(telegram.sentAlerts[0].ctx).toMatchObject({
      nodeId: 8001,
      verdict: "ignore",
      discovery: {
        trigger: "upvotes",
        controversial: true,
        votesUp: 24,
        votesDown: 11,
        commentCount: 8,
      },
    });
    expect((await repo.stats(now)).discovery_total).toBe(1);

    const s2 = await runCycle(env, now + 20, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(s2).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    expect(telegram.sentAlerts).toHaveLength(1);
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM notifications").first<{ n: number }>();
    expect(rows).toEqual({ n: 1 });
  });

  it("skips muted stores, expired deals, stale metadata and deals outside the window", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await repo.addMute("Harvey Norman", now - 100);
    await seedHotCandidate(repo, 8101, "Dyson Vacuum $300 @ Harvey Norman", now);
    await seedHotCandidate(repo, 8102, "Garden shed $400 @ Bunnings", now, {
      expiresAt: now - 10,
    });
    await seedHotCandidate(repo, 8103, "Old retro console $99 @ EB Games", now, {
      postedOffset: 3601,
    });
    await seedHotCandidate(repo, 8104, "Stale camera lens $199 @ Camera House", now, {
      metaAge: 1000,
    });
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "" });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM notifications").first<{ n: number }>();
    expect(rows).toEqual({ n: 0 });
  });

  it("suppresses near-duplicate and not-a-new-low hot deals without sending", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "" });
    const telegram = new FakeTelegram();
    const feed = feedFetch({ timestamp: now - 10, records: [] });

    await seedHotCandidate(repo, 8201, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now);
    const first = await runCycle(env, now, depsWith(feed.impl, alwaysAlertAi, telegram, config));
    expect(first).toMatchObject({ discovery_queued: 1, notifications_sent: 1 });

    // Duplicate of the already-sent hot deal.
    await seedHotCandidate(repo, 8202, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now + 20, {
      postedOffset: 580,
    });
    const dupRun = await runCycle(
      env,
      now + 20,
      depsWith(feed.impl, alwaysAlertAi, telegram, config),
    );
    expect(dupRun).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    const dupNote = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = 8202")
      .first<{ status: string; error: string }>();
    expect(dupNote?.status).toBe("suppressed");
    expect(dupNote?.error).toContain("hot discovery");

    // Same product at a price that is not a new low against the stored baseline.
    const tvTitle = "LG C4 65-inch OLED TV $1,249 @ JB Hi-Fi";
    await repo.savePriceUpdates([
      {
        productKey: productKey("LG C4 65-inch OLED TV $1,200 @ JB Hi-Fi")!,
        productLabel: "LG C4 65-inch OLED TV $1,200 @ JB Hi-Fi",
        firstSeenAt: now - 7200,
        lastSeenAt: now - 7200,
        lastPriceCents: 120_000,
        lastNodeId: 8299,
        observations: 1,
        bestSeenPriceCents: 120_000,
        bestSeenNodeId: 8299,
        bestSeenAt: now - 7200,
      },
    ]);
    await seedHotCandidate(repo, 8203, tvTitle, now + 40, { postedOffset: 560 });
    const priceRun = await runCycle(
      env,
      now + 40,
      depsWith(feed.impl, alwaysAlertAi, telegram, config),
    );
    expect(priceRun).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    const priceNote = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = 8203")
      .first<{ status: string; error: string }>();
    expect(priceNote?.status).toBe("suppressed");
    expect(priceNote?.error).toContain("not a new low");
  });

  it("does not double-push or schedule a maybe-recheck when a learning-phase maybe is also hot", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const postedTs = now - 600;
    await repo.upsertLiveDeal(
      liveRecord(8301, "Garden hose 30m $20 @ Bunnings", postedTs),
      postedTs,
    );
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 8301,
          votesUp: 30,
          votesDown: 1,
          commentCount: 2,
          clickCount: 10,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ profile: EMPTY_PROFILE, learningPhaseDays: 14, rssUrl: "" });
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(summary).toMatchObject({
      classified: 1,
      alerts_queued: 1,
      discovery_queued: 0,
      notifications_sent: 1,
    });
    const pending = await db
      .prepare("SELECT COUNT(*) AS n FROM maybe_rechecks WHERE node_id = 8301")
      .first<{ n: number }>();
    expect(pending).toEqual({ n: 0 });
  });

  it("refreshes RSS metadata for fresh ignored deals and stops once notified", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await seedHotCandidate(repo, 8401, "Retro arcade cabinet $499 @ JB Hi-Fi", now, {
      metaAge: 7200,
      votesUp: 1,
      votesDown: 0,
      commentCount: 0,
    });
    const calls: string[] = [];
    const rssXml = `<?xml version="1.0"?><rss xmlns:ozb="https://www.ozbargain.com.au"><channel><item><title>Retro arcade cabinet</title><link>https://www.ozbargain.com.au/node/8401</link><ozb:meta comment-count="5" click-count="10" votes-pos="25" votes-neg="2" /></item></channel></rss>`;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/deals/feed")) {
        return new Response(rssXml, {
          status: 200,
          headers: { "content-type": "application/rss+xml" },
        });
      }
      return new Response(JSON.stringify({ timestamp: now - 10, records: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "https://www.ozbargain.com.au/deals/feed",
      metaRefreshMinSeconds: 60,
    });
    const first = await runCycle(env, now, depsWith(fetchImpl, alwaysAlertAi, telegram, config));
    expect(first).toMatchObject({ discovery_queued: 1, notifications_sent: 1 });
    const feedCalls = calls.filter((u) => u.includes("/deals/feed")).length;
    expect(feedCalls).toBe(1);
    const second = await runCycle(
      env,
      now + 30,
      depsWith(fetchImpl, alwaysAlertAi, telegram, config),
    );
    expect(second).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    expect(calls.filter((u) => u.includes("/deals/feed")).length).toBe(feedCalls);
  });

  it("pushes a priced hot ignore deal classified in the same cycle without a self price baseline", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const postedTs = now - 600;
    await repo.upsertLiveDeal(
      liveRecord(8601, "Retro arcade cabinet $499 @ JB Hi-Fi", postedTs),
      postedTs,
    );
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 8601,
          votesUp: 25,
          votesDown: 1,
          commentCount: 3,
          clickCount: 10,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const { ai } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "", priceHistoryDays: 90 });
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(summary).toMatchObject({
      classified: 1,
      alerts_queued: 0,
      discovery_queued: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts).toHaveLength(1);
    expect(telegram.sentAlerts[0].ctx).toMatchObject({
      nodeId: 8601,
      verdict: "maybe",
      discovery: { trigger: "upvotes" },
    });
    expect(telegram.sentAlerts[0].ctx.previousBestPriceCents ?? null).toBeNull();
  });

  it("finds an older hot deal even when newer non-hot deals are un-notified", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await seedHotCandidate(repo, 8701, "Retro arcade cabinet $499 @ JB Hi-Fi", now, {
      postedOffset: 1200,
      votesUp: 25,
      votesDown: 1,
    });
    for (let i = 0; i < 12; i++) {
      await seedHotCandidate(repo, 8710 + i, `Random item ${i} $${10 + i} @ Some Store`, now, {
        postedOffset: 60 + i,
        votesUp: 2,
        votesDown: 0,
        verdict: "ignore",
      });
    }
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "" });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ discovery_queued: 1, notifications_sent: 1 });
    expect(telegram.sentAlerts[0].ctx.nodeId).toBe(8701);
  });

  it("counts discovery pushes against the daily cap and defers them during quiet hours", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await seedHotCandidate(repo, 8501, "Retro arcade cabinet $499 @ JB Hi-Fi", now);
    await seedHotCandidate(repo, 8502, "Espresso grinder $199 @ Amazon AU", now);
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const capped = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxPushesPerDay: 1,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, capped));
    expect(summary).toMatchObject({
      discovery_queued: 2,
      notifications_sent: 1,
      notifications_suppressed: 1,
    });

    const { repo: repo2, env: env2 } = setup();
    const quietNow = Date.UTC(2026, 11, 25, 15, 0, 0) / 1000; // 02:00 AEDT
    await seedHotCandidate(repo2, 8503, "Retro arcade cabinet $499 @ JB Hi-Fi", quietNow);
    const quietTelegram = new FakeTelegram();
    const quietConfig = makeConfig({ learningPhaseDays: 0, rssUrl: "" });
    const quietSummary = await runCycle(
      env2,
      quietNow,
      depsWith(impl, alwaysAlertAi, quietTelegram, quietConfig),
    );
    expect(quietSummary).toMatchObject({ discovery_queued: 1, notifications_sent: 0 });
    expect(quietTelegram.sentAlerts).toHaveLength(0);
    expect(await repo.listMutes(now)).toEqual([]);
  });

  it("skips hot-discovery scans on unchanged cycles and sweeps at least every 5 minutes", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await seedHotCandidate(repo, 8801, "Retro arcade cabinet $499 @ JB Hi-Fi", now, {
      votesUp: 25,
      votesDown: 1,
    });
    await repo.setKV("discovery_swept_at", String(now - 20));
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "" });

    const skipped = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(skipped).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    expect(await repo.getKV("discovery_swept_at")).toBe(String(now - 20));

    const swept = await runCycle(env, now + 280, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(swept).toMatchObject({ discovery_queued: 1, notifications_sent: 1 });
    expect(await repo.getKV("discovery_swept_at")).toBe(String(now + 280));
  });

  it("reuses a recent near-identical classification instead of calling AI", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9701, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 4000),
      now - 4000,
    );
    await repo.saveClassification(
      9701,
      okResult("alert", 0.92, 4, "electronics") as never,
      now - 3500,
    );
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9702, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "ignore",
          confidence: 1,
          match: 0,
          category: "other",
        }),
      };
    };
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 0, priceHistoryDays: 0 });
    const summary = await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(summary).toMatchObject({ classified: 1, alerts_queued: 1, notifications_sent: 1 });
    expect(aiCalls).toBe(0);
    expect(telegram.sentAlerts).toHaveLength(1);
    expect(telegram.sentAlerts[0].ctx).toMatchObject({ nodeId: 9702, verdict: "alert" });
    const calls = await db.prepare("SELECT COUNT(*) AS n FROM classifier_calls").first<{
      n: number;
    }>();
    expect(calls?.n).toBe(0);
    const deal = await db
      .prepare("SELECT classified FROM deals WHERE node_id = ?")
      .bind(9702)
      .first<{ classified: number }>();
    expect(deal?.classified).toBe(1);
  });

  it("does not reuse a cached verdict after a newer shopper signal", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9711, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 4000),
      now - 4000,
    );
    await repo.saveClassification(
      9711,
      okResult("alert", 0.92, 4, "electronics") as never,
      now - 3500,
    );
    await repo.upsertFeedback(9711, "nope", now - 1000);
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9712, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "ignore",
          confidence: 1,
          match: 0,
          category: "electronics",
        }),
      };
    };
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), makeConfig()));
    expect(summary).toMatchObject({ classified: 1, alerts_queued: 0 });
    expect(aiCalls).toBe(1);
  });

  it("reclassifies a materially cheaper repost instead of reusing the cached verdict", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9721, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 4000),
      now - 4000,
    );
    await repo.saveClassification(
      9721,
      okResult("ignore", 0.9, 0, "electronics") as never,
      now - 3500,
    );
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9722, "Samsung 990 Pro 2TB SSD $139 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "ignore",
          confidence: 1,
          match: 0,
          category: "electronics",
        }),
      };
    };
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), makeConfig()));
    expect(summary).toMatchObject({ classified: 1 });
    expect(aiCalls).toBe(1);
  });
});

describe("audit regression fixes", () => {
  it("does not reuse a pre-clear cached verdict after the learning phase restarts", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9731, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 4000),
      now - 4000,
    );
    await repo.saveClassification(
      9731,
      okResult("alert", 0.92, 4, "electronics") as never,
      now - 3500,
    );
    await repo.upsertFeedback(9731, "like", now - 1000);
    await repo.clearShopperSignals();
    await repo.setKV("learning_started_at", String(now - 100));
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9732, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, ai, new FakeTelegram(), makeConfig({ learningPhaseDays: 14 })),
    );
    expect(summary).toMatchObject({ classified: 1, alerts_queued: 1 });
    expect(aiCalls).toBe(1);
  });

  it("invalidates cached verdicts when feedback is removed", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9733, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 4000),
      now - 4000,
    );
    await repo.saveClassification(
      9733,
      okResult("alert", 0.92, 4, "electronics") as never,
      now - 3500,
    );
    await repo.upsertFeedback(9733, "like", now - 1000);
    const fb = await repo.getFeedback(9733);
    await repo.deleteFeedback(fb!.id, now - 500);
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9734, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), makeConfig()));
    expect(aiCalls).toBe(1);
  });

  it("does not promote a maybe deal whose store was muted before the recheck", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const title = "Retro arcade cabinet $499 @ JB Hi-Fi";
    await repo.upsertLiveDeal(liveRecord(9801, title, now - 100), now - 100);
    await repo.saveClassification(9801, okResult("maybe", 0.8, 2, "other") as never, now - 90);
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9801,
          votesUp: 10,
          votesDown: 0,
          commentCount: 2,
          clickCount: 1,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    await repo.scheduleMaybeRecheck(9801, now - 90, now, {
      productKey: productKey(title),
      priceCents: 49900,
      previousBestPriceCents: null,
      previousBestNodeId: null,
    });
    await repo.addMute("JB Hi-Fi", now - 10);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maybeRecheckSeconds: 1800,
      maxAlertAgeSeconds: 100000,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ maybe_promoted: 0, notifications_sent: 0 });
    expect(telegram.sentAlerts).toHaveLength(0);
    const row = await db
      .prepare("SELECT status FROM maybe_rechecks WHERE node_id = 9801")
      .first<{ status: string }>();
    expect(row?.status).toBe("muted");
  });

  it("rechecks a maybe deal against the current price baseline", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const title = "LG C4 65-inch OLED TV $1,000 @ JB Hi-Fi";
    const key = productKey(title)!;
    await repo.upsertLiveDeal(liveRecord(9802, title, now - 100), now - 100);
    await repo.saveClassification(
      9802,
      okResult("maybe", 0.8, 2, "electronics") as never,
      now - 90,
    );
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9802,
          votesUp: 12,
          votesDown: 0,
          commentCount: 3,
          clickCount: 1,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    await repo.scheduleMaybeRecheck(9802, now - 90, now, {
      productKey: key,
      priceCents: 100000,
      previousBestPriceCents: 110000,
      previousBestNodeId: 9998,
    });
    await repo.savePriceUpdates([
      {
        productKey: key,
        productLabel: title,
        firstSeenAt: now - 7200,
        lastSeenAt: now - 10,
        lastPriceCents: 90000,
        lastNodeId: 9999,
        observations: 2,
        bestSeenPriceCents: 90000,
        bestSeenNodeId: 9999,
        bestSeenAt: now - 10,
      },
    ]);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maybeRecheckSeconds: 1800,
      maxAlertAgeSeconds: 100000,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ maybe_promoted: 0, notifications_sent: 0 });
    const row = await db
      .prepare("SELECT status FROM maybe_rechecks WHERE node_id = 9802")
      .first<{ status: string }>();
    expect(row?.status).toBe("price_gated");
  });

  it("revives a suppressed notification when a maybe deal is promoted", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const title = "Garden hose 30m $20 @ Bunnings";
    await repo.upsertLiveDeal(liveRecord(9803, title, now - 100), now - 100);
    await repo.saveClassification(9803, okResult("maybe", 0.8, 2, "home") as never, now - 90);
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9803,
          votesUp: 12,
          votesDown: 0,
          commentCount: 3,
          clickCount: 1,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    await repo.scheduleMaybeRecheck(9803, now - 90, now, {
      productKey: null,
      priceCents: null,
      previousBestPriceCents: null,
      previousBestNodeId: null,
    });
    await repo.suppressDiscoveryNotification(9803, now - 50, "near-duplicate of #9800");
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maybeRecheckSeconds: 1800,
      maxAlertAgeSeconds: 100000,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ maybe_promoted: 1, notifications_sent: 1 });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9803]);
    const row = await db
      .prepare("SELECT status FROM notifications WHERE node_id = 9803")
      .first<{ status: string }>();
    expect(row?.status).toBe("sent");
  });

  it("does not promote or queue maybe rechecks during a dry run", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const title = "Garden hose 30m $20 @ Bunnings";
    await repo.upsertLiveDeal(liveRecord(9804, title, now - 100), now - 100);
    await repo.saveClassification(9804, okResult("maybe", 0.8, 2, "home") as never, now - 90);
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9804,
          votesUp: 12,
          votesDown: 0,
          commentCount: 3,
          clickCount: 1,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    await repo.scheduleMaybeRecheck(9804, now - 90, now, {
      productKey: null,
      priceCents: null,
      previousBestPriceCents: null,
      previousBestNodeId: null,
    });
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      dryRun: true,
      maybeRecheckSeconds: 1800,
      maxAlertAgeSeconds: 100000,
    });
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, alwaysAlertAi, new FakeTelegram(), config),
    );
    expect(summary).toMatchObject({ maybe_promoted: 0, notifications_sent: 0 });
    const notes = await db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE node_id = 9804")
      .first<{ n: number }>();
    expect(notes).toEqual({ n: 0 });
    const row = await db
      .prepare("SELECT status FROM maybe_rechecks WHERE node_id = 9804")
      .first<{ status: string }>();
    expect(row?.status).toBe("pending");
    const cls = await db
      .prepare("SELECT verdict FROM classifications WHERE node_id = 9804")
      .first<{ verdict: string }>();
    expect(cls?.verdict).toBe("maybe");
  });

  it("does not let a price-gated alert suppress a cheaper same-cycle deal as duplicate", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const baseline = "LG C4 65-inch OLED TV $100 @ JB Hi-Fi";
    await repo.savePriceUpdates([
      {
        productKey: productKey(baseline)!,
        productLabel: baseline,
        firstSeenAt: now - 7200,
        lastSeenAt: now - 7200,
        lastPriceCents: 10000,
        lastNodeId: 9998,
        observations: 1,
        bestSeenPriceCents: 10000,
        bestSeenNodeId: 9998,
        bestSeenAt: now - 7200,
      },
    ]);
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(9811, "LG C4 65-inch OLED TV $96 @ JB Hi-Fi", now - 30),
        rawDeal(9812, "LG C4 65-inch OLED TV $93 @ JB Hi-Fi", now - 20),
      ],
    });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      priceHistoryDays: 90,
      duplicateWindowHours: 6,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({
      classified: 2,
      alerts_queued: 1,
      price_gated_suppressed: 1,
      notifications_sent: 1,
    });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9812]);
  });

  it("does not let a cached verdict reset the primary-model failure breaker", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const config = makeConfig({
      classifyConcurrency: 1,
      fallbackClassifierModel: "@cf/ibm/granite-fallback",
      learningPhaseDays: 0,
      priceHistoryDays: 0,
    });
    const cachedTitle = "Anker 65W USB-C Charger $29 @ Amazon AU";
    await repo.upsertLiveDeal(liveRecord(9820, cachedTitle, now - 4000), now - 4000);
    await repo.saveClassification(
      9820,
      okResult("ignore", 1, 0, "electronics") as never,
      now - 100,
    );
    const { impl } = feedFetch({
      timestamp: now - 10,
      records: [
        rawDeal(9821, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 40),
        rawDeal(9822, "LG UltraGear 27-inch Monitor $299 @ Mwave", now - 35),
        rawDeal(9823, cachedTitle, now - 30),
        rawDeal(9824, "Sony WH-1000XM5 Headphones $399 @ Amazon AU", now - 25),
      ],
    });
    const models: string[] = [];
    const ai: AiRunner = async (model) => {
      models.push(model);
      if (model === config.classifierModel) throw new Error("primary down");
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), config));
    expect(summary).toMatchObject({ classified: 4 });
    expect(models.filter((m) => m === config.classifierModel)).toHaveLength(2);
  });

  it("does not alert a stale game via the hot discovery lane", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const postedTs = now - 9000;
    await repo.upsertLiveDeal(
      liveRecord(9831, "Retro arcade cabinet $499 @ JB Hi-Fi", postedTs),
      postedTs,
    );
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9831,
          votesUp: 30,
          votesDown: 1,
          commentCount: 5,
          clickCount: 10,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      hotWindowSeconds: 3 * 3600,
      maxAlertAgeSeconds: 7200,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({
      stale: 1,
      classified: 0,
      discovery_queued: 0,
      notifications_sent: 0,
    });
    expect(telegram.sentAlerts).toHaveLength(0);
  });

  it("does not bypass the discovery price gate when a hot ignore deal lowers the baseline", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const baseline = "LG C4 65-inch OLED TV $1,200 @ JB Hi-Fi";
    await repo.savePriceUpdates([
      {
        productKey: productKey(baseline)!,
        productLabel: baseline,
        firstSeenAt: now - 7200,
        lastSeenAt: now - 7200,
        lastPriceCents: 120000,
        lastNodeId: 8299,
        observations: 1,
        bestSeenPriceCents: 120000,
        bestSeenNodeId: 8299,
        bestSeenAt: now - 7200,
      },
    ]);
    const candidate = "LG C4 65-inch OLED TV $1,180 @ JB Hi-Fi";
    await repo.upsertLiveDeal(liveRecord(9841, candidate, now - 600), now - 600);
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9841,
          votesUp: 25,
          votesDown: 1,
          commentCount: 4,
          clickCount: 10,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 30,
    );
    const { impl } = feedFetch({ timestamp: now - 10, records: [] });
    const ai: AiRunner = async () => ({
      response: JSON.stringify({
        verdict: "ignore",
        confidence: 1,
        match: 0,
        category: "electronics",
      }),
    });
    const config = makeConfig({ learningPhaseDays: 0, rssUrl: "", priceHistoryDays: 90 });
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), config));
    expect(summary).toMatchObject({ discovery_queued: 0, notifications_sent: 0 });
    const note = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = 9841")
      .first<{ status: string; error: string }>();
    expect(note?.status).toBe("suppressed");
    expect(note?.error).toContain("not a new low");
  });
});

describe("audit regression fixes 2", () => {
  it("respects a /limit daily cap override stored in KV", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    for (const id of [9895, 9896]) {
      await repo.upsertLiveDeal(
        liveRecord(id, `Samsung SSD ${id} $149 @ Amazon AU`, now - 200),
        now - 200,
      );
      await repo.saveClassification(
        id,
        okResult("alert", 0.9, 4, "electronics") as never,
        now - 190,
      );
      await repo.enqueueNotification(id, now - 100, null);
    }
    await repo.setKV("max_pushes_per_day", "1");
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxPushesPerDay: 15,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 1, notifications_suppressed: 1 });
  });

  it("sends community-hot discovery notifications ahead of regular maybe notifications", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(liveRecord(9893, "Random biscuits $3 @ Coles", now - 200), now - 200);
    await repo.saveClassification(9893, okResult("maybe", 0.9, 4, "groceries") as never, now - 190);
    await repo.upsertLiveDeal(
      liveRecord(9894, "Retro arcade cabinet $499 @ JB Hi-Fi", now - 180),
      now - 180,
    );
    await repo.saveClassification(9894, okResult("ignore", 0.7, 0, "other") as never, now - 170);
    await repo.enqueueNotification(9893, now - 100, null);
    await repo.enqueueNotification(
      9894,
      now - 50,
      JSON.stringify({
        community: {
          votesUp: 25,
          votesDown: 1,
          commentCount: 5,
          expiresAt: null,
          fetchedAt: now - 20,
        },
        discovery: {
          trigger: "upvotes",
          controversial: false,
          votesUp: 25,
          votesDown: 1,
          commentCount: 5,
          ageSeconds: 600,
        },
      }),
    );
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxPushesPerDay: 1,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 1, notifications_suppressed: 1 });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9894]);
  });

  it("sends alerts ahead of low-match maybe notifications when the daily cap is tight", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(liveRecord(9891, "Random biscuits $3 @ Coles", now - 200), now - 200);
    await repo.saveClassification(9891, okResult("maybe", 0.8, 1, "groceries") as never, now - 190);
    await repo.upsertLiveDeal(
      liveRecord(9892, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 180),
      now - 180,
    );
    await repo.saveClassification(
      9892,
      okResult("alert", 0.9, 4, "electronics") as never,
      now - 170,
    );
    await repo.enqueueNotification(9891, now - 100, null);
    await repo.enqueueNotification(9892, now - 50, null);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxPushesPerDay: 1,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 1, notifications_suppressed: 1 });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9892]);
  });

  it("suppresses pending notifications when the store is muted before delivery", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    const title = "Dyson V15 Vacuum $899 @ Harvey Norman";
    await repo.upsertLiveDeal(liveRecord(9851, title, now - 100), now - 100);
    await repo.saveClassification(
      9851,
      okResult("alert", 0.9, 4, "electronics") as never,
      now - 90,
    );
    await repo.enqueueNotification(9851, now, null);
    await repo.addMute("Harvey Norman", now - 10);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 0, notifications_suppressed: 1 });
    expect(telegram.sentAlerts).toHaveLength(0);
    const row = await db
      .prepare("SELECT status, error FROM notifications WHERE node_id = 9851")
      .first<{ status: string; error: string }>();
    expect(row?.status).toBe("suppressed");
    expect(row?.error).toContain("muted");
  });

  it("does not reuse onboarding verdicts after the learning phase ends", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const endsAt = now - 60;
    const startedAt = endsAt - 14 * 86_400;
    await repo.setKV("learning_started_at", String(startedAt));
    await repo.upsertLiveDeal(
      liveRecord(9861, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10000),
      now - 10000,
    );
    await repo.saveClassification(
      9861,
      okResult("alert", 0.92, 4, "electronics") as never,
      endsAt - 300,
    );
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9862, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "alert",
          confidence: 0.9,
          match: 4,
          category: "electronics",
        }),
      };
    };
    await runCycle(
      env,
      now,
      depsWith(impl, ai, new FakeTelegram(), makeConfig({ learningPhaseDays: 14 })),
    );
    expect(aiCalls).toBe(1);
  });

  it("does not let cached verdicts reset the consecutive classifier error breaker", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    const cachedTitle = "Anker 65W USB-C Charger $29 @ Amazon AU";
    await repo.upsertLiveDeal(liveRecord(9863, cachedTitle, now - 5000), now - 5000);
    await repo.saveClassification(
      9863,
      okResult("ignore", 1, 0, "electronics") as never,
      now - 100,
    );
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [
        rawDeal(9864, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", now - 50),
        rawDeal(9865, cachedTitle, now - 45),
        rawDeal(9866, "LG UltraGear 27-inch Monitor $299 @ Mwave", now - 40),
        rawDeal(9867, "Sony WH-1000XM5 Headphones $399 @ Amazon AU", now - 35),
      ],
    });
    let aiCalls = 0;
    const ai: AiRunner = async () => {
      aiCalls += 1;
      throw new Error("AI down");
    };
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      classifyConcurrency: 1,
      fallbackClassifierModel: "",
    });
    const summary = await runCycle(env, now, depsWith(impl, ai, new FakeTelegram(), config));
    expect(summary).toMatchObject({ classifier_errors: 2, classified: 1 });
    expect(aiCalls).toBe(2);
  });

  it("marks due maybe rechecks disabled when the feature is turned off", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      liveRecord(9871, "Garden hose 30m $20 @ Bunnings", now - 100),
      now - 100,
    );
    await repo.saveClassification(9871, okResult("maybe", 0.8, 2, "home") as never, now - 90);
    await repo.scheduleMaybeRecheck(9871, now - 90, now);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, alwaysAlertAi, new FakeTelegram(), makeConfig({ maybeRecheckSeconds: 0 })),
    );
    expect(summary.maybe_promoted).toBe(0);
    const row = await db
      .prepare("SELECT status FROM maybe_rechecks WHERE node_id = 9871")
      .first<{ status: string }>();
    expect(row?.status).toBe("disabled");
  });

  it("uses first_seen_at when a hot discovery candidate has no posted timestamp", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.upsertLiveDeal(
      {
        nodeId: 9881,
        title: "Retro arcade cabinet $499 @ JB Hi-Fi",
        permalink: "https://www.ozbargain.com.au/node/9881",
        dealType: "Deal",
        action: "Post",
        postedTs: 0,
        author: "",
      },
      now - 30,
    );
    await repo.saveClassification(9881, okResult("ignore", 0.7, 1, "other") as never, now - 20);
    await repo.upsertDealMetadata(
      [
        {
          nodeId: 9881,
          votesUp: 25,
          votesDown: 1,
          commentCount: 3,
          clickCount: 1,
          expiresAt: null,
          expiredFlag: false,
          titleNote: "",
        },
      ],
      now - 20,
    );
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const summary = await runCycle(
      env,
      now,
      depsWith(impl, alwaysAlertAi, telegram, makeConfig({ learningPhaseDays: 0, rssUrl: "" })),
    );
    expect(summary).toMatchObject({ discovery_queued: 1, notifications_sent: 1 });
  });
});

describe("learning phase feedback exit and uncapped alerts", () => {
  it("lets alert notifications bypass the daily cap during learning while capping maybes", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.setKV("learning_started_at", String(now));
    const seeds: Array<[number, string, "alert" | "maybe", number]> = [
      [9911, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", "alert", 4],
      [9912, "LG C4 65-inch OLED TV $1499 @ JB Hi-Fi", "alert", 4],
      [9913, "Garden hose 30m $20 @ Bunnings", "maybe", 3],
      [9914, "Kitchen scale $15 @ Kmart", "maybe", 2],
    ];
    for (const [nodeId, title, verdict, match] of seeds) {
      await repo.upsertLiveDeal(liveRecord(nodeId, title, now - 200), now - 200);
      await repo.saveClassification(
        nodeId,
        okResult(verdict, 0.9, match, "home") as never,
        now - 190,
      );
      await repo.enqueueNotification(nodeId, now - 100, null);
    }
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 7,
      rssUrl: "",
      maxPushesPerDay: 1,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 3, notifications_suppressed: 1 });
    expect(telegram.sentAlerts.map((s) => s.ctx.nodeId)).toEqual([9911, 9912, 9913]);
  });

  it("keeps learning completed even if a reaction is later removed", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.setKV("learning_started_at", String(now - 2 * 86_400));
    for (let i = 0; i < 20; i++) {
      await repo.upsertFeedback(9000 + i, i < 5 ? "like" : "nope", now - 3600 + i);
    }
    const feed1 = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9922, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    const { ai, prompts } = keywordAi();
    await runCycle(
      env,
      now,
      depsWith(feed1.impl, ai, new FakeTelegram(), makeConfig({ learningPhaseDays: 7 })),
    );
    expect(prompts[0]).not.toContain("Onboarding phase");

    const latest = await repo.getLatestFeedbackWithDeal();
    await repo.deleteFeedback(latest!.id, now - 60);

    const feed2 = feedFetch({
      timestamp: now + 10,
      records: [rawDeal(9923, "LG C4 65-inch OLED TV $1499 @ JB Hi-Fi", now + 5)],
    });
    await runCycle(
      env,
      now + 60,
      depsWith(feed2.impl, ai, new FakeTelegram(), makeConfig({ learningPhaseDays: 7 })),
    );
    expect(prompts[1]).not.toContain("Onboarding phase");
  });

  it("ends learning mode after 20 feedback actions with at least 5 likes", async () => {
    const { repo, env } = setup();
    const now = 1_800_000_000;
    await repo.setKV("learning_started_at", String(now - 2 * 86_400));
    for (let i = 0; i < 20; i++) {
      await repo.upsertFeedback(9000 + i, i < 5 ? "like" : "nope", now - 3600 + i);
    }
    const { impl } = feedFetch({
      timestamp: now - 5,
      records: [rawDeal(9921, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now - 10)],
    });
    const { ai, prompts } = keywordAi();
    const telegram = new FakeTelegram();
    const config = makeConfig({ learningPhaseDays: 7 });
    await runCycle(env, now, depsWith(impl, ai, telegram, config));
    expect(prompts[0]).not.toContain("Onboarding phase");
    expect(telegram.texts.filter((t) => t.text.includes("Learning phase complete"))).toHaveLength(
      1,
    );

    const nextFeed = feedFetch({ timestamp: now + 10, records: [] });
    await runCycle(env, now + 60, depsWith(nextFeed.impl, ai, telegram, config));
    expect(telegram.texts.filter((t) => t.text.includes("Learning phase complete"))).toHaveLength(
      1,
    );
  });
});

describe("alert burst handling", () => {
  function seedPendingAlerts(repo: Repo, now: number, count: number): Promise<void> {
    return (async () => {
      for (let i = 0; i < count; i++) {
        const nodeId = 9950 + i;
        await repo.upsertLiveDeal(
          liveRecord(nodeId, `Samsung SSD ${nodeId} $${149 + i} @ Amazon AU`, now - 200),
          now - 200,
        );
        await repo.saveClassification(
          nodeId,
          okResult("alert", 0.9, 4, "electronics") as never,
          now - 190,
        );
        await repo.enqueueNotification(nodeId, now - 100 + i, null);
      }
    })();
  }

  it("sends a header and summarizes overflow notifications during a large burst", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await seedPendingAlerts(repo, now, 6);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxNotifyPerCycle: 2,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 2, notifications_suppressed: 0 });
    expect(telegram.texts.some((t) => t.text.includes("Alert burst — 6 notifications"))).toBe(true);
    expect(telegram.texts.some((t) => t.text.includes("More while you were away"))).toBe(true);
    const grouped = await db
      .prepare("SELECT status, COUNT(*) AS n FROM notifications GROUP BY status ORDER BY status")
      .all<{ status: string; n: number }>();
    expect(grouped.results).toEqual([
      { status: "sent", n: 2 },
      { status: "summarized", n: 4 },
    ]);
  });

  it("batches overflow updates, skips stale overflow and keeps summaries under Telegram limits", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    // 22 alerts: 2 individual + 20 overflow (one stale + 19 summarized).
    for (let i = 0; i < 22; i += 1) {
      const nodeId = 9700 + i;
      const posted = i === 21 ? now - 9_000 : now - 200;
      await repo.upsertLiveDeal(
        {
          nodeId,
          title: `${i === 20 ? '<&"'.repeat(30) : "Samsung SSD"} ${nodeId} $149 @ Amazon AU`,
          permalink: `https://www.ozbargain.com.au/node/${nodeId}?${"a&b".repeat(20)}`,
          dealType: "Deal",
          action: "Post",
          postedTs: posted,
          author: "",
        },
        posted,
      );
      await repo.saveClassification(
        nodeId,
        okResult("alert", 0.9, 4, "electronics") as never,
        now - 190,
      );
      await repo.enqueueNotification(nodeId, now - 100 + i, null);
    }
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      maxNotifyPerCycle: 2,
      maxAlertAgeSeconds: 7200,
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 2, notifications_suppressed: 1 });
    const overflowSummary = telegram.texts.find((t) => t.text.includes("More while you were away"));
    expect(overflowSummary).toBeDefined();
    expect(overflowSummary!.text.length).toBeLessThanOrEqual(4000);
    const grouped = await db
      .prepare("SELECT status, COUNT(*) AS n FROM notifications GROUP BY status ORDER BY status")
      .all<{ status: string; n: number }>();
    expect(grouped.results).toEqual([
      { status: "sent", n: 2 },
      { status: "summarized", n: 19 },
      { status: "suppressed", n: 1 },
    ]);
  });

  it("holds pending notifications while alerts are paused", async () => {
    const { db, repo, env } = setup();
    const now = 1_800_000_000;
    await seedPendingAlerts(repo, now, 2);
    await repo.setKV("alerts_paused_until", String(now + 3600));
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      quietHoursStart: null,
      quietHoursEnd: null,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 0 });
    expect(telegram.sentAlerts).toHaveLength(0);
    const grouped = await db
      .prepare("SELECT status, COUNT(*) AS n FROM notifications GROUP BY status")
      .all<{ status: string; n: number }>();
    expect(grouped.results).toEqual([{ status: "pending", n: 2 }]);
  });

  it("sends a morning header for a quiet-hours backlog", async () => {
    const { repo, env } = setup();
    const now = Date.UTC(2026, 11, 26, 20, 0, 0) / 1000; // 07:00 AEDT
    await seedPendingAlerts(repo, now, 3);
    const { impl } = feedFetch({ timestamp: now - 5, records: [] });
    const telegram = new FakeTelegram();
    const config = makeConfig({
      learningPhaseDays: 0,
      rssUrl: "",
      quietHoursStart: 23,
      quietHoursEnd: 7,
    });
    const summary = await runCycle(env, now, depsWith(impl, alwaysAlertAi, telegram, config));
    expect(summary).toMatchObject({ notifications_sent: 3 });
    expect(telegram.texts[0]?.text).toContain("Good morning — 3 alerts waiting from quiet hours");
  });
});
