import { describe, expect, it } from "vitest";
import {
  buildShopperState,
  formatCategoryNotes,
  formatMerchantNotes,
  learningPhaseInfo,
  learningPushEligible,
} from "../src/learning";

describe("learned notes", () => {
  it("turns repeated negative merchant feedback into notes", () => {
    expect(
      formatMerchantNotes([
        { merchant: "Harvey Norman", n: 3, likes: 0 },
        { merchant: "Amazon AU", n: 2, likes: 1 },
        { merchant: "Kogan", n: 1, likes: 0 },
      ]),
    ).toEqual(["Rejected 3 deals from Harvey Norman and liked none in the last 30 days."]);
  });

  it("formats negative and positive category notes with a cap", () => {
    const stats = [
      { category: "groceries", n: 4, likes: 0 },
      { category: "home", n: 0, likes: 0 },
      { category: "electronics", n: 3, likes: 3 },
      { category: "gaming", n: 4, likes: 1 },
      { category: "travel", n: 2, likes: 2 },
      { category: "finance", n: 5, likes: 0 },
    ];
    expect(formatCategoryNotes(stats, 2)).toEqual([
      "Rejected 4 groceries deals and liked none in the last 30 days.",
      "Liked 3 of 3 recent electronics deals.",
    ]);
    // A single like in four is not a positive note and not a negative note (likes > 0).
    expect(formatCategoryNotes([stats[3]])).toEqual([]);
  });
});

describe("learning phase", () => {
  const start = 1_800_000_000;
  const DAY = 86_400;

  it("starts day 1 at startedAt and ends after the configured days", () => {
    expect(learningPhaseInfo(start, 14, start)).toEqual({
      active: true,
      startedAt: start,
      endsAt: start + 14 * DAY,
      day: 1,
      feedbackTotal: 0,
      feedbackLikes: 0,
      exitReason: null,
    });
    expect(learningPhaseInfo(start, 14, start + 13 * DAY)).toMatchObject({ active: true, day: 14 });
    expect(learningPhaseInfo(start, 14, start + 14 * DAY)).toEqual({
      active: false,
      startedAt: start,
      endsAt: start + 14 * DAY,
      day: 14,
      feedbackTotal: 0,
      feedbackLikes: 0,
      exitReason: "time",
    });
  });

  it("ends early after enough feedback with enough likes, else waits for the time limit", () => {
    expect(learningPhaseInfo(start, 7, start + 2 * DAY, { total: 20, likes: 5 })).toMatchObject({
      active: false,
      exitReason: "feedback",
    });
    expect(learningPhaseInfo(start, 7, start + 2 * DAY, { total: 20, likes: 4 })).toMatchObject({
      active: true,
      exitReason: null,
    });
    expect(learningPhaseInfo(start, 7, start + 2 * DAY, { total: 19, likes: 18 })).toMatchObject({
      active: true,
      exitReason: null,
    });
    expect(learningPhaseInfo(start, 7, start + 7 * DAY, { total: 3, likes: 1 })).toMatchObject({
      active: false,
      exitReason: "time",
    });
  });

  it("is inactive when disabled or not started", () => {
    expect(learningPhaseInfo(start, 0, start)).toMatchObject({ active: false });
    expect(learningPhaseInfo(null, 14, start)).toEqual({
      active: false,
      startedAt: null,
      endsAt: null,
      day: 0,
      feedbackTotal: 0,
      feedbackLikes: 0,
      exitReason: null,
    });
  });

  it("queues maybe generously and alerts at the confidence threshold", () => {
    expect(learningPushEligible({ verdict: "maybe", confidence: 0.2 }, 0.6)).toBe(true);
    expect(learningPushEligible({ verdict: "alert", confidence: 0.6 }, 0.6)).toBe(true);
    expect(learningPushEligible({ verdict: "alert", confidence: 0.59 }, 0.6)).toBe(false);
    expect(learningPushEligible({ verdict: "ignore", confidence: 1 }, 0.6)).toBe(false);
  });
});

describe("buildShopperState", () => {
  const profile = {
    about: "I like  tech\nand tools.",
    want: ["Monitors", "SSDs"],
    avoid: ["Groceries"],
  };

  it("merges base profile with added preferences and learned context", () => {
    const state = buildShopperState({
      profile,
      extraWant: ["monitors", "Coffee gear"],
      extraAvoid: ["Mobile games"],
      learned: {
        likedExamples: ["Dell 27-inch 4K monitor $399", "Samsung SSD $149"],
        dislikedExamples: ["Ottogi Ramen $4"],
        notes: ["Rejected 2 groceries deals and liked none in the last 30 days."],
      },
    });
    expect(state).toContain("About: I like tech and tools.");
    expect(state).toContain("Wants: Monitors; SSDs; Coffee gear");
    expect(state).toContain("Avoids: Groceries; Mobile games");
    expect(state).toContain(
      "Liked deals (most recent first): Dell 27-inch 4K monitor $399 | Samsung SSD $149",
    );
    expect(state).toContain("Rejected deals (most recent first): Ottogi Ramen $4");
    expect(state).toContain("Learned notes: Rejected 2 groceries deals");
  });

  it("works with an empty profile and no learned context", () => {
    expect(buildShopperState({ profile: { about: "", want: [], avoid: [] } })).toBe("");
    const onlyAbout = buildShopperState({
      profile: { about: "  Bargains  ", want: [], avoid: [] },
    });
    expect(onlyAbout).toBe("About: Bargains");
  });

  it("caps counts and lengths so prompts stay small", () => {
    const many = Array.from({ length: 40 }, (_, i) => `want item ${i} ${"x".repeat(300)}`);
    const longExamples = Array.from(
      { length: 20 },
      (_, i) => `Example deal ${i} ${"y".repeat(500)}`,
    );
    const state = buildShopperState({
      profile: { about: "a".repeat(2000), want: many, avoid: many },
      learned: {
        likedExamples: longExamples,
        dislikedExamples: longExamples,
        notes: Array.from({ length: 10 }, (_, i) => `note ${i} ${"z".repeat(500)}`),
      },
    });
    expect(state.length).toBeLessThanOrEqual(4000);
    expect(state).toContain("About: ");
    expect(state).toContain("Wants: ");
    expect(state).toContain("Avoids: ");
    expect(state).toContain("Liked deals (most recent first): ");
    expect(state).toContain("Rejected deals (most recent first): ");
    expect(state).toContain("Learned notes: ");
    expect(state).toContain("Example deal 0");
    expect(state).not.toContain("Example deal 9");
    expect(state.split("Wants: ")[1].split("\n")[0].length).toBeLessThanOrEqual(950);
    expect(state.split("Learned notes: ")[1].length).toBeLessThanOrEqual(550);
  });
});
