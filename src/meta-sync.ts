/** On-demand OzBargain RSS metadata sync (votes/comments/expiry). */
import type { AppConfig } from "./config";
import type { Logger } from "./pipeline";
import { Repo } from "./repo";
import { fetchDealsFeed } from "./rss";
import type { CycleSummary } from "./types";

interface RssSyncState {
  etag?: string | null;
  lastModified?: string | null;
  checkedAt?: number | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Reset the consecutive-failure streak while avoiding a redundant KV write. */
async function clearFailureCount(repo: Repo): Promise<void> {
  if (((await repo.getIntKV("meta_failure_count")) ?? 0) !== 0) {
    await repo.setKV("meta_failure_count", "0");
  }
}

/**
 * Fetch and upsert RSS metadata when needed. Returns true when any cached
 * metadata row was inserted or changed, so callers know discovery inputs moved.
 */
export async function refreshDealMetadata(
  repo: Repo,
  config: AppConfig,
  fetchImpl: typeof fetch | undefined,
  now: number,
  summary: CycleSummary,
  log: Logger,
): Promise<boolean> {
  if (!config.rssUrl) return false;
  let state: RssSyncState = {};
  try {
    const raw = await repo.getKV("rss_sync_state");
    if (raw) state = JSON.parse(raw) as RssSyncState;
  } catch {
    state = {};
  }
  const newDeals = summary.new_deals > 0;
  if (!newDeals) {
    if (state.checkedAt && now - state.checkedAt < config.metaRefreshMinSeconds) return false;
    const needed = await repo.needsDealMetaRefresh(
      now,
      config.metaMaxAgeSeconds,
      config.hotWindowSeconds,
    );
    if (!needed) return false;
  }
  try {
    const res = await fetchDealsFeed(config.rssUrl, {
      fetchImpl,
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
    if (res.notModified || res.metas.length === 0) {
      // A 304 or an unchanged empty feed still proves the upstream feed is
      // reachable, so it ends any consecutive-failure streak.
      await clearFailureCount(repo);
      return false;
    }
    // Refresh fetched_at at least halfway through its useful lifetime so rows
    // with unchanged votes/comments remain fresh without a write every minute.
    const result = await repo.upsertDealMetadata(res.metas, now, {
      fetchedAtHeartbeatSeconds: Math.max(60, Math.floor(config.metaMaxAgeSeconds / 2)),
    });
    await clearFailureCount(repo);
    log("info", "deal metadata refreshed", {
      items: result.updated,
      expired: result.expired,
    });
    return result.updated > 0 || result.expired > 0;
  } catch (err) {
    const message = errorMessage(err);
    const failures = (await repo.getIntKV("meta_failure_count")) ?? 0;
    await repo.setKV("meta_failure_count", String(failures + 1));
    await repo.setKV("meta_last_failure_at", String(now));
    await repo.setKV("meta_last_error", message.slice(0, 300));
    await repo.setKV(
      "rss_sync_state",
      JSON.stringify({
        etag: state.etag ?? null,
        lastModified: state.lastModified ?? null,
        checkedAt: now,
      }),
    );
    log("warn", "deal metadata refresh failed", {
      error: message,
      consecutive_failures: failures + 1,
    });
    return false;
  }
}
