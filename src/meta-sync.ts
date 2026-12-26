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

export async function refreshDealMetadata(
  repo: Repo,
  config: AppConfig,
  fetchImpl: typeof fetch | undefined,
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
    const needed = await repo.needsDealMetaRefresh(
      now,
      config.metaMaxAgeSeconds,
      config.hotWindowSeconds,
    );
    if (!needed) return;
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
    if (res.notModified || res.metas.length === 0) return;
    const result = await repo.upsertDealMetadata(res.metas, now);
    if (((await repo.getIntKV("meta_failure_count")) ?? 0) !== 0) {
      await repo.setKV("meta_failure_count", "0");
    }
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
