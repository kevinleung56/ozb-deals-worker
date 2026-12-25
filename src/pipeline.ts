/** Cron pipeline: live feed -> classify -> notification queue -> Telegram. */
import type { AiRunner } from "./classifier";
import { classifyWithFallback, shouldPush } from "./classifier";
import { loadConfig, type AppConfig } from "./config";
import { findDuplicateAlert, type AlertRef } from "./dedupe";
import { fetchLive, FeedError } from "./ozbargain";
import { buildShopperState, isLearningMode } from "./learning";
import { isQuietTime } from "./schedule";
import { priceCents, productKey } from "./pricing";
import { fetchDealsFeed, type CommunityContext } from "./rss";
import { Repo, type ProductPrice } from "./repo";
import { TelegramClient } from "./telegram";
import type { ClassificationResult, CycleSummary, DealRow, Env } from "./types";
import { extractMerchant, merchantKey } from "./util";

export type LogLevel = "info" | "warn" | "error";
export type Logger = (level: LogLevel, message: string, extra?: Record<string, unknown>) => void;

export interface PipelineDeps {
  config?: AppConfig;
  fetchImpl?: typeof fetch;
  ai?: AiRunner;
  telegram?: TelegramClient;
  logger?: Logger;
}

export const defaultLogger: Logger = (level, message, extra = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg: message, ...extra });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

// Stop classifying for this cycle after this many consecutive AI failures
// (likely an outage, quota exhaustion or rejected schema), so one broken
// cycle does not burn every subrequest in the budget.
export const MAX_CONSECUTIVE_CLASSIFIER_ERRORS = 2;
export const MAX_PRIMARY_FAILURES = 2;

