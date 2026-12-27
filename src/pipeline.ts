/** Cron pipeline: live feed -> classify -> notification queue -> Telegram. */
import type { AiRunner } from "./classifier";
import { classifyWithFallback, shouldPush } from "./classifier";
import { loadConfig, type AppConfig } from "./config";
import { findDuplicateAlert, type AlertRef } from "./dedupe";
import { processDiscoveryLane } from "./discovery";
import { fetchLive, FeedError } from "./ozbargain";
import {
  buildShopperState,
  learningPhaseInfo,
  learningPushEligible,
  parseLearningCompletion,
  type LearningPhase,
} from "./learning";
import { isQuietTime, localParts } from "./schedule";
import { priceCents, productKey } from "./pricing";
import type { CommunityContext } from "./rss";
import { refreshDealMetadata } from "./meta-sync";
import { processMaybeRechecks } from "./maybe-recheck";
import { priceGateAllows } from "./price-gate";
import { Repo, type CachedVerdict, type ProductPrice } from "./repo";
import { TelegramClient } from "./telegram";
import type { ClassificationResult, CycleSummary, DealRow, Env } from "./types";
import { extractMerchant, htmlEscape, merchantKey, truncate } from "./util";
import { findCachedVerdict } from "./verdict-cache";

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

// Hot KV keys read on every cycle; fetched together with the lock in one batch.
export const CYCLE_KV_KEYS = [
  "learning_started_at",
  "live_last_ts",
  "rss_sync_state",
  "meta_failure_count",
  "discovery_swept_at",
  "max_pushes_per_day",
  "learning_completed",
  "alerts_paused_until",
];

// Overlap the feed cursor slightly because the API filters `timestamp > last`
// with second precision: a post accepted in the same second as the previous
// response timestamp would otherwise be skipped permanently.
export const LIVE_FEED_OVERLAP_SECONDS = 2;

// Even if no deal/meta/classification changed, re-run discovery this often.
// Covers out-of-band changes such as a merchant unmute or an isolate restart.
export const DISCOVERY_SWEEP_SECONDS = 300;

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
    discovery_queued: 0,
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

async function resolveLearningPhase(
  repo: Repo,
  config: AppConfig,
  now: number,
  feedback: { total: number; likes: number } = { total: 0, likes: 0 },
): Promise<{ phase: LearningPhase; completedNow: boolean }> {
  if (config.learningPhaseDays <= 0) {
    const phase = learningPhaseInfo(null, 0, now, feedback);
    return { phase, completedNow: false };
  }
  let startedAt = await repo.getIntKV("learning_started_at");
  if (startedAt === null) {
    startedAt = now;
    await repo.setKV("learning_started_at", String(now));
  }
  const completion = parseLearningCompletion(await repo.getKV("learning_completed"));
  const phase = learningPhaseInfo(startedAt, config.learningPhaseDays, now, feedback);
  if (completion && completion.startedAt === startedAt) {
    return {
      phase: { ...phase, active: false, exitReason: completion.reason },
      completedNow: false,
    };
  }
  let completedNow = false;
  if (!phase.active && phase.exitReason && phase.startedAt !== null) {
    await repo.setKV(
      "learning_completed",
      JSON.stringify({ startedAt: phase.startedAt, reason: phase.exitReason }),
    );
    completedNow = true;
  }
  return { phase, completedNow };
}

