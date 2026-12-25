/** Delayed community second-pass for `maybe` verdicts. */
import type { AppConfig } from "./config";
import { findDuplicateAlert, type AlertRef } from "./dedupe";
import type { Logger } from "./pipeline";
import { priceGateAllows } from "./price-gate";
import { Repo } from "./repo";
import type { CycleSummary } from "./types";

export async function processMaybeRechecks(
  repo: Repo,
  config: AppConfig,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  if (config.maybeRecheckSeconds <= 0) return;
  const due = await repo.dueMaybeRechecks(now, 5);
  if (due.length === 0) return;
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
    const fresh = item.fetchedAt !== null && now - item.fetchedAt <= config.metaMaxAgeSeconds;
    if (!fresh) {
      if (item.attempts < 1) {
        await repo.retryMaybeRecheck(item.nodeId, item.attempts + 1, now + 600);
      } else {
        await repo.markMaybeRecheck(item.nodeId, "no_meta");
      }
      continue;
    }
    if (
      item.productKey &&
      item.priceCents !== null &&
      item.previousBestPriceCents !== null &&
      !priceGateAllows(item.priceCents, item.previousBestPriceCents)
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
      { nodeId: item.nodeId, title: item.title, merchant: item.merchant },
      refs,
    );
    if (duplicate) {
      await repo.markMaybeRecheck(item.nodeId, "duplicate");
      continue;
    }
    await repo.promoteClassificationToAlert(item.nodeId);
    refs.push({ nodeId: item.nodeId, title: item.title, merchant: item.merchant });
    await repo.enqueueNotification(
      item.nodeId,
      now,
      JSON.stringify({
        community: {
          votesUp: item.votesUp,
          votesDown: item.votesDown,
          commentCount: item.commentCount,
          expiresAt: item.expiresAt,
          fetchedAt: item.fetchedAt,
        },
        priceCents: item.priceCents,
        previousBestPriceCents: item.previousBestPriceCents,
        previousBestNodeId: item.previousBestNodeId,
      }),
    );
    await repo.markMaybeRecheck(item.nodeId, "promoted");
    summary.maybe_promoted += 1;
    log("info", "maybe promoted by community", {
      node_id: item.nodeId,
      votes_up: item.votesUp,
      votes_down: item.votesDown,
    });
  }
}