function emptySummary(feed = "ok"): CycleSummary {
  return {
    feed,
    new_deals: 0,
    classified: 0,
    alerts_queued: 0,
    stale: 0,
    skipped_muted: 0,
    classifier_errors: 0,
    notifications_sent: 0,
    notifications_retrying: 0,
    notifications_failed: 0,
    notifications_suppressed: 0,
    duplicates_suppressed: 0,
    classify_budget_skipped: 0,
    price_gated_suppressed: 0,
    maybe_promoted: 0,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function mutedClassification(): ClassificationResult {
  return {
    verdict: "ignore",
    confidence: 0,
    matchScore: 0,
    category: "other",
    model: "mute_filter",
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    raw: { skipped: "muted" },
  };
}

function resolveAi(env: Env, deps: PipelineDeps): AiRunner {
  if (deps.ai) return deps.ai;
  return (model, inputs) =>
    (env.AI as unknown as { run(m: string, i: unknown): Promise<unknown> }).run(model, inputs);
}

export async function runCycle(
  env: Env,
  now: number,
  deps: PipelineDeps = {},
): Promise<CycleSummary> {
  const config = deps.config ?? loadConfig(env);
  const log = deps.logger ?? defaultLogger;
  const repo = new Repo(env.DB);
  const summary = emptySummary();

  if (!(await repo.acquireCycleLock(now, config.cycleLockSeconds))) {
    summary.feed = "locked";
    log("info", "cycle skipped: another cycle is still running");
    return summary;
  }

  try {
    await pollLive(env, repo, config, deps, now, summary, log);
    await refreshDealMetadata(repo, config, deps, now, summary, log);
    await classifyPending(env, repo, config, deps, now, summary, log);
    await processMaybeRechecks(repo, config, now, summary, log);
    await flushNotifications(repo, config, deps, now, summary, log);
    return summary;
  } finally {
    try {
      await repo.releaseCycleLock();
    } catch (err) {
      log("warn", "could not release cycle lock", { error: errorMessage(err) });
    }
  }
}

async function pollLive(
  env: Env,
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  const storedLast = await repo.getIntKV("live_last_ts");
  const last = storedLast ?? now - config.initialLookbackSeconds;
  let response;
  try {
    response = await fetchLive(config.liveUrl, last, {
      timeoutMs: config.feedTimeoutMs,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    const message = err instanceof FeedError ? err.message : errorMessage(err);
    summary.feed = `error: ${message}`;
    log("warn", "live feed error", { error: message });
    return;
  }

  let newest = Math.max(last, response.timestamp);
  const records = [...response.records].sort(
    (a, b) => a.postedTs - b.postedTs || a.nodeId - b.nodeId,
  );
  const dealRecords = [];
  for (const rec of records) {
    if (rec.postedTs) newest = Math.max(newest, rec.postedTs);
    if (rec.dealType !== "Deal" || rec.action !== "Post") continue;
    dealRecords.push(rec);
  }
  if (dealRecords.length > 0) {
    const inserted = await repo.upsertLiveDeals(dealRecords, now);
    for (const rec of inserted) {
      summary.new_deals += 1;
      log("info", "new deal", { node_id: rec.nodeId, title: rec.title.slice(0, 140) });
    }
  }
  await repo.setKV("live_last_ts", String(newest));
  summary.feed = "ok";
}

interface RssSyncState {
  etag?: string | null;
  lastModified?: string | null;
  checkedAt?: number | null;
}

async function refreshDealMetadata(
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  if (!config.rssUrl) return;
  let state: RssSyncState = {};
  const newDeals = summary.new_deals > 0;
  if (!newDeals) {
    try {
      const raw = await repo.getKV("rss_sync_state");
      if (raw) state = JSON.parse(raw) as RssSyncState;
    } catch {
      state = {};
    }
    if (state.checkedAt && now - state.checkedAt < config.metaRefreshMinSeconds) return;
    const needed = await repo.needsDealMetaRefresh(now, config.metaMaxAgeSeconds);
    if (!needed) return;
  }
  try {
    const res = await fetchDealsFeed(config.rssUrl, {
      fetchImpl: deps.fetchImpl,
      timeoutMs: config.feedTimeoutMs,
      etag: newDeals ? null : (state.etag ?? null),
      lastModified: newDeals ? null : (state.lastModified ?? null),
    });
    await repo.setKV(
      "rss_sync_state",
      JSON.stringify({
        etag: res.etag ?? state.etag ?? null,
        lastModified: res.lastModified ?? state.lastModified ?? null,
        checkedAt: now,
      }),
    );
    if (res.notModified || res.metas.length === 0) return;
    const result = await repo.upsertDealMetadata(res.metas, now);
    await repo.setKV("meta_failure_count", "0");
    log("info", "deal metadata refreshed", {
      items: result.updated,
      expired: result.expired,
    });
  } catch (err) {
    const failures = (await repo.getIntKV("meta_failure_count")) ?? 0;
    await repo.setKV("meta_failure_count", String(failures + 1));
    await repo.setKV("meta_last_failure_at", String(now));
    log("warn", "deal metadata refresh failed", {
      error: errorMessage(err),
      consecutive_failures: failures + 1,
    });
  }
}

async function processMaybeRechecks(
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
      await repo.markMaybeRecheck(item.nodeId, "no_meta");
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
        priceCents: null,
        previousBestPriceCents: null,
        previousBestNodeId: null,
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

async function classifyPending(
  env: Env,
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  const rows = await repo.unclassifiedDeals(config.maxClassifyPerCycle, now);
  if (rows.length === 0) return;

  let rowsToProcess = rows;
  if (config.maxClassifyPerDay > 0) {
    const dayStart = now - (now % 86400);
    const usedToday = await repo.countSuccessfulClassificationsSince(dayStart);
    const remaining = Math.max(0, config.maxClassifyPerDay - usedToday);
    if (remaining < rows.length) {
      summary.classify_budget_skipped = rows.length - remaining;
      rowsToProcess = rows.slice(0, remaining);
      log("warn", "daily classification budget reached; deferring deals", {
        used_today: usedToday,
        max_per_day: config.maxClassifyPerDay,
        deferred: summary.classify_budget_skipped,
      });
    }
  }
  if (rowsToProcess.length === 0) return;

  const inputs = await repo.loadClassifierInputs(now);
  const shopperState = buildShopperState({
    profile: config.profile,
    extraWant: inputs.want,
    extraAvoid: inputs.avoid,
    learned: inputs.learned,
  });
  const learningMode = isLearningMode(config.profile, {
    extraWant: inputs.want,
    extraAvoid: inputs.avoid,
    learned: inputs.learned,
    mutedCount: inputs.hasMuteSignal ? Math.max(1, inputs.mutedKeys.size) : 0,
  });
  const ai = resolveAi(env, deps);
  let consecutiveErrors = 0;

  const historyEnabled = config.priceHistoryDays > 0;
  const rowInfo = new Map<number, { key: string | null; price: number | null }>();
  const priceState = new Map<string, ProductPrice>();
  const touchedPrices = new Set<string>();
  if (historyEnabled) {
    const candidateKeys: string[] = [];
    for (const row of rowsToProcess) {
      const nodeId = Number(row.node_id);
      const key = productKey(row.title);
      const price = priceCents(row.title);
      rowInfo.set(nodeId, { key, price });
      if (key && price !== null) candidateKeys.push(key);
    }
    const loaded = await repo.loadProductPrices(candidateKeys);
    for (const [key, value] of loaded) priceState.set(key, value);
  }

  // Loaded lazily on the first alert-worthy deal; grows with alerts queued in
  // this cycle so same-cycle duplicates are caught too.
  let alertRefs: AlertRef[] | null = null;
  const recentAlerts = async (): Promise<AlertRef[]> => {
    if (alertRefs === null) {
      alertRefs =
        config.duplicateWindowHours > 0
          ? await repo.loadRecentAlerts(now - config.duplicateWindowHours * 3600)
          : [];
    }
    return alertRefs;
  };

  const fallbackAvailable =
    config.fallbackClassifierModel !== "" &&
    config.fallbackClassifierModel !== config.classifierModel;
  const concurrency = Math.max(1, Math.min(3, config.classifyConcurrency));
  let primaryFailures = 0;

  const processSuccess = async (
    row: DealRow,
    nodeId: number,
    merchant: string,
    result: ClassificationResult,
    usedFallback: boolean,
    primaryError: string | null,
    community: CommunityContext | null,
  ): Promise<void> => {
    const info = rowInfo.get(nodeId);
    const existingPrice = info?.key ? priceState.get(info.key) : undefined;
    const alertContext = JSON.stringify({
      community,
      priceCents: info?.price ?? null,
      previousBestPriceCents: existingPrice?.bestSeenPriceCents ?? null,
      previousBestNodeId: existingPrice?.bestSeenNodeId ?? null,
    });
    const push = shouldPush(result, config.alertMinConfidence);
    let suppressedReason: string | null = null;
    let priceGated = false;
    if (push && !config.dryRun) {
      const refs = await recentAlerts();
      const duplicate = findDuplicateAlert({ nodeId, title: row.title, merchant }, refs);
      if (duplicate) {
        suppressedReason = `near-duplicate of #${duplicate.nodeId} (${Math.round(duplicate.score * 100)}% similar)`;
      } else {
        refs.push({ nodeId, title: row.title, merchant });
        if (historyEnabled && info?.key && info.price !== null) {
          const current = priceState.get(info.key);
          if (current && info.price > current.bestSeenPriceCents * 0.95) {
            suppressedReason = `not a new low: best seen $${(current.bestSeenPriceCents / 100).toFixed(2)} (#${current.bestSeenNodeId})`;
            priceGated = true;
          }
        }
      }
    }
    const queued = push && !config.dryRun && !suppressedReason;
    await repo.saveClassificationOutcome(
      nodeId,
      result,
      now,
      {
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      },
      queued,
      suppressedReason,
      queued ? alertContext : null,
    );
    if (result.verdict === "maybe" && !config.dryRun && config.maybeRecheckSeconds > 0) {
      await repo.scheduleMaybeRecheck(nodeId, now, now + config.maybeRecheckSeconds);
    }
    summary.classified += 1;
    if (suppressedReason) {
      if (priceGated) {
        summary.price_gated_suppressed += 1;
        log("info", "price gate suppressed alert", {
          node_id: nodeId,
          title: row.title.slice(0, 120),
          reason: suppressedReason,
        });
      } else {
        summary.duplicates_suppressed += 1;
        log("info", "duplicate alert suppressed", {
          node_id: nodeId,
          title: row.title.slice(0, 120),
          reason: suppressedReason,
        });
      }
    } else if (push) {
      summary.alerts_queued += 1;
    }
    if (historyEnabled) {
      if (info?.key && info.price !== null) {
        const existing = priceState.get(info.key);
        const updateBest = !(push && suppressedReason);
        if (existing) {
          const isNewBest = updateBest && info.price < existing.bestSeenPriceCents;
          priceState.set(info.key, {
            ...existing,
            lastSeenAt: now,
            lastPriceCents: info.price,
            lastNodeId: nodeId,
            observations: existing.observations + 1,
            bestSeenPriceCents: isNewBest ? info.price : existing.bestSeenPriceCents,
            bestSeenNodeId: isNewBest ? nodeId : existing.bestSeenNodeId,
            bestSeenAt: isNewBest ? now : existing.bestSeenAt,
          });
        } else {
          priceState.set(info.key, {
            productKey: info.key,
            productLabel: row.title.slice(0, 120),
            firstSeenAt: now,
            lastSeenAt: now,
            lastPriceCents: info.price,
            lastNodeId: nodeId,
            observations: 1,
            bestSeenPriceCents: info.price,
            bestSeenNodeId: nodeId,
            bestSeenAt: now,
          });
        }
        touchedPrices.add(info.key);
      }
    }
    if (usedFallback) {
      log("warn", "primary classifier failed; used fallback model", {
        node_id: nodeId,
        fallback_model: result.model,
        primary_error: primaryError
          ? primaryError.slice(0, 200)
          : "skipped after repeated failures",
      });
    }
    log("info", "classified", {
      node_id: nodeId,
      verdict: result.verdict,
      confidence: Number(result.confidence.toFixed(3)),
      category: result.category,
      match: result.matchScore,
      push,
      learning_mode: learningMode,
      duplicate_suppressed: Boolean(suppressedReason) && !priceGated,
      price_gated: priceGated,
      used_fallback: usedFallback,
      latency_ms: result.latencyMs,
      title: row.title.slice(0, 120),
    });
  };

  try {
    for (let i = 0; i < rowsToProcess.length; i += concurrency) {
      const chunk = rowsToProcess.slice(i, i + concurrency);
      const work: Array<{
        row: DealRow;
        nodeId: number;
        merchant: string;
        postedTs: number;
        community: CommunityContext | null;
      }> = [];
      for (const row of chunk) {
        const nodeId = Number(row.node_id);
        const postedTs = Number(row.posted_ts ?? row.first_seen_at ?? now);
        if (now - postedTs > config.maxAlertAgeSeconds) {
          await repo.markStale(nodeId, now);
          summary.stale += 1;
          continue;
        }
        const merchant = (row.merchant || extractMerchant(row.title)).trim();
        if (merchant && inputs.mutedKeys.has(merchantKey(merchant))) {
          await repo.saveClassification(nodeId, mutedClassification(), now);
          summary.skipped_muted += 1;
          log("info", "skipped muted store", { node_id: nodeId, merchant });
          continue;
        }
        let community: CommunityContext | null = null;
        if (row.meta_fetched_at !== null && row.meta_fetched_at !== undefined) {
          const fetchedAt = Number(row.meta_fetched_at);
          if (now - fetchedAt <= config.metaMaxAgeSeconds) {
            community = {
              votesUp: Number(row.votes_up ?? 0),
              votesDown: Number(row.votes_down ?? 0),
              commentCount: Number(row.comment_count ?? 0),
              expiresAt:
                row.expires_at !== null && row.expires_at !== undefined
                  ? Number(row.expires_at)
                  : null,
              fetchedAt,
            };
          }
        }
        work.push({ row, nodeId, merchant, postedTs, community });
      }
      if (work.length === 0) continue;

      const skipPrimary = fallbackAvailable && primaryFailures >= MAX_PRIMARY_FAILURES;
      const outcomes = await Promise.all(
        work.map(async (item) => {
          try {
            const out = await classifyWithFallback(
              {
                ai,
                model: config.classifierModel,
                shopperState,
                deal: { title: item.row.title, merchant: item.merchant, postedTs: item.postedTs },
                now,
                learningMode,
                community: item.community,
              },
              config.fallbackClassifierModel,
              skipPrimary,
            );
            return { ok: true as const, item, ...out };
          } catch (err) {
            return { ok: false as const, item, error: errorMessage(err) };
          }
        }),
      );

      for (const outcome of outcomes) {
        const { item } = outcome;
        if (!outcome.ok) {
          await repo.recordClassifierCall(item.nodeId, now, false, null, null, null, outcome.error);
          summary.classifier_errors += 1;
          consecutiveErrors += 1;
          if (fallbackAvailable && !skipPrimary) primaryFailures += 1;
          log("warn", "classifier failed; deal stays queued", {
            node_id: item.nodeId,
            error: outcome.error,
            consecutive_errors: consecutiveErrors,
          });
          if (consecutiveErrors >= MAX_CONSECUTIVE_CLASSIFIER_ERRORS) break;
          continue;
        }
        consecutiveErrors = 0;
        if (outcome.usedFallback) {
          if (!skipPrimary && outcome.primaryError) primaryFailures += 1;
        } else {
          primaryFailures = 0;
        }
        await processSuccess(
          item.row,
          item.nodeId,
          item.merchant,
          outcome.result,
          outcome.usedFallback,
          outcome.primaryError,
          item.community,
        );
      }
      if (consecutiveErrors >= MAX_CONSECUTIVE_CLASSIFIER_ERRORS) break;
    }
  } finally {
    if (touchedPrices.size > 0) {
      await repo.savePriceUpdates(
        [...touchedPrices].map((key) => priceState.get(key)!).filter(Boolean),
      );
    }
  }
}

async function flushNotifications(
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<void> {
  const pending = await repo.dueNotificationsWithContext(now, config.maxNotifyPerCycle);
  if (pending.length === 0) return;

  const telegram =
    deps.telegram ??
    (config.telegramBotToken
      ? new TelegramClient(config.telegramBotToken, { fetchImpl: deps.fetchImpl })
      : null);
  if (!telegram || !config.telegramChatId) {
    log("warn", "Telegram is not configured; notifications stay queued", {
      pending: pending.length,
    });
    return;
  }
  if (config.dryRun) {
    log("info", "dry run: would send queued notifications", { pending: pending.length });
    return;
  }
  if (isQuietTime(now, config.timeZone, config.quietHoursStart, config.quietHoursEnd)) {
    log("info", "quiet hours: notifications deferred", { pending: pending.length });
    return;
  }

  // Learning mode is detected from base profile + stored signals. While on, only
  // a small daily trickle of starter deals is sent so there is something to rate.
  const learningMode =
    !config.profile.about.trim() &&
    config.profile.want.length === 0 &&
    config.profile.avoid.length === 0 &&
    !(await repo.hasShopperSignals());
  const pushCap = learningMode
    ? Math.min(config.maxPushesPerDay, config.coldStartMaxPushesPerDay)
    : config.maxPushesPerDay;

  let sentLast24h = await repo.countSentSince(now - 86400);
  for (const note of pending) {
    const nodeId = note.nodeId;
    const attemptsSoFar = note.attempts;

    if (sentLast24h >= pushCap) {
      await repo.markNotificationSuppressed(nodeId, "daily push cap reached");
      summary.notifications_suppressed += 1;
      log("warn", "notification suppressed: daily cap reached", {
        node_id: nodeId,
        cap: pushCap,
        learning_mode: learningMode,
      });
      continue;
    }

    if (note.expired) {
      await repo.markNotificationSuppressed(nodeId, "deal expired before delivery");
      summary.notifications_suppressed += 1;
      continue;
    }

    const ctx = note.ctx;
    if (!ctx) {
      await repo.markNotificationFailed(nodeId, attemptsSoFar + 1, "missing alert context");
      summary.notifications_failed += 1;
      continue;
    }

    try {
      const messageId = await telegram.sendAlert(ctx, config.telegramChatId, { learningMode });
      await repo.markNotificationSent(nodeId, now, messageId || null);
      sentLast24h += 1;
      summary.notifications_sent += 1;
      log("info", "alert pushed", {
        node_id: nodeId,
        title: ctx.title.slice(0, 120),
        learning_mode: learningMode,
      });
    } catch (err) {
      const attempts = attemptsSoFar + 1;
      const message = errorMessage(err);
      if (attempts >= config.maxPushAttempts) {
        await repo.markNotificationFailed(nodeId, attempts, message);
        summary.notifications_failed += 1;
        log("warn", "push failed permanently", { node_id: nodeId, attempts, error: message });
      } else {
        const delay = Math.min(60 * 2 ** (attempts - 1), 900);
        await repo.markNotificationRetry(nodeId, attempts, now + delay, message);
        summary.notifications_retrying += 1;
        log("warn", "push failed; will retry", {
          node_id: nodeId,
          attempts,
          retry_in_s: delay,
          error: message,
        });
      }
    }
  }
}