async function announceLearningComplete(
  env: Env,
  config: AppConfig,
  deps: PipelineDeps,
  phase: LearningPhase,
  log: Logger,
): Promise<void> {
  if (!config.telegramBotToken || !config.telegramChatId) return;
  if (config.dryRun) {
    log("info", "dry run: would announce learning phase completion");
    return;
  }
  const telegram =
    deps.telegram ?? new TelegramClient(config.telegramBotToken, { fetchImpl: deps.fetchImpl });
  const reason =
    phase.exitReason === "feedback"
      ? "I have enough feedback to tune your alerts"
      : "the learning time limit is up";
  const message = [
    "✅ Learning phase complete — " + reason + ".",
    "You'll now get fewer, sharper maybe alerts.",
    "Use /profile to review your inferred taste or /limit to tune volume.",
  ].join("\n");
  try {
    await telegram.sendText(config.telegramChatId, message);
  } catch (err) {
    log("warn", "learning completion notice failed", { error: errorMessage(err) });
  }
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

  const { locked, state, token } = await repo.beginCycle(
    now,
    config.cycleLockSeconds,
    CYCLE_KV_KEYS,
  );
  if (!locked) {
    summary.feed = "locked";
    log("info", "cycle skipped: another cycle is still running");
    return summary;
  }

  let lastRenewMs = Date.now();
  const renewLock = async (): Promise<void> => {
    const wall = Date.now();
    if (wall - lastRenewMs < 10_000) return;
    try {
      const renewed = await repo.renewCycleLock(token, Math.max(now, Math.floor(wall / 1000)));
      if (renewed) lastRenewMs = wall;
    } catch (err) {
      log("warn", "could not renew cycle lock", { error: errorMessage(err) });
    }
  };

  try {
    const { phase: learning, completedNow } = await resolveLearningPhase(repo, config, now, {
      total: state.feedbackTotal,
      likes: state.feedbackLikes,
    });
    if (completedNow) await announceLearningComplete(env, config, deps, learning, log);
    await pollLive(env, repo, config, deps, now, summary, log);
    await renewLock();
    const metadataChanged = await refreshDealMetadata(
      repo,
      config,
      deps.fetchImpl,
      now,
      summary,
      log,
    );
    await renewLock();
    if (state.unclassified || summary.new_deals > 0) {
      await classifyPending(env, repo, config, deps, now, summary, log, learning, renewLock);
    }
    await renewLock();
    if (state.maybeDue) {
      await processMaybeRechecks(repo, config, now, summary, log);
    }
    if (config.hotWindowSeconds > 0) {
      const lastSweep = (await repo.getIntKV("discovery_swept_at")) ?? 0;
      const shouldScanDiscovery =
        summary.classified > 0 ||
        metadataChanged ||
        lastSweep <= 0 ||
        now < lastSweep ||
        now - lastSweep >= DISCOVERY_SWEEP_SECONDS;
      if (shouldScanDiscovery) {
        await processDiscoveryLane(repo, config, now, summary, log);
        await repo.setKV("discovery_swept_at", String(now));
      }
    }
    await renewLock();
    if (
      state.notificationsDue ||
      summary.alerts_queued > 0 ||
      summary.discovery_queued > 0 ||
      summary.maybe_promoted > 0
    ) {
      await flushNotifications(repo, config, deps, now, summary, log, learning, renewLock);
    }
    return summary;
  } finally {
    try {
      await repo.releaseCycleLock(token);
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
  const requestLast = storedLast === null ? last : Math.max(0, last - LIVE_FEED_OVERLAP_SECONDS);
  let response;
  try {
    response = await fetchLive(config.liveUrl, requestLast, {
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
  // The feed timestamp only moves when something new is listed; skip the D1
  // write (and cache update) on the many cycles where it is unchanged.
  if (storedLast === null || newest !== storedLast) {
    await repo.setKV("live_last_ts", String(newest));
  }
  summary.feed = "ok";
}

async function classifyPending(
  env: Env,
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
  learning: LearningPhase,
  renewLock: () => Promise<void> = async () => undefined,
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
  let verdictCache: CachedVerdict[] = [];
  if (config.verdictCacheHours > 0) {
    const entries = await repo.loadVerdictCache(now - config.verdictCacheHours * 3600);
    const signalAt = Math.max(
      await repo.getLatestShopperSignalAt(),
      learning.startedAt ?? 0,
      !learning.active && learning.endsAt !== null ? learning.endsAt : 0,
    );
    verdictCache = signalAt > 0 ? entries.filter((e) => e.classifiedAt > signalAt) : entries;
  }
  const shopperState = buildShopperState({
    profile: config.profile,
    extraWant: inputs.want,
    extraAvoid: inputs.avoid,
    learned: inputs.learned,
  });
  const learningMode = learning.active;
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

  const pendingOutcomes: Parameters<Repo["saveClassificationBatch"]>[0] = [];

  const processSuccess = async (
    row: DealRow,
    nodeId: number,
    merchant: string,
    result: ClassificationResult,
    usedFallback: boolean,
    primaryError: string | null,
    community: CommunityContext | null,
    cached = false,
  ): Promise<void> => {
    const info = rowInfo.get(nodeId);
    const existingPrice = info?.key ? priceState.get(info.key) : undefined;
    const alertContext = JSON.stringify({
      community,
      priceCents: info?.price ?? null,
      previousBestPriceCents: existingPrice?.bestSeenPriceCents ?? null,
      previousBestNodeId: existingPrice?.bestSeenNodeId ?? null,
      imageUrl: row.image_url ?? null,
    });
    const push = learningMode
      ? learningPushEligible(result, config.alertMinConfidence)
      : shouldPush(result, config.alertMinConfidence);
    let suppressedReason: string | null = null;
    let priceGated = false;
    if (push && !config.dryRun) {
      const refs = await recentAlerts();
      const duplicate = findDuplicateAlert({ nodeId, title: row.title, merchant }, refs);
      if (duplicate) {
        suppressedReason = `near-duplicate of #${duplicate.nodeId} (${Math.round(duplicate.score * 100)}% similar)`;
      } else if (historyEnabled && info?.key && info.price !== null) {
        const current = priceState.get(info.key);
        if (current && !priceGateAllows(info.price, current.bestSeenPriceCents)) {
          suppressedReason = `not a new low: best seen $${(current.bestSeenPriceCents / 100).toFixed(2)} (#${current.bestSeenNodeId})`;
          priceGated = true;
        }
      }
    }
    const queued = push && !config.dryRun && !suppressedReason;
    if (queued) {
      (await recentAlerts()).push({ nodeId, title: row.title, merchant });
    }
    pendingOutcomes.push({
      nodeId,
      result,
      now,
      call: {
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      },
      queueNotification: queued,
      suppressedReason,
      contextJson: queued ? alertContext : null,
      skipCallLog: cached,
      maybeRecheckAt:
        result.verdict === "maybe" && !queued && !config.dryRun && config.maybeRecheckSeconds > 0
          ? now + config.maybeRecheckSeconds
          : null,
      maybeInfo: {
        productKey: info?.key ?? null,
        priceCents: info?.price ?? null,
        previousBestPriceCents: existingPrice?.bestSeenPriceCents ?? null,
        previousBestNodeId: existingPrice?.bestSeenNodeId ?? null,
      },
    });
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
            previousBestPriceCents: isNewBest
              ? existing.bestSeenPriceCents
              : existing.previousBestPriceCents,
            previousBestNodeId: isNewBest ? existing.bestSeenNodeId : existing.previousBestNodeId,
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
            previousBestPriceCents: null,
            previousBestNodeId: null,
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
      cached,
      latency_ms: result.latencyMs,
      title: row.title.slice(0, 120),
    });
  };

  try {
    for (let i = 0; i < rowsToProcess.length; i += concurrency) {
      await renewLock();
      const chunk = rowsToProcess.slice(i, i + concurrency);
      const work: Array<{
        row: DealRow;
        nodeId: number;
        merchant: string;
        postedTs: number;
        community: CommunityContext | null;
        cachedResult: ClassificationResult | null;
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
        const cachedEntry =
          verdictCache.length > 0 ? findCachedVerdict(row.title, merchant, verdictCache) : null;
        let cachedResult: ClassificationResult | null = null;
        if (cachedEntry) {
          const originalRaw = cachedEntry.result.raw;
          const raw =
            originalRaw && typeof originalRaw === "object" && !Array.isArray(originalRaw)
              ? {
                  ...(originalRaw as Record<string, unknown>),
                  cached: true,
                  cached_from_node_id: cachedEntry.nodeId,
                }
              : originalRaw;
          cachedResult = { ...cachedEntry.result, raw };
        }
        work.push({ row, nodeId, merchant, postedTs, community, cachedResult });
      }
      if (work.length === 0) continue;

      const skipPrimary = fallbackAvailable && primaryFailures >= MAX_PRIMARY_FAILURES;
      const outcomes = await Promise.all(
        work.map(async (item) => {
          if (item.cachedResult) {
            return {
              ok: true as const,
              item,
              result: item.cachedResult,
              usedFallback: false,
              primaryError: null,
              cached: true,
            };
          }
          try {
            const out = await classifyWithFallback(
              {
                ai,
                model: config.classifierModel,
                shopperState,
                deal: { title: item.row.title, merchant: item.merchant, postedTs: item.postedTs },
                now,
                timeoutMs: config.aiTimeoutMs,
                learningMode,
                community: item.community,
              },
              config.fallbackClassifierModel,
              skipPrimary,
            );
            return { ok: true as const, item, ...out, cached: false };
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
        if (outcome.cached) {
          // A cached verdict did not call a model; keep both breaker states.
        } else {
          consecutiveErrors = 0;
          if (outcome.usedFallback) {
            if (!skipPrimary && outcome.primaryError) primaryFailures += 1;
          } else {
            primaryFailures = 0;
          }
        }
        await processSuccess(
          item.row,
          item.nodeId,
          item.merchant,
          outcome.result,
          outcome.usedFallback,
          outcome.primaryError,
          item.community,
          outcome.cached,
        );
      }
      if (consecutiveErrors >= MAX_CONSECUTIVE_CLASSIFIER_ERRORS) break;
    }
  } finally {
    await repo.saveClassificationBatch(
      pendingOutcomes,
      [...touchedPrices].map((key) => priceState.get(key)!).filter(Boolean),
    );
  }
}

async function flushNotifications(
  repo: Repo,
  config: AppConfig,
  deps: PipelineDeps,
  now: number,
  summary: CycleSummary,
  log: Logger,
  learning: LearningPhase,
  renewLock: () => Promise<void> = async () => undefined,
): Promise<void> {
  // Quiet hours: nothing can be sent, so skip the due-notification query.
  // (Dry runs keep their existing preview behaviour below.)
  if (
    !config.dryRun &&
    isQuietTime(now, config.timeZone, config.quietHoursStart, config.quietHoursEnd)
  ) {
    return;
  }
  const pausedUntil = await repo.getIntKV("alerts_paused_until");
  if (pausedUntil !== null && pausedUntil > now) return;
  const pending = await repo.dueNotificationsWithContext(now, config.maxNotifyPerCycle);
  if (pending.length === 0) return;
  let totalDue = pending.length;
  let individual = pending;
  let overflow: typeof pending = [];
  if (pending.length >= config.maxNotifyPerCycle) {
    totalDue = await repo.countPendingDueNotifications(now);
    if (totalDue > pending.length) {
      const all = await repo.dueNotificationsWithContext(now, 50);
      individual = all.slice(0, config.maxNotifyPerCycle);
      overflow = all.slice(config.maxNotifyPerCycle);
    }
  }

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

  // During onboarding, strong alerts bypass the cap while `maybe`s stay bounded.
  // After onboarding the normal daily cap applies to all notifications.
  const learningMode = learning.active;
  const capOverride = await repo.getIntKV("max_pushes_per_day");
  const pushCap =
    capOverride !== null && capOverride >= 1 ? Math.min(50, capOverride) : config.maxPushesPerDay;

  const mutedKeys = new Set((await repo.listMutes(now)).map((mute) => mute.merchant_key));
  const sentCounts = await repo.countSentByVerdictSince(now - 86400);
  let sentTotal24h = sentCounts.total;
  let sentNonAlert24h = sentCounts.nonAlert;

  const afterQuiet =
    config.quietHoursStart !== null &&
    config.quietHoursEnd !== null &&
    config.quietHoursStart !== config.quietHoursEnd &&
    !isQuietTime(now, config.timeZone, config.quietHoursStart, config.quietHoursEnd) &&
    isQuietTime(now - 60, config.timeZone, config.quietHoursStart, config.quietHoursEnd);
  let sentBurstHeader = false;
  const sendHeader = async (text: string): Promise<void> => {
    try {
      await telegram.sendText(config.telegramChatId, text);
      sentBurstHeader = true;
    } catch (err) {
      log("warn", "burst header failed", { error: errorMessage(err) });
    }
  };
  if (overflow.length > 0 && totalDue >= 3) {
    await sendHeader(
      `☀️ Alert burst — ${totalDue} notifications waiting. Sending the top ${individual.length} and summarizing the rest below.`,
    );
  } else if (afterQuiet && totalDue >= 3) {
    const dateKey = localParts(now, config.timeZone).dateKey;
    const headerKey = "quiet_burst_header_date";
    if ((await repo.getKV(headerKey)) !== dateKey) {
      await sendHeader(
        `☀️ Good morning — ${totalDue} alert${totalDue === 1 ? "" : "s"} waiting from quiet hours.`,
      );
      if (sentBurstHeader) await repo.setKV(headerKey, dateKey);
    }
  }

  for (const note of individual) {
    await renewLock();
    const nodeId = note.nodeId;
    const attemptsSoFar = note.attempts;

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
    const merchant = (ctx.merchant || extractMerchant(ctx.title)).trim();
    if (merchant && mutedKeys.has(merchantKey(merchant))) {
      await repo.markNotificationSuppressed(nodeId, "store muted before delivery");
      summary.notifications_suppressed += 1;
      log("info", "notification suppressed: store muted", { node_id: nodeId, merchant });
      continue;
    }
    if (
      ctx.postedTs !== null &&
      ctx.postedTs !== undefined &&
      now - Number(ctx.postedTs) > config.maxAlertAgeSeconds
    ) {
      await repo.markNotificationSuppressed(nodeId, "deal became stale before delivery");
      summary.notifications_suppressed += 1;
      continue;
    }

    const isAlert = ctx.verdict === "alert";
    const capReached = learningMode
      ? !isAlert && sentNonAlert24h >= pushCap
      : sentTotal24h >= pushCap;
    if (capReached) {
      await repo.markNotificationSuppressed(nodeId, "daily push cap reached");
      summary.notifications_suppressed += 1;
      log("warn", "notification suppressed: daily cap reached", {
        node_id: nodeId,
        cap: pushCap,
        verdict: ctx.verdict,
        learning_mode: learningMode,
      });
      continue;
    }

    let messageId: number;
    try {
      messageId = await telegram.sendAlert(ctx, config.telegramChatId, {
        learningMode,
        learningDay: learning.day,
        feedbackTotal: learning.feedbackTotal,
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
      continue;
    }
    sentTotal24h += 1;
    if (!isAlert) sentNonAlert24h += 1;
    summary.notifications_sent += 1;
    log("info", "alert pushed", {
      node_id: nodeId,
      title: ctx.title.slice(0, 120),
      learning_mode: learningMode,
    });
    try {
      await repo.markNotificationSent(nodeId, now, messageId || null);
    } catch (err) {
      // The message reached Telegram; keep the send counted and log the D1
      // bookkeeping failure separately from Telegram delivery failures.
      log("error", "alert sent but marking notification sent failed", {
        node_id: nodeId,
        error: errorMessage(err),
      });
    }
  }

  if (overflow.length > 0) {
    const summaryItems: Array<{ nodeId: number; title: string; link: string }> = [];
    const suppressedOverflow: Array<{ nodeId: number; reason: string }> = [];
    const failedOverflow: Array<{ nodeId: number; attempts: number; error: string }> = [];
    for (const note of overflow) {
      const nodeId = note.nodeId;
      if (note.expired) {
        suppressedOverflow.push({ nodeId, reason: "deal expired before delivery" });
        summary.notifications_suppressed += 1;
        continue;
      }
      const ctx = note.ctx;
      if (!ctx) {
        failedOverflow.push({
          nodeId,
          attempts: note.attempts + 1,
          error: "missing alert context",
        });
        summary.notifications_failed += 1;
        continue;
      }
      const merchant = (ctx.merchant || extractMerchant(ctx.title)).trim();
      if (merchant && mutedKeys.has(merchantKey(merchant))) {
        suppressedOverflow.push({ nodeId, reason: "store muted before delivery" });
        summary.notifications_suppressed += 1;
        continue;
      }
      if (
        ctx.postedTs !== null &&
        ctx.postedTs !== undefined &&
        now - Number(ctx.postedTs) > config.maxAlertAgeSeconds
      ) {
        suppressedOverflow.push({ nodeId, reason: "deal became stale before delivery" });
        summary.notifications_suppressed += 1;
        continue;
      }
      summaryItems.push({
        nodeId,
        title: ctx.title,
        link: ctx.permalink || `https://www.ozbargain.com.au/node/${nodeId}`,
      });
    }
    // Batch overflow status updates so a 50-item burst costs a handful of D1
    // subrequests instead of one per notification.
    await repo.markNotificationsSuppressed(suppressedOverflow);
    await repo.markNotificationsFailed(failedOverflow);
    if (summaryItems.length > 0) {
      const lines = ["<b>More while you were away</b>"];
      const maxChars = 3800;
      let used = lines[0].length;
      let shown = 0;
      for (const item of summaryItems.slice(0, 20)) {
        const line = `• <a href="${htmlEscape(item.link)}">${htmlEscape(truncate(item.title, 90))}</a>`;
        if (used + line.length + 1 > maxChars) break;
        lines.push(line);
        used += line.length + 1;
        shown += 1;
      }
      if (shown < summaryItems.length) lines.push(`…and ${summaryItems.length - shown} more`);
      let delivered = false;
      try {
        await telegram.sendHtml(config.telegramChatId, lines.join("\n"));
        delivered = true;
      } catch (err) {
        log("warn", "burst overflow summary failed", { error: errorMessage(err) });
      }
      if (delivered) {
        try {
          await repo.markNotificationsSummarized(
            summaryItems.map((item) => item.nodeId),
            now,
          );
          log("info", "burst overflow summarized", { count: summaryItems.length });
        } catch (err) {
          log("error", "burst overflow sent but status update failed", {
            error: errorMessage(err),
          });
        }
      }
    }
  }
}
