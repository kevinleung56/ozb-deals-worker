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
    expect(learning).toContain("Learning mode — tap 👍 or 👎 to teach me.");
    expect(learning).toContain("Samsung 990 Pro 2TB SSD");

    const payload = buildAlertPayload(ctx, "12345", { learningMode: true });
    expect(payload.text).toContain("Learning mode");
    expect(payload.chat_id).toBe("12345");
    expect(buildAlertPayload(ctx, "12345").text).not.toContain("Learning mode");
  });
});
