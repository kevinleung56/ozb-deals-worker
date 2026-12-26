/** Community-hot discovery lane: pure trigger evaluation and alert labelling. */
import type { DiscoveryInfo, DiscoveryTrigger } from "./types";

export interface DiscoveryThresholds {
  windowSeconds: number;
  fastSeconds: number;
  minUpvotes: number;
  fastNetVotes: number;
  slowNetVotes: number;
  commentNetVotes: number;
  minComments: number;
  controversialRatio: number;
}

export interface HotDealInput {
  postedTs: number;
  votesUp: number;
  votesDown: number;
  commentCount: number;
  now: number;
}

export function evaluateHotDeal(
  input: HotDealInput,
  t: DiscoveryThresholds,
): DiscoveryInfo | null {
  const ageSeconds = Math.max(0, input.now - input.postedTs);
  if (ageSeconds > t.windowSeconds) return null;

  const net = input.votesUp - input.votesDown;
  let trigger: DiscoveryTrigger | null = null;
  if (input.votesUp >= t.minUpvotes) {
    trigger = "upvotes";
  } else if (ageSeconds <= t.fastSeconds && net >= t.fastNetVotes) {
    trigger = "net_fast";
  } else if (net >= t.slowNetVotes) {
    trigger = "net_slow";
  } else if (
    ageSeconds <= t.fastSeconds &&
    net >= t.commentNetVotes &&
    input.commentCount >= t.minComments
  ) {
    trigger = "discussion";
  }
  if (!trigger) return null;

  const controversial =
    input.votesUp > 0 && input.votesDown >= t.controversialRatio * input.votesUp;
  return {
    trigger,
    controversial,
    votesUp: input.votesUp,
    votesDown: input.votesDown,
    commentCount: input.commentCount,
    ageSeconds,
  };
}

export function discoveryLine(info: DiscoveryInfo): string {
  const minutes = Math.max(1, Math.round(info.ageSeconds / 60));
  const label = info.controversial ? "Community hot · controversial" : "Community hot";
  return `🔥 ${label} — +${info.votesUp}/-${info.votesDown} votes in ${minutes} min, ${info.commentCount} comments`;
}
