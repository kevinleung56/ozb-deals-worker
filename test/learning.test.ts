import { describe, expect, it } from "vitest";
import {
  buildShopperState,
  formatCategoryNotes,
  formatMerchantNotes,
  isLearningMode,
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

describe("isLearningMode", () => {
  const emptyProfile = { about: "", want: [], avoid: [] };
  const noSignals = {
    extraWant: [],
    extraAvoid: [],
    learned: { likedExamples: [], dislikedExamples: [], notes: [] },
    mutedCount: 0,
  };

  it("stays on until any taste signal exists", () => {
    expect(isLearningMode(emptyProfile, noSignals)).toBe(true);
    expect(isLearningMode({ about: "   ", want: [], avoid: [] }, noSignals)).toBe(true);
    expect(isLearningMode(emptyProfile, { ...noSignals, extraWant: ["Monitors"] })).toBe(false);
    expect(isLearningMode(emptyProfile, { ...noSignals, extraAvoid: ["Groceries"] })).toBe(false);
    expect(
      isLearningMode(emptyProfile, {
        ...noSignals,
        learned: { ...noSignals.learned, likedExamples: ["SSD"] },
      }),
    ).toBe(false);
    expect(
      isLearningMode(emptyProfile, {
        ...noSignals,
        learned: { ...noSignals.learned, dislikedExamples: ["Ramen"] },
      }),
    ).toBe(false);
    expect(
      isLearningMode(emptyProfile, {
        ...noSignals,
        learned: { ...noSignals.learned, notes: ["Rejected 2 deals"] },
      }),
    ).toBe(false);
    expect(isLearningMode(emptyProfile, { ...noSignals, mutedCount: 1 })).toBe(false);
  });

  it("turns off for any non-empty base profile", () => {
    expect(isLearningMode({ about: "I like gadgets", want: [], avoid: [] }, noSignals)).toBe(false);
    expect(isLearningMode({ about: "", want: ["Monitors"], avoid: [] }, noSignals)).toBe(false);
    expect(isLearningMode({ about: "", want: [], avoid: ["Groceries"] }, noSignals)).toBe(false);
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
