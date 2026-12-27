import { afterEach, describe, expect, it, vi } from "vitest";
import { Repo } from "../src/repo";
import { maybeSendSummaries } from "../src/summary";
import type { Env } from "../src/types";
import { makeConfig, MemoryD1 } from "./helpers";

async function seedDeal(
  repo: Repo,
  nodeId: number,
  title: string,
  now: number,
  opts: {
    verdict?: "alert" | "maybe" | "ignore";
    sentAt?: number;
    signal?: "like" | "nope" | "mute";
  } = {},
) {
  await repo.upsertLiveDeal(
    {
      nodeId,
      title,
      permalink: `https://www.ozbargain.com.au/node/${nodeId}`,
      dealType: "Deal",
      action: "Post",
      postedTs: now - 3600,
      author: "",
    },
    now - 3600,
  );
  const verdict = opts.verdict ?? "alert";
  await repo.saveClassification(
    nodeId,
    {
      verdict,
      confidence: 0.9,
      matchScore: verdict === "alert" ? 4 : 1,
      category: "electronics",
      model: "test-model",
      latencyMs: 100,
      inputTokens: 100,
      outputTokens: 20,
      raw: {},
    },
    now - 3500,
  );
  if (opts.sentAt !== undefined) {
    await repo.enqueueNotification(nodeId, opts.sentAt - 100);
    await repo.markNotificationSent(nodeId, opts.sentAt, 500 + nodeId);
  }
  if (opts.signal) await repo.upsertFeedback(nodeId, opts.signal, now - 2500);
}

