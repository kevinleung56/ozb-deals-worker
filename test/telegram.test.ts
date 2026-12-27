import { describe, expect, it } from "vitest";
import { buildAlertPayload, formatAlertHtml } from "../src/telegram";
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
    expect(normal).toContain("View on OzBargain");

    const learning = formatAlertHtml(ctx, { learningMode: true });
    expect(learning).toContain("Onboarding — tap 👍 or 👎 to teach me.");
    expect(learning).toContain("Samsung 990 Pro 2TB SSD");

    const payload = buildAlertPayload(ctx, "12345", { learningMode: true });
    expect(payload.text).toContain("Onboarding");
    expect(payload.chat_id).toBe("12345");
    expect(buildAlertPayload(ctx, "12345").text).not.toContain("Onboarding");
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
    expect(hot).toContain("COMMUNITY HOT · outside your usual picks");
    expect(hot).not.toContain("IGNORE");
  });
});
