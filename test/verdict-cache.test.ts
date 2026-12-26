import { describe, expect, it } from "vitest";
import type { CachedVerdict } from "../src/repo";
import { findCachedVerdict } from "../src/verdict-cache";

function cached(
  nodeId: number,
  title: string,
  merchant: string,
  verdict: "alert" | "maybe" | "ignore" = "alert",
): CachedVerdict {
  return {
    nodeId,
    title,
    merchant,
    classifiedAt: 1_800_000_000,
    result: {
      verdict,
      confidence: 0.9,
      matchScore: 4,
      category: "electronics",
      model: "test",
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      raw: {},
    },
  };
}

describe("findCachedVerdict", () => {
  it("matches a near-identical title from the same store", () => {
    const entries = [cached(1, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", "Amazon AU")];
    const hit = findCachedVerdict(
      "Samsung 990 Pro 2TB SSD $149.50 delivered @ Amazon AU",
      "Amazon AU",
      entries,
    );
    expect(hit?.nodeId).toBe(1);
  });

  it("rejects a different store or unrelated title", () => {
    const entries = [cached(1, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", "Amazon AU")];
    expect(
      findCachedVerdict("Samsung 990 Pro 2TB SSD $149 @ JB Hi-Fi", "JB Hi-Fi", entries),
    ).toBeNull();
    expect(findCachedVerdict("Espresso grinder $199 @ Amazon AU", "Amazon AU", entries)).toBeNull();
  });

  it("rejects a materially cheaper repost (price drop needs a fresh verdict)", () => {
    const entries = [cached(1, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU", "Amazon AU")];
    expect(
      findCachedVerdict("Samsung 990 Pro 2TB SSD $139 @ Amazon AU", "Amazon AU", entries),
    ).toBeNull();
    expect(
      findCachedVerdict("Samsung 990 Pro 2TB SSD $155 @ Amazon AU", "Amazon AU", entries)?.nodeId,
    ).toBe(1);
  });
});
