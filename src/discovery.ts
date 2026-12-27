/** Community-hot discovery lane: pure trigger evaluation, alert labelling and queueing. */
import type { AppConfig } from "./config";
import { findDuplicateAlert, type AlertRef } from "./dedupe";
import { priceGateAllows } from "./price-gate";
import { priceCents, productKey } from "./pricing";
import type { Logger } from "./pipeline";
import type { ProductPrice, Repo } from "./repo";
import type { CycleSummary, DiscoveryInfo, DiscoveryTrigger } from "./types";
import { extractMerchant, merchantKey } from "./util";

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

export function evaluateHotDeal(input: HotDealInput, t: DiscoveryThresholds): DiscoveryInfo | null {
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

export function discoveryThresholdsFromConfig(config: AppConfig): DiscoveryThresholds {
  return {
    windowSeconds: config.hotWindowSeconds,
    fastSeconds: config.hotFastSeconds,
    minUpvotes: config.hotMinUpvotes,
    fastNetVotes: config.hotFastNetVotes,
    slowNetVotes: config.hotSlowNetVotes,
    commentNetVotes: config.hotCommentNetVotes,
    minComments: config.hotMinComments,
    controversialRatio: config.hotControversialRatio,
  };
}

export async function processDiscoveryLane(
  repo: Repo,
  config: AppConfig,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  if (config.hotWindowSeconds <= 0) return;
  const minNetVotes = Math.min(
    config.hotFastNetVotes,
    config.hotSlowNetVotes,
    config.hotCommentNetVotes,
  );
  const candidates = await repo.hotDiscoveryCandidates(
    now,
    config.hotWindowSeconds,
    config.metaMaxAgeSeconds,
    config.hotMinUpvotes,
    minNetVotes,
    50,
  );
  if (candidates.length === 0) return;

  const thresholds = discoveryThresholdsFromConfig(config);
  const hot: Array<{
    candidate: (typeof candidates)[number];
    info: DiscoveryInfo;
    merchant: string;
  }> = [];
  for (const candidate of candidates) {
    const info = evaluateHotDeal(
      {
        postedTs: candidate.postedTs,
        votesUp: candidate.votesUp,
        votesDown: candidate.votesDown,
        commentCount: candidate.commentCount,
        now,
      },
      thresholds,
    );
    if (!info) continue;
    const merchant = (candidate.merchant || extractMerchant(candidate.title)).trim();
    hot.push({ candidate, info, merchant });
  }
  if (hot.length === 0) return;

  const mutes = new Set((await repo.listMutes(now)).map((mute) => mute.merchant_key));
  let refs: AlertRef[] | null = null;
  let prices: Map<string, ProductPrice> | null = null;

  for (const { candidate, info, merchant } of hot) {
    if (merchant && mutes.has(merchantKey(merchant))) continue;
    if (candidate.postedTs !== null && now - candidate.postedTs > config.maxAlertAgeSeconds) {
      continue;
    }
    if (config.dryRun) {
      log("info", "dry run: would queue community hot deal", {
        node_id: candidate.nodeId,
        trigger: info.trigger,
        votes_up: info.votesUp,
        votes_down: info.votesDown,
        comments: info.commentCount,
      });
      continue;
    }
    if (refs === null) {
      refs =
        config.duplicateWindowHours > 0
          ? await repo.loadRecentAlerts(now - config.duplicateWindowHours * 3600)
          : [];
    }
    const duplicate = findDuplicateAlert(
      { nodeId: candidate.nodeId, title: candidate.title, merchant },
      refs,
    );
    if (duplicate) {
      await repo.suppressDiscoveryNotification(
        candidate.nodeId,
        now,
        `hot discovery: near-duplicate of #${duplicate.nodeId}`,
      );
      log("info", "hot discovery suppressed: duplicate", {
        node_id: candidate.nodeId,
        duplicate_of: duplicate.nodeId,
      });
      continue;
    }

    const key = productKey(candidate.title);
    const price = priceCents(candidate.title);
    let previous: ProductPrice | undefined;
    if (config.priceHistoryDays > 0 && key && price !== null) {
      if (prices === null) {
        const keys = [
          ...new Set(
            hot.map((item) => productKey(item.candidate.title)).filter(Boolean) as string[],
          ),
        ];
        prices = await repo.loadProductPrices(keys);
      }
      const recorded = prices.get(key);
      // classifyPending records each deal's own observation before this lane
      // runs. If this deal is now the recorded best, its prior baseline was the
      // previous best (or null for a genuine first sighting).
      if (recorded) {
        if (recorded.bestSeenNodeId === candidate.nodeId) {
          if (recorded.previousBestPriceCents !== null && recorded.previousBestNodeId !== null) {
            previous = {
              ...recorded,
              bestSeenPriceCents: recorded.previousBestPriceCents,
              bestSeenNodeId: recorded.previousBestNodeId,
            };
          }
        } else {
          previous = recorded;
        }
      }
      if (previous && !priceGateAllows(price, previous.bestSeenPriceCents)) {
        await repo.suppressDiscoveryNotification(
          candidate.nodeId,
          now,
          `hot discovery: not a new low: best seen $${(previous.bestSeenPriceCents / 100).toFixed(2)} (#${previous.bestSeenNodeId})`,
        );
        log("info", "hot discovery suppressed: price gate", {
          node_id: candidate.nodeId,
          best_seen_price_cents: previous.bestSeenPriceCents,
        });
        continue;
      }
    }

    const contextJson = JSON.stringify({
      community: {
        votesUp: candidate.votesUp,
        votesDown: candidate.votesDown,
        commentCount: candidate.commentCount,
        expiresAt: candidate.expiresAt,
        fetchedAt: candidate.fetchedAt,
      },
      priceCents: price,
      previousBestPriceCents: previous?.bestSeenPriceCents ?? null,
      previousBestNodeId: previous?.bestSeenNodeId ?? null,
      discovery: info,
      imageUrl: candidate.imageUrl ?? null,
    });
    const queued = await repo.queueDiscoveryNotification(candidate.nodeId, now, contextJson);
    if (queued) {
      refs.push({ nodeId: candidate.nodeId, title: candidate.title, merchant });
      summary.discovery_queued += 1;
      log("info", "community hot deal queued", {
        node_id: candidate.nodeId,
        trigger: info.trigger,
        controversial: info.controversial,
        votes_up: info.votesUp,
        votes_down: info.votesDown,
        comments: info.commentCount,
        title: candidate.title.slice(0, 120),
      });
    }
  }
}
