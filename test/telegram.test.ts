import { describe, expect, it } from "vitest";
import { buildAlertPayload, formatAlertHtml, TelegramClient } from "../src/telegram";
import type { AlertContext } from "../src/types";

const ctx: AlertContext = {
  nodeId: 5001,
  title: "Samsung 990 Pro 2TB SSD $149 @ Amazon AU",
  permalink: "https://www.ozbargain.com.au/node/5001",
  merchant: "Amazon AU",
  verdict: "alert",
  confidence: 0.9,
  category: "electronics",
  matchScore: 3.5,
  postedTs: 1_000_000,
};

describe("alert HTML", () => {
  it("adds the learning-mode hint only when requested", () => {
    const normal = formatAlertHtml(ctx);
    expect(normal).not.toContain("Learning mode");
    expect(normal).not.toContain("View on OzBargain");
    expect(normal).toContain("🔥 Strong match · Excellent fit (3.5/4) · 90% confident");
    expect(normal).toContain("Category: Electronics");

    const learning = formatAlertHtml(ctx, { learningMode: true });
    expect(learning).toContain("Onboarding — tap 👍 or 👎 to teach me");
    expect(learning).toContain("/profile to review · /limit to tune");
    expect(learning).toContain("Samsung 990 Pro 2TB SSD");

    const payload = buildAlertPayload(ctx, "12345", { learningMode: true });
    expect(payload.text).toContain("Onboarding");
    expect(payload.chat_id).toBe("12345");
    expect(buildAlertPayload(ctx, "12345").text).not.toContain("Onboarding");
  });

  it("tapers the onboarding hint after day 1 or 10 reactions", () => {
    expect(
      formatAlertHtml(ctx, { learningMode: true, learningDay: 2, feedbackTotal: 0 }),
    ).not.toContain("Onboarding");
    expect(
      formatAlertHtml(ctx, { learningMode: true, learningDay: 1, feedbackTotal: 10 }),
    ).not.toContain("Onboarding");
    expect(
      formatAlertHtml(ctx, { learningMode: true, learningDay: 1, feedbackTotal: 9 }),
    ).toContain("Onboarding");
  });

  it("includes an escaped one-line reason when present", () => {
    const html = formatAlertHtml({
      ...ctx,
      reason: "Clear match <script> & strong value",
    });
    expect(html).toContain("Why: Clear match &lt;script&gt; &amp; strong value");
    expect(html).not.toContain("<script>");
    expect(formatAlertHtml(ctx)).not.toContain("Why:");
  });

  it("formats community expiry as a relative time", () => {
    const html = formatAlertHtml({
      ...ctx,
      community: {
        votesUp: 12,
        votesDown: 1,
        commentCount: 4,
        expiresAt: Math.floor(Date.now() / 1000) + 2 * 3600 + 600,
        fetchedAt: Math.floor(Date.now() / 1000),
      },
    });
    expect(html).toMatch(/Community: \+12\/-1 votes · 4 comments · expires in 2h/);
  });

  it("omits an AI ignore reason on a community-hot discovery alert", () => {
    const html = formatAlertHtml({
      ...ctx,
      verdict: "ignore",
      reason: "Not a priority category for this shopper.",
      discovery: {
        trigger: "upvotes",
        controversial: false,
        votesUp: 25,
        votesDown: 1,
        commentCount: 5,
        ageSeconds: 600,
      },
    });
    expect(html).toContain("🔥 Community hot");
    expect(html).not.toContain("Why: Not a priority");
  });

  it("renders community-hot discovery labels", () => {
    const hot = formatAlertHtml({
      ...ctx,
      verdict: "ignore",
      discovery: {
        trigger: "upvotes",
        controversial: true,
        votesUp: 24,
        votesDown: 11,
        commentCount: 8,
        ageSeconds: 600,
      },
      community: {
        votesUp: 24,
        votesDown: 11,
        commentCount: 8,
        expiresAt: null,
        fetchedAt: 1_000_000,
      },
    });
    expect(hot).toContain("🔥 Community hot · controversial — +24/-11 votes in 10 min, 8 comments");
    expect(hot).toContain("Community: +24/-11 votes · 8 comments");
    expect(hot).not.toContain("IGNORE");
    expect(hot).not.toContain("COMMUNITY HOT");
  });
});

describe("photo alerts", () => {
  function mockTelegramApi(responses: Array<() => Response>) {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = discoverFetch(async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      const next = responses.shift();
      if (!next) throw new Error("unexpected Telegram call");
      return next();
    });
    return { calls, client: new TelegramClient("123:token", { fetchImpl }) };
  }
  function discoverFetch(impl: typeof fetch): typeof fetch {
    return impl;
  }
  const ok =
    (id = 1) =>
    () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

  it("sends a photo with an HTML caption when an image URL is present", async () => {
    const { calls, client } = mockTelegramApi([ok(9)]);
    const photoCtx = { ...ctx, imageUrl: "https://files.ozbargain.com.au/n/1.jpg" };
    const id = await client.sendAlert(photoCtx, "12345");
    expect(id).toBe(9);
    expect(calls[0].url).toContain("/sendPhoto");
    expect(calls[0].body).toMatchObject({
      chat_id: "12345",
      photo: photoCtx.imageUrl,
      parse_mode: "HTML",
      caption: expect.stringContaining("<b>Samsung"),
    });
  });

  it("falls back to a text alert when sendPhoto fails", async () => {
    const { calls, client } = mockTelegramApi([
      () =>
        new Response(JSON.stringify({ ok: false, description: "wrong type of the web page" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ok(10),
    ]);
    const photoCtx = { ...ctx, imageUrl: "https://files.ozbargain.com.au/n/broken.jpg" };
    const id = await client.sendAlert(photoCtx, "12345");
    expect(id).toBe(10);
    expect(calls.map((c) => c.url.split("/").pop())).toEqual(["sendPhoto", "sendMessage"]);
  });

  it("edits a photo alert caption after feedback", async () => {
    const { calls, client } = mockTelegramApi([ok()]);
    const photoCtx = { ...ctx, imageUrl: "https://files.ozbargain.com.au/n/1.jpg" };
    await client.editAlertText("12345", 77, photoCtx, "\n\n<b>Recorded</b>");
    expect(calls[0].url).toContain("/editMessageCaption");
    expect(calls[0].body).toMatchObject({ message_id: 77 });
  });
});