function mockTelegram() {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scheduled summaries", () => {
  it("sends one daily digest at the configured local hour and skips repeats", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 21, 0, 0) / 1000; // 08:00 AEDT on 2026-12-26
    await seedDeal(repo, 9501, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", now, {
      sentAt: now - 3000,
      signal: "like",
    });
    await seedDeal(repo, 9502, "Generic biscuits", now, { verdict: "ignore" });

    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    const env = { DB: db.asD1() } as unknown as Env;

    expect(await maybeSendSummaries(env, config, now)).toEqual(["daily"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bot123:test-token/sendMessage");
    const body = JSON.parse(String(init.body)) as {
      chat_id: string;
      text: string;
      parse_mode?: string;
      reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(body.chat_id).toBe("12345");
    expect(body.parse_mode).toBe("HTML");
    expect(body.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      "menu:profile",
      "menu:stats",
      "menu:mutes",
      "menu:limit",
    ]);
    expect(body.text).toContain("daily digest — 2026-12-26");
    expect(body.text).toContain("New deals: 2 · Alerts sent: 1");
    expect(body.text).toContain("Verdicts: alert 1 · maybe 0 · ignore 1");
    expect(body.text).toContain(
      '• <a href="https://www.ozbargain.com.au/node/9501">Samsung 990 Pro 2TB SSD $149 @ Amazon AU</a>',
    );
    expect(body.text).toContain("Feedback: 👍 1 · 👎 0 · 🔕 0");

    expect(await maybeSendSummaries(env, config, now + 60)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips a daily digest with no activity and marks the day handled", async () => {
    const db = new MemoryD1();
    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    const env = { DB: db.asD1() } as unknown as Env;

    expect(await maybeSendSummaries(env, config, Date.UTC(2026, 11, 25, 21, 0, 0) / 1000)).toEqual(
      [],
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await new Repo(db.asD1()).getKV("digest_sent_date")).toBe("2026-12-26");
  });

  it("sends the weekly summary on the configured weekday and hour", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 27, 22, 0, 0) / 1000; // Monday 09:00 AEDT on 2026-12-28
    const earlier = now - 2 * 86400;
    await seedDeal(repo, 9601, "Dell 27-inch 4K Monitor $399 @ JB Hi-Fi", earlier, {
      sentAt: earlier + 100,
      signal: "like",
    });

    const fetchMock = mockTelegram();
    const config = makeConfig({ digestHour: null, weeklySummaryWeekday: 1, weeklySummaryHour: 9 });
    const env = { DB: db.asD1() } as unknown as Env;

    expect(await maybeSendSummaries(env, config, now)).toEqual(["weekly"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { text: string };
    expect(body.text).toContain("weekly summary — 2026-12-21 → 2026-12-28");
    expect(body.text).toContain("New deals: 1 · Alerts sent: 1");
    expect(body.text).toContain(
      '• <a href="https://www.ozbargain.com.au/node/9601">Dell 27-inch 4K Monitor $399 @ JB Hi-Fi</a>',
    );

    expect(await maybeSendSummaries(env, config, now + 60)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps long escaped digest HTML under Telegram limits without cutting tags", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 21, 0, 0) / 1000;
    for (let i = 0; i < 8; i++) {
      const nodeId = 9800 + i;
      const title = `${'<&"'.repeat(30)} $${10 + i} @ Store`;
      await repo.upsertLiveDeal(
        {
          nodeId,
          title,
          permalink: `https://www.ozbargain.com.au/node/${nodeId}?${"a&b".repeat(40)}`,
          dealType: "Deal",
          action: "Post",
          postedTs: now - 3600,
          author: "",
        },
        now - 3600,
      );
      await repo.saveClassification(
        nodeId,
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
      await repo.enqueueNotification(nodeId, now - 3000);
      await repo.markNotificationSent(nodeId, now - 2900, 500 + nodeId);
    }
    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    await maybeSendSummaries({ DB: db.asD1() } as unknown as Env, config, now);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { text: string };
    expect(body.text.length).toBeLessThanOrEqual(4000);
    expect(body.text).toContain("Feedback:");
    expect((body.text.match(/<a href=/g) ?? []).length).toBe(
      (body.text.match(/<\/a>/g) ?? []).length,
    );
  });

  it("reports how many notifications the daily cap suppressed", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 21, 0, 0) / 1000;
    await repo.upsertLiveDeal(
      {
        nodeId: 9751,
        title: "Samsung SSD $149 @ Amazon AU",
        permalink: "https://www.ozbargain.com.au/node/9751",
        dealType: "Deal",
        action: "Post",
        postedTs: now - 3600,
        author: "",
      },
      now - 3600,
    );
    await repo.suppressDiscoveryNotification(9751, now - 600, "daily push cap reached");
    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    await maybeSendSummaries({ DB: db.asD1() } as unknown as Env, config, now);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { text: string };
    expect(body.text).toContain("Suppressed by daily cap: 1");
  });

  it("shows active learning-phase progress in the digest", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 21, 0, 0) / 1000;
    await repo.setKV("learning_started_at", String(now - 2 * 86_400));
    await seedDeal(repo, 9752, "Samsung SSD $149 @ Amazon AU", now, { sentAt: now - 600 });
    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      learningPhaseDays: 7,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    await maybeSendSummaries({ DB: db.asD1() } as unknown as Env, config, now);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { text: string };
    expect(body.text).toContain("Learning phase: day 3 of 7");
    expect(body.text).toContain("feedback 0/20 · likes 0/5 · /profile");
  });

  it("escapes deal titles and links in digest HTML", async () => {
    const db = new MemoryD1();
    const repo = new Repo(db.asD1());
    const now = Date.UTC(2026, 11, 25, 21, 0, 0) / 1000;
    await seedDeal(repo, 9701, `<script>alert("x")</script> & "Deal" $10 @ Store`, now, {
      sentAt: now - 3000,
    });
    const fetchMock = mockTelegram();
    const config = makeConfig({
      digestHour: 8,
      weeklySummaryWeekday: null,
      weeklySummaryHour: null,
    });
    await maybeSendSummaries({ DB: db.asD1() } as unknown as Env, config, now);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { text: string; parse_mode?: string };
    expect(body.parse_mode).toBe("HTML");
    expect(body.text).toContain(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &quot;Deal&quot; $10 @ Store",
    );
    expect(body.text).not.toContain("<script>");
  });
});
