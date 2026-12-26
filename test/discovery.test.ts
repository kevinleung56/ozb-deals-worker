import { describe, expect, it } from "vitest";
import {
  discoveryLine,
  evaluateHotDeal,
  type DiscoveryThresholds,
  type HotDealInput,
} from "../src/discovery";

const T: DiscoveryThresholds = {
  windowSeconds: 3600,
  fastSeconds: 1800,
  minUpvotes: 20,
  fastNetVotes: 10,
  slowNetVotes: 15,
  commentNetVotes: 6,
  minComments: 10,
  controversialRatio: 0.4,
};

const POSTED = 1_800_000_000;

function input(partial: Partial<HotDealInput> & { votesUp: number }): HotDealInput {
  return {
    postedTs: POSTED,
    votesDown: 0,
    commentCount: 0,
    now: POSTED + 600,
    ...partial,
  };
}

describe("evaluateHotDeal", () => {
  it("pushes 20 raw upvotes in the window even with heavy downvotes", () => {
    const info = evaluateHotDeal(input({ votesUp: 24, votesDown: 11, commentCount: 8 }), T);
    expect(info).toEqual({
      trigger: "upvotes",
      controversial: true,
      votesUp: 24,
      votesDown: 11,
      commentCount: 8,
      ageSeconds: 600,
    });
  });

  it("does not mark raw upvotes controversial below the ratio", () => {
    expect(evaluateHotDeal(input({ votesUp: 20, votesDown: 7 }), T)).toMatchObject({
      trigger: "upvotes",
      controversial: false,
    });
    expect(evaluateHotDeal(input({ votesUp: 20, votesDown: 8 }), T)).toMatchObject({
      trigger: "upvotes",
      controversial: true,
    });
  });

  it("triggers on fast net votes inside 30 minutes", () => {
    expect(
      evaluateHotDeal(input({ votesUp: 12, votesDown: 2, now: POSTED + 1500 }), T)?.trigger,
    ).toBe("net_fast");
    expect(
      evaluateHotDeal(input({ votesUp: 12, votesDown: 2, now: POSTED + 1800 }), T)?.trigger,
    ).toBe("net_fast");
  });

  it("triggers on slower net votes inside the full window", () => {
    expect(
      evaluateHotDeal(input({ votesUp: 17, votesDown: 1, now: POSTED + 2400 }), T)?.trigger,
    ).toBe("net_slow");
    // Net 10 at 31 min is neither fast (outside 30 min) nor slow (below 15).
    expect(
      evaluateHotDeal(input({ votesUp: 12, votesDown: 2, now: POSTED + 1860 }), T),
    ).toBeNull();
  });

  it("lets comments support a positive net vote count but never trigger alone", () => {
    expect(
      evaluateHotDeal(
        input({ votesUp: 9, votesDown: 1, commentCount: 10, now: POSTED + 1200 }),
        T,
      )?.trigger,
    ).toBe("discussion");
    // Heavy comments with net below 6 do not trigger.
    expect(
      evaluateHotDeal(input({ votesUp: 5, commentCount: 50, now: POSTED + 600 }), T),
    ).toBeNull();
    // Enough net for discussion but not enough comments.
    expect(
      evaluateHotDeal(input({ votesUp: 9, votesDown: 1, commentCount: 9, now: POSTED + 600 }), T),
    ).toBeNull();
  });

  it("subtracts downvotes in net rules and returns null for negative or weak signals", () => {
    expect(
      evaluateHotDeal(input({ votesUp: 12, votesDown: 5, now: POSTED + 600 }), T),
    ).toBeNull();
    expect(
      evaluateHotDeal(input({ votesUp: 3, votesDown: 9, commentCount: 30 }), T),
    ).toBeNull();
    expect(evaluateHotDeal(input({ votesUp: 0, votesDown: 0 }), T)).toBeNull();
  });

  it("returns null once the deal is outside the window", () => {
    expect(evaluateHotDeal(input({ votesUp: 30, now: POSTED + 3601 }), T)).toBeNull();
    expect(evaluateHotDeal(input({ votesUp: 30, now: POSTED + 3600 }), T)?.trigger).toBe(
      "upvotes",
    );
    // Age is clamped at zero for slightly clock-skewed posts.
    expect(evaluateHotDeal(input({ votesUp: 30, now: POSTED - 5 }), T)?.ageSeconds).toBe(0);
  });
});

describe("discoveryLine", () => {
  it("formats a normal hot label with votes, minutes and comments", () => {
    expect(
      discoveryLine({
        trigger: "net_fast",
        controversial: false,
        votesUp: 24,
        votesDown: 3,
        commentCount: 8,
        ageSeconds: 600,
      }),
    ).toBe("🔥 Community hot — +24/-3 votes in 10 min, 8 comments");
  });

  it("labels controversial deals and rounds sub-minute ages up to 1", () => {
    expect(
      discoveryLine({
        trigger: "upvotes",
        controversial: true,
        votesUp: 24,
        votesDown: 11,
        commentCount: 4,
        ageSeconds: 20,
      }),
    ).toBe("🔥 Community hot · controversial — +24/-11 votes in 1 min, 4 comments");
  });
});
