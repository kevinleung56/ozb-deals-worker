/** Delayed community second-pass for `maybe` verdicts. */
import type { AppConfig } from "./config";
import { findDuplicateAlert, type AlertRef } from "./dedupe";
import type { Logger } from "./pipeline";
import { priceGateAllows } from "./price-gate";
import { Repo, type ProductPrice } from "./repo";
import type { CycleSummary } from "./types";
import { extractMerchant, merchantKey } from "./util";

export async function processMaybeRechecks(
  repo: Repo,
  config: AppConfig,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  if (config.maybeRecheckSeconds <= 0) {
    const due = await repo.dueMaybeRechecks(now, 50);
    for (const item of due) await repo.markMaybeRecheck(item.nodeId, "disabled");
    if (due.length > 0) log("info", "disabled due maybe rechecks", { count: due.length });
    return;
  }
  if (config.dryRun) {
    log("info", "dry run: skipping maybe rechecks");
    return;
  }
  const due = await repo.dueMaybeRechecks(now, 5);
  if (due.length === 0) return;
  const mutedKeys = new Set((await repo.listMutes(now)).map((mute) => mute.merchant_key));
  const priceKeys = [
    ...new Set(due.map((item) => item.productKey).filter((key): key is string => Boolean(key))),
  ];
  const prices: Map<string, ProductPrice> =
    priceKeys.length > 0 ? await repo.loadProductPrices(priceKeys) : new Map();
  let refs: AlertRef[] | null = null;
  for (const item of due) {
    if (item.expired || (item.expiresAt !== null && item.expiresAt <= now)) {
      await repo.markMaybeRecheck(item.nodeId, "expired");
      continue;
    }
    if (item.postedTs !== null && now - item.postedTs > config.maxAlertAgeSeconds) {
      await repo.markMaybeRecheck(item.nodeId, "stale");
      continue;
    }
    const merchant = (item.merchant || extractMerchant(item.title)).trim();
    if (merchant && mutedKeys.has(merchantKey(merchant))) {
      await repo.markMaybeRecheck(item.nodeId, "muted");
      continue;
    }
    const fresh = item.fetchedAt !== null && now - item.fetchedAt <= config.metaMaxAgeSeconds;
    if (!fresh) {
      if (item.attempts < 1) {
        await repo.retryMaybeRecheck(item.nodeId, item.attempts + 1, now + 600);
      } else {
        await repo.markMaybeRecheck(item.nodeId, "no_meta");
      }
      continue;
    }
    let baselinePrice = item.previousBestPriceCents;
    let baselineNodeId = item.previousBestNodeId;
    if (item.productKey) {
      const recorded = prices.get(item.productKey);
      if (recorded) {
        if (recorded.bestSeenNodeId !== item.nodeId) {
          baselinePrice = recorded.bestSeenPriceCents;
          baselineNodeId = recorded.bestSeenNodeId;
        } else {
          baselinePrice = recorded.previousBestPriceCents ?? item.previousBestPriceCents;
          baselineNodeId = recorded.previousBestNodeId ?? item.previousBestNodeId;
        }
      }
    }
    if (
      item.productKey &&
      item.priceCents !== null &&
      baselinePrice !== null &&
      !priceGateAllows(item.priceCents, baselinePrice)
    ) {
      await repo.markMaybeRecheck(item.nodeId, "price_gated");
      continue;
    }
    const score = item.votesUp - item.votesDown;
    if (!(item.votesUp >= 5 && score >= 5 && item.votesUp > item.votesDown)) {
      await repo.markMaybeRecheck(item.nodeId, "not_promoted");
      continue;
    }
    if (refs === null) {
      refs =
        config.duplicateWindowHours > 0
          ? await repo.loadRecentAlerts(now - config.duplicateWindowHours * 3600)
          : [];
    }
    const duplicate = findDuplicateAlert(
      { nodeId: item.nodeId, title: item.title, merchant },
      refs,
    );
    if (duplicate) {
      await repo.markMaybeRecheck(item.nodeId, "duplicate");
      continue;
    }
    const contextJson = JSON.stringify({
      community: {
        votesUp: item.votesUp,
        votesDown: item.votesDown,
        commentCount: item.commentCount,
        expiresAt: item.expiresAt,
        fetchedAt: item.fetchedAt,
      },
      priceCents: item.priceCents,
      previousBestPriceCents: baselinePrice,
      previousBestNodeId: baselineNodeId,
      imageUrl: item.imageUrl ?? null,
    });
    const queued = await repo.enqueuePromotedNotification(item.nodeId, now, contextJson);
    if (!queued) {
      await repo.markMaybeRecheck(item.nodeId, "already_notified");
      continue;
    }
    await repo.promoteClassificationToAlert(item.nodeId);
    refs.push({ nodeId: item.nodeId, title: item.title, merchant });
    await repo.markMaybeRecheck(item.nodeId, "promoted");
    summary.maybe_promoted += 1;
    log("info", "maybe promoted by community", {
      node_id: item.nodeId,
      votes_up: item.votesUp,
      votes_down: item.votesDown,
    });
  }
}
