/** D1 persistence layer (plain SQL over the SQLite-compatible D1 binding). */
import type {
  AlertContext,
  ClassificationResult,
  DealRow,
  DueNotification,
  FeedbackSignal,
  LearnedContext,
  LiveRecord,
  Verdict,
} from "./types";
import { extractMerchant, merchantKey } from "./util";
import type { AlertRef } from "./dedupe";
import type { DealMeta } from "./rss";
import {
  formatCategoryNotes,
  formatMerchantNotes,
  type CategoryStat,
  type MerchantStat,
} from "./learning";

export interface FeedbackRow {
  id: number;
  node_id: number;
  signal: FeedbackSignal;
  created_at: number;
}

export interface RecentFeedbackRow {
  nodeId: number;
  signal: FeedbackSignal;
  createdAt: number;
  title: string;
}

export interface SummaryAlert {
  nodeId: number;
  title: string;
  permalink: string;
}

export interface PeriodSummary {
  newDeals: number;
  alertsSent: number;
  alerts: SummaryAlert[];
  verdicts: Record<string, number>;
  feedback: { like: number; nope: number; mute: number };
  suppressedByCap: number;
  learningStartedAt: number | null;
  learningCompleted: string | null;
  totalFeedback: number;
  totalLikes: number;
}

export interface HotDiscoveryCandidate {
  nodeId: number;
  title: string;
  permalink: string;
  merchant: string;
  postedTs: number;
  verdict: Verdict;
  confidence: number;
  matchScore: number;
  category: string;
  votesUp: number;
  votesDown: number;
  commentCount: number;
  expiresAt: number | null;
  fetchedAt: number;
  imageUrl: string | null;
}

export interface ProductPrice {
  productKey: string;
  productLabel: string;
  firstSeenAt: number;
  lastSeenAt: number;
  lastPriceCents: number;
  lastNodeId: number;
  observations: number;
  bestSeenPriceCents: number;
  bestSeenNodeId: number;
  bestSeenAt: number;
  previousBestPriceCents: number | null;
  previousBestNodeId: number | null;
}

export interface CachedVerdict {
  nodeId: number;
  title: string;
  merchant: string;
  classifiedAt: number;
  result: ClassificationResult;
}

export interface ClassificationDetail {
  nodeId: number;
  title: string;
  verdict: string;
  confidence: number;
  matchScore: number;
  category: string;
  model: string;
  classifiedAt: number;
  reason: string;
  notificationStatus?: string | null;
  notificationError?: string | null;
}

export interface FeedbackWithDeal extends FeedbackRow {
  title: string;
  merchant: string;
}

export interface MuteRow {
  merchant_key: string;
  merchant: string;
  created_at: number;
  expires_at: number | null;
}

export const MAX_PREFERENCES_PER_KIND = 30;

// Keep D1 batches modest; every batch() call is one round trip / subrequest.
export const UPSERT_BATCH_SIZE = 50;

export interface ClassifierInputs {
  want: string[];
  avoid: string[];
  learned: LearnedContext;
  mutedKeys: Set<string>;
  /** True if the shopper ever muted a store (even if that mute has expired). */
  hasMuteSignal: boolean;
}

function rowsOf<T>(result: D1Result<T> | undefined): T[] {
  return result?.results ?? [];
}

function reasonFromRaw(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown };
    if (typeof parsed?.reason !== "string") return null;
    const reason = parsed.reason.replace(/\s+/g, " ").trim();
    return reason ? reason.slice(0, 200) : null;
  } catch {
    return null;
  }
}

export interface CycleStartState {
  unclassified: boolean;
  maybeDue: boolean;
  notificationsDue: boolean;
  feedbackTotal: number;
  feedbackLikes: number;
}

export interface CycleStart {
  locked: boolean;
  token: string;
  state: CycleStartState;
}

export class Repo {
  private kvPrefetch: Map<string, string | null> | null = null;

  constructor(private readonly db: D1Database) {}

  // -------------------------------------------------------------------- kv
  private applyKVPrefetch(keys: string[], rows: Array<{ key: string; value: string }>): void {
    const cache = new Map<string, string | null>();
    for (const key of keys) cache.set(key, null);
    for (const row of rows) cache.set(row.key, row.value);
    this.kvPrefetch = cache;
  }

  /**
   * Acquire the cycle lock, prefetch hot KV keys and probe queue state in one
   * D1 batch (one subrequest instead of separate reads per untouched stage).
   */
  async beginCycle(now: number, ttlSeconds: number, kvKeys: string[]): Promise<CycleStart> {
    const unique = [...new Set(kvKeys)];
    const token = crypto.randomUUID();
    const lockStmt = this.db
      .prepare(
        `INSERT INTO kv (key, value) VALUES ('cycle_lock', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE CAST(kv.value AS INTEGER) <= ?`,
      )
      .bind(`${now}:${token}`, now - ttlSeconds);
    const stateStmt = this.db
      .prepare(
        `SELECT
           EXISTS(SELECT 1 FROM deals WHERE classified = 0 AND expired = 0) AS unclassified,
           EXISTS(SELECT 1 FROM maybe_rechecks
                  WHERE status = 'pending' AND recheck_at <= ?) AS maybe_due,
           EXISTS(SELECT 1 FROM notifications
                  WHERE status = 'pending' AND next_attempt_ts <= ?) AS notifications_due,
           (SELECT COUNT(*) FROM feedback) AS feedback_total,
           (SELECT COUNT(*) FROM feedback WHERE signal = 'like') AS feedback_likes`,
      )
      .bind(now, now);
    const statements = [lockStmt, stateStmt];
    if (unique.length > 0) {
      statements.splice(
        1,
        0,
        this.db
          .prepare(`SELECT key, value FROM kv WHERE key IN (${unique.map(() => "?").join(", ")})`)
          .bind(...unique),
      );
    }
    const results = await this.db.batch(statements);
    const stateIndex = unique.length > 0 ? 2 : 1;
    if (unique.length > 0) {
      const kvRows = ((results[1] as D1Result<{ key: string; value: string }> | undefined)
        ?.results ?? []) as Array<{ key: string; value: string }>;
      this.applyKVPrefetch(unique, kvRows);
    }
    const stateRow = (
      results[stateIndex] as
        | D1Result<{
            unclassified: number;
            maybe_due: number;
            notifications_due: number;
            feedback_total: number;
            feedback_likes: number;
          }>
        | undefined
    )?.results?.[0];
    return {
      locked: Number(results[0]?.meta?.changes ?? 0) > 0,
      token,
      state: {
        unclassified: Number(stateRow?.unclassified ?? 0) === 1,
        maybeDue: Number(stateRow?.maybe_due ?? 0) === 1,
        notificationsDue: Number(stateRow?.notifications_due ?? 0) === 1,
        feedbackTotal: Number(stateRow?.feedback_total ?? 0),
        feedbackLikes: Number(stateRow?.feedback_likes ?? 0),
      },
    };
  }

  async getKV(key: string): Promise<string | null> {
    if (this.kvPrefetch?.has(key)) {
      return this.kvPrefetch.get(key) ?? null;
    }
    const row = await this.db
      .prepare("SELECT value FROM kv WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    return row ? row.value : null;
  }

  /** Read several KV keys in one D1 query (absent keys are omitted). */
  async getKVs(keys: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(keys)];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;
    const res = await this.db
      .prepare(`SELECT key, value FROM kv WHERE key IN (${unique.map(() => "?").join(", ")})`)
      .bind(...unique)
      .all<{ key: string; value: string }>();
    for (const row of rowsOf(res)) out.set(row.key, row.value);
    return out;
  }

  private kvUpsertStatement(key: string, value: string): D1PreparedStatement {
    return this.db
      .prepare(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(key, String(value));
  }

  async setKV(key: string, value: string): Promise<void> {
    const stored = String(value);
    await this.kvUpsertStatement(key, stored).run();
    if (this.kvPrefetch) this.kvPrefetch.set(key, stored);
  }

  async deleteKV(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
    if (this.kvPrefetch) this.kvPrefetch.set(key, null);
  }

  async getIntKV(key: string): Promise<number | null> {
    const raw = await this.getKV(key);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }

  async renewCycleLock(token: string, now: number): Promise<boolean> {
    const value = `${now}:${token}`;
    const res = await this.db
      .prepare("UPDATE kv SET value = ? WHERE key = 'cycle_lock' AND value LIKE ?")
      .bind(value, `%:${token}`)
      .run();
    if (Number(res.meta?.changes ?? 0) > 0) {
      if (this.kvPrefetch?.has("cycle_lock")) this.kvPrefetch.set("cycle_lock", value);
      return true;
    }
    return false;
  }

  async releaseCycleLock(token?: string): Promise<void> {
    if (!token) {
      await this.setKV("cycle_lock", "0");
      return;
    }
    const res = await this.db
      .prepare("UPDATE kv SET value = '0' WHERE key = 'cycle_lock' AND value LIKE ?")
      .bind(`%:${token}`)
      .run();
    if (Number(res.meta?.changes ?? 0) > 0) {
      if (this.kvPrefetch?.has("cycle_lock")) this.kvPrefetch.set("cycle_lock", "0");
    }
  }

  /** True once the shopper has given any explicit signal (pref, feedback or mute). */
  async hasShopperSignals(): Promise<boolean> {
    const row = await this.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM preferences) + (SELECT COUNT(*) FROM feedback) + (SELECT COUNT(*) FROM mutes) AS n",
      )
      .first<{ n: number }>();
    return Number(row?.n ?? 0) > 0;
  }

  // ----------------------------------------------------------------- deals
  async getDeal(nodeId: number): Promise<DealRow | null> {
    return this.db.prepare("SELECT * FROM deals WHERE node_id = ?").bind(nodeId).first<DealRow>();
  }

  private dealInsertStatement(rec: LiveRecord, now: number): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO deals (node_id, title, permalink, deal_type, action, posted_ts, first_seen_at, merchant)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO NOTHING`,
      )
      .bind(
        rec.nodeId,
        rec.title,
        rec.permalink,
        rec.dealType,
        rec.action,
        rec.postedTs || null,
        now,
        extractMerchant(rec.title),
      );
  }

  /** Insert or ignore one deal. Returns true when it is new. */
  async upsertLiveDeal(rec: LiveRecord, now: number): Promise<boolean> {
    const res = await this.dealInsertStatement(rec, now).run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  /**
   * Insert a feed batch in as few D1 calls as possible. Returns the records that
   * were newly created (existing conflict-ignored rows are not refreshed).
   */
  async upsertLiveDeals(records: LiveRecord[], now: number): Promise<LiveRecord[]> {
    const inserted: LiveRecord[] = [];
    for (let i = 0; i < records.length; i += UPSERT_BATCH_SIZE) {
      const chunk = records.slice(i, i + UPSERT_BATCH_SIZE);
      const results = await this.db.batch(chunk.map((rec) => this.dealInsertStatement(rec, now)));
      results.forEach((res, idx) => {
        if (Number(res?.meta?.changes ?? 0) > 0) inserted.push(chunk[idx]);
      });
    }
    return inserted;
  }

  /**
   * Deals still awaiting classification, oldest first. Deals that already failed
   * a classifier call move behind fresh deals so one bad title cannot block the
   * queue (they are still retried and age out via maxAlertAgeSeconds).
   */
  async unclassifiedDeals(
    limit: number,
    now: number = Math.floor(Date.now() / 1000),
  ): Promise<DealRow[]> {
    const res = await this.db
      .prepare(
        `SELECT d.*, m.votes_up AS votes_up, m.votes_down AS votes_down,
                m.comment_count AS comment_count, m.click_count AS click_count,
                m.expires_at AS expires_at, m.expired_flag AS expired_flag,
                m.title_note AS title_note, m.image_url AS image_url, m.fetched_at AS meta_fetched_at
         FROM deals d
         LEFT JOIN deal_meta m ON m.node_id = d.node_id
         WHERE d.classified = 0 AND d.expired = 0
           AND (m.expires_at IS NULL OR m.expires_at > ?)
         ORDER BY (
           SELECT COUNT(*) FROM classifier_calls cc WHERE cc.node_id = d.node_id AND cc.ok = 0
         ) ASC, COALESCE(d.posted_ts, d.first_seen_at) ASC, d.node_id ASC
         LIMIT ?`,
      )
      .bind(now, limit)
      .all<DealRow>();
    return res.results ?? [];
  }

  /**
   * Store the latest RSS metadata snapshot for every parsed feed item. Rows are
   * only written when a field changed, or when fetched_at is old enough that
   * the row needs a freshness heartbeat. Pass `fetchedAtHeartbeatSeconds = 0`
   * to force fetched_at to refresh on every call.
   */
  async upsertDealMetadata(
    metas: DealMeta[],
    now: number,
    opts: { fetchedAtHeartbeatSeconds?: number } = {},
  ): Promise<{ updated: number; expired: number }> {
    if (metas.length === 0) return { updated: 0, expired: 0 };
    const heartbeat = Math.max(0, Math.floor(opts.fetchedAtHeartbeatSeconds ?? 0));
    const heartbeatBefore = heartbeat > 0 ? now - heartbeat : now;
    const statements: D1PreparedStatement[] = [];
    const metaResultIndexes: number[] = [];
    const expiredResultIndexes: number[] = [];
    for (const meta of metas) {
      const effectiveExpired =
        meta.expiredFlag || (meta.expiresAt !== null && meta.expiresAt <= now) ? 1 : 0;
      metaResultIndexes.push(statements.length);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO deal_meta (
               node_id, votes_up, votes_down, comment_count, click_count,
               expires_at, expired_flag, title_note, image_url, fetched_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id) DO UPDATE SET
               votes_up = excluded.votes_up,
               votes_down = excluded.votes_down,
               comment_count = excluded.comment_count,
               click_count = excluded.click_count,
               expires_at = excluded.expires_at,
               expired_flag = excluded.expired_flag,
               title_note = excluded.title_note,
               image_url = excluded.image_url,
               fetched_at = excluded.fetched_at
             WHERE deal_meta.votes_up IS NOT excluded.votes_up
                OR deal_meta.votes_down IS NOT excluded.votes_down
                OR deal_meta.comment_count IS NOT excluded.comment_count
                OR deal_meta.click_count IS NOT excluded.click_count
                OR deal_meta.expires_at IS NOT excluded.expires_at
                OR deal_meta.expired_flag IS NOT excluded.expired_flag
                OR deal_meta.title_note IS NOT excluded.title_note
                OR deal_meta.image_url IS NOT excluded.image_url
                OR deal_meta.fetched_at <= ?`,
          )
          .bind(
            meta.nodeId,
            meta.votesUp,
            meta.votesDown,
            meta.commentCount,
            meta.clickCount,
            meta.expiresAt,
            effectiveExpired,
            meta.titleNote.slice(0, 100),
            meta.imageUrl ?? null,
            now,
            heartbeatBefore,
          ),
      );
      if (effectiveExpired) {
        expiredResultIndexes.push(statements.length);
        statements.push(
          this.db
            .prepare("UPDATE deals SET expired = 1 WHERE node_id = ? AND expired = 0")
            .bind(meta.nodeId),
        );
      }
    }
    const results = await this.db.batch(statements);
    let updated = 0;
    for (const index of metaResultIndexes) {
      updated += Number(results[index]?.meta?.changes ?? 0);
    }
    let newlyExpired = 0;
    for (const index of expiredResultIndexes) {
      newlyExpired += Number(results[index]?.meta?.changes ?? 0);
    }
    return { updated, expired: newlyExpired };
  }

  /**
   * True when unclassified or due-pending deals lack fresh metadata, or when a
   * classified deal inside the community-hot window has no notification yet
   * (so its vote counts keep refreshing until it is pushed or the window ends).
   */
  async needsDealMetaRefresh(
    now: number,
    maxAgeSeconds: number,
    hotWindowSeconds = 0,
  ): Promise<boolean> {
    const staleBefore = now - maxAgeSeconds;
    const hotWindowStart = now - hotWindowSeconds;
    const row = await this.db
      .prepare(
        `SELECT 1 AS x FROM (
           SELECT 1 FROM deals d
           LEFT JOIN deal_meta m ON m.node_id = d.node_id
           WHERE d.classified = 0 AND d.expired = 0
             AND (m.node_id IS NULL OR m.fetched_at < ?)
           UNION ALL
           SELECT 1 FROM notifications n
           LEFT JOIN deal_meta m ON m.node_id = n.node_id
           WHERE n.status = 'pending' AND n.next_attempt_ts <= ?
             AND (m.node_id IS NULL OR m.fetched_at < ?)
           UNION ALL
           SELECT 1 FROM maybe_rechecks r
           LEFT JOIN deal_meta m ON m.node_id = r.node_id
           WHERE r.status = 'pending' AND r.recheck_at <= ?
             AND (m.node_id IS NULL OR m.fetched_at < ?)
           UNION ALL
           SELECT 1 FROM deals d
           JOIN classifications c ON c.node_id = d.node_id
           LEFT JOIN notifications n ON n.node_id = d.node_id
           WHERE n.node_id IS NULL AND d.expired = 0
             AND COALESCE(d.posted_ts, d.first_seen_at) >= ?
             AND ? > 0
         ) LIMIT 1`,
      )
      .bind(staleBefore, now, staleBefore, now, staleBefore, hotWindowStart, hotWindowSeconds)
      .first<{ x: number }>();
    return row !== null;
  }

  /** Classified, fresh-metadata, un-notified deals still inside the hot window. */
  async hotDiscoveryCandidates(
    now: number,
    windowSeconds: number,
    maxMetaAgeSeconds: number,
    minUpvotes: number,
    minNetVotes: number,
    limit = 50,
  ): Promise<HotDiscoveryCandidate[]> {
    const res = await this.db
      .prepare(
        `SELECT d.node_id AS node_id, d.title AS title, d.permalink AS permalink,
                d.merchant AS merchant, COALESCE(d.posted_ts, d.first_seen_at) AS posted_ts,
                c.verdict AS verdict, c.verdict_confidence AS verdict_confidence,
                c.match_score AS match_score, c.category AS category,
                m.votes_up AS votes_up, m.votes_down AS votes_down,
                m.comment_count AS comment_count, m.expires_at AS expires_at,
                m.fetched_at AS fetched_at, m.image_url AS image_url
         FROM deals d
         JOIN classifications c ON c.node_id = d.node_id
         JOIN deal_meta m ON m.node_id = d.node_id
         LEFT JOIN notifications n ON n.node_id = d.node_id
         WHERE n.node_id IS NULL
           AND c.verdict <> 'stale'
           AND d.expired = 0
           AND m.expired_flag = 0
           AND COALESCE(d.posted_ts, d.first_seen_at) >= ?
           AND m.fetched_at >= ?
           AND (m.expires_at IS NULL OR m.expires_at > ?)
           AND (
             COALESCE(m.votes_up, 0) >= ?
             OR (COALESCE(m.votes_up, 0) - COALESCE(m.votes_down, 0)) >= ?
           )
         ORDER BY d.posted_ts DESC, d.node_id DESC
         LIMIT ?`,
      )
      .bind(now - windowSeconds, now - maxMetaAgeSeconds, now, minUpvotes, minNetVotes, limit)
      .all<{
        node_id: number;
        title: string | null;
        permalink: string | null;
        merchant: string | null;
        posted_ts: number | null;
        verdict: Verdict;
        verdict_confidence: number | null;
        match_score: number | null;
        category: string | null;
        votes_up: number | null;
        votes_down: number | null;
        comment_count: number | null;
        expires_at: number | null;
        fetched_at: number | null;
        image_url: string | null;
      }>();
    return rowsOf(res).map((row) => ({
      nodeId: Number(row.node_id),
      title: row.title ?? "",
      permalink: row.permalink ?? "",
      merchant: row.merchant ?? "",
      postedTs: Number(row.posted_ts ?? 0),
      verdict: row.verdict,
      confidence: Number(row.verdict_confidence ?? 0),
      matchScore: Number(row.match_score ?? 0),
      category: row.category ?? "",
      votesUp: Number(row.votes_up ?? 0),
      votesDown: Number(row.votes_down ?? 0),
      commentCount: Number(row.comment_count ?? 0),
      expiresAt: row.expires_at ?? null,
      fetchedAt: Number(row.fetched_at ?? 0),
      imageUrl: row.image_url ?? null,
    }));
  }

  /** Bounded daily cleanup of operational history; user learning data untouched. */
  async runRetention(
    now: number,
    opts: {
      callsDays: number;
      notificationsDays: number;
      metaDays: number;
      priceDays?: number;
      dealsDays?: number;
      batchLimit?: number;
    },
  ): Promise<{
    calls: number;
    notifications: number;
    meta: number;
    prices: number;
    maybe: number;
    deals: number;
    classifications: number;
  }> {
    const limit = opts.batchLimit ?? 500;
    const statements: D1PreparedStatement[] = [];
    const callsCutoff = now - opts.callsDays * 86_400;
    const notesCutoff = now - opts.notificationsDays * 86_400;
    const metaCutoff = now - opts.metaDays * 86_400;
    const priceCutoff = now - (opts.priceDays ?? 0) * 86_400;
    const dealsCutoff = now - (opts.dealsDays ?? 0) * 86_400;
    const order: Array<
      "deals" | "classifications" | "calls" | "notifications" | "meta" | "prices" | "maybe"
    > = [];
    if ((opts.dealsDays ?? 0) > 0) {
      order.push("deals");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM deals WHERE node_id IN (
               SELECT d.node_id FROM deals d
               WHERE COALESCE(d.posted_ts, d.first_seen_at) < ?
                 AND NOT EXISTS (
                   SELECT 1 FROM notifications n WHERE n.node_id = d.node_id AND n.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM maybe_rechecks r WHERE r.node_id = d.node_id AND r.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM feedback f WHERE f.node_id = d.node_id
                 )
               LIMIT ?
             )`,
          )
          .bind(dealsCutoff, limit),
      );
      order.push("classifications");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM classifications WHERE node_id IN (
               SELECT c.node_id FROM classifications c
               WHERE NOT EXISTS (SELECT 1 FROM deals d WHERE d.node_id = c.node_id)
               LIMIT ?
             )`,
          )
          .bind(limit),
      );
    }
    if (opts.callsDays > 0) {
      order.push("calls");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM classifier_calls WHERE id IN (
               SELECT cc.id FROM classifier_calls cc
               WHERE cc.called_at < ?
                 AND (cc.node_id IS NULL OR EXISTS (
                   SELECT 1 FROM classifications c WHERE c.node_id = cc.node_id
                 ) OR NOT EXISTS (
                   SELECT 1 FROM deals d WHERE d.node_id = cc.node_id
                 ))
               LIMIT ?
             )`,
          )
          .bind(callsCutoff, limit),
      );
    }
    if (opts.notificationsDays > 0) {
      order.push("notifications");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM notifications WHERE node_id IN (
               SELECT node_id FROM notifications
               WHERE status <> 'pending' AND created_at < ?
               LIMIT ?
             )`,
          )
          .bind(notesCutoff, limit),
      );
    }
    if (opts.metaDays > 0) {
      order.push("meta");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM deal_meta WHERE node_id IN (
               SELECT m.node_id FROM deal_meta m
               WHERE m.fetched_at < ?
                 AND NOT EXISTS (
                   SELECT 1 FROM notifications n WHERE n.node_id = m.node_id AND n.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM maybe_rechecks r WHERE r.node_id = m.node_id AND r.status = 'pending'
                 )
               LIMIT ?
             )`,
          )
          .bind(metaCutoff, limit),
      );
    }
    if ((opts.priceDays ?? 0) > 0) {
      order.push("prices");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM product_prices WHERE product_key IN (
               SELECT product_key FROM product_prices WHERE last_seen_at < ? LIMIT ?
             )`,
          )
          .bind(priceCutoff, limit),
      );
    }
    if (opts.metaDays > 0) {
      order.push("maybe");
      statements.push(
        this.db
          .prepare(
            `DELETE FROM maybe_rechecks WHERE node_id IN (
               SELECT node_id FROM maybe_rechecks
               WHERE status <> 'pending' AND created_at < ? LIMIT ?
             )`,
          )
          .bind(metaCutoff, limit),
      );
    }
    const result = {
      calls: 0,
      notifications: 0,
      meta: 0,
      prices: 0,
      maybe: 0,
      deals: 0,
      classifications: 0,
    };
    if (statements.length === 0) return result;
    const results = await this.db.batch(statements);
    order.forEach((name, i) => {
      result[name] = Number(results[i]?.meta?.changes ?? 0);
    });
    return result;
  }

  // -------------------------------------------------------- classifications
  private classificationStatement(
    nodeId: number,
    result: ClassificationResult,
    now: number,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO classifications (
           node_id, verdict, verdict_confidence, category, match_score, match_confidence,
           model, latency_ms, input_tokens, output_tokens, raw, classified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           verdict = excluded.verdict,
           verdict_confidence = excluded.verdict_confidence,
           category = excluded.category,
           match_score = excluded.match_score,
           match_confidence = excluded.match_confidence,
           model = excluded.model,
           latency_ms = excluded.latency_ms,
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           raw = excluded.raw,
           classified_at = excluded.classified_at`,
      )
      .bind(
        nodeId,
        result.verdict,
        Number(result.confidence) || 0,
        result.category || "other",
        Number(result.matchScore) || 0,
        Number(result.confidence) || 0,
        result.model || "",
        Math.round(Number(result.latencyMs) || 0),
        Math.round(Number(result.inputTokens) || 0),
        Math.round(Number(result.outputTokens) || 0),
        JSON.stringify(result.raw ?? null),
        now,
      );
  }

  async saveClassification(
    nodeId: number,
    result: ClassificationResult,
    now: number,
  ): Promise<void> {
    await this.db.batch([
      this.classificationStatement(nodeId, result, now),
      this.markDealClassifiedStatement(nodeId),
    ]);
  }

  private markDealClassifiedStatement(nodeId: number): D1PreparedStatement {
    return this.db
      .prepare("UPDATE deals SET classified = 1 WHERE node_id = ? AND classified <> 1")
      .bind(nodeId);
  }

  private classifierCallStatement(
    nodeId: number | null,
    calledAt: number,
    ok: boolean,
    latencyMs: number | null,
    inputTokens: number | null,
    outputTokens: number | null,
    error: string | null,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO classifier_calls (node_id, called_at, ok, latency_ms, input_tokens, output_tokens, error)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        nodeId,
        calledAt,
        ok ? 1 : 0,
        latencyMs,
        inputTokens,
        outputTokens,
        error ? error.slice(0, 500) : null,
      );
  }

  async markStale(nodeId: number, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO classifications (node_id, verdict, model, classified_at)
           VALUES (?, 'stale', 'age_filter', ?)
           ON CONFLICT(node_id) DO NOTHING`,
        )
        .bind(nodeId, now),
      this.markDealClassifiedStatement(nodeId),
    ]);
  }

  /** Successful AI classifications since a timestamp (UTC-day budget guard). */
  async countSuccessfulClassificationsSince(sinceTs: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM classifier_calls WHERE ok = 1 AND called_at >= ?")
      .bind(sinceTs)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async recordClassifierCall(
    nodeId: number | null,
    calledAt: number,
    ok: boolean,
    latencyMs: number | null = null,
    inputTokens: number | null = null,
    outputTokens: number | null = null,
    error: string | null = null,
  ): Promise<void> {
    await this.classifierCallStatement(
      nodeId,
      calledAt,
      ok,
      latencyMs,
      inputTokens,
      outputTokens,
      error,
    ).run();
  }

  private enqueueNotificationStatement(
    nodeId: number,
    now: number,
    contextJson: string | null = null,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO notifications (node_id, status, attempts, created_at, next_attempt_ts, alert_context)
         VALUES (?, 'pending', 0, ?, ?, ?)
         ON CONFLICT(node_id) DO NOTHING`,
      )
      .bind(nodeId, now, now, contextJson);
  }

  private suppressedNotificationStatement(
    nodeId: number,
    now: number,
    reason: string,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO notifications (node_id, status, attempts, created_at, next_attempt_ts, error)
         VALUES (?, 'suppressed', 0, ?, ?, ?)
         ON CONFLICT(node_id) DO NOTHING`,
      )
      .bind(nodeId, now, now, reason.slice(0, 200));
  }

  /**
   * Persist one successful classification (call log + verdict + optional queue
   * entry) in a single D1 batch, so each deal costs one subrequest here.
   */
  async saveClassificationOutcome(
    nodeId: number,
    result: ClassificationResult,
    now: number,
    call: { latencyMs: number | null; inputTokens: number | null; outputTokens: number | null },
    queueNotification: boolean,
    suppressedReason?: string | null,
    contextJson: string | null = null,
  ): Promise<void> {
    const statements = [
      this.classifierCallStatement(
        nodeId,
        now,
        true,
        call.latencyMs,
        call.inputTokens,
        call.outputTokens,
        null,
      ),
      this.classificationStatement(nodeId, result, now),
      this.markDealClassifiedStatement(nodeId),
    ];
    if (queueNotification)
      statements.push(this.enqueueNotificationStatement(nodeId, now, contextJson));
    else if (suppressedReason)
      statements.push(this.suppressedNotificationStatement(nodeId, now, suppressedReason));
    await this.db.batch(statements);
  }

  // ---------------------------------------------------------- notifications
  async enqueueNotification(
    nodeId: number,
    now: number,
    contextJson: string | null = null,
  ): Promise<void> {
    await this.enqueueNotificationStatement(nodeId, now, contextJson).run();
  }

  /** Queue or revive a pending notification for a promoted maybe deal. */
  async enqueuePromotedNotification(
    nodeId: number,
    now: number,
    contextJson: string | null = null,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        `INSERT INTO notifications (node_id, status, attempts, created_at, next_attempt_ts, alert_context)
         VALUES (?, 'pending', 0, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           status = 'pending',
           attempts = 0,
           created_at = excluded.created_at,
           next_attempt_ts = excluded.next_attempt_ts,
           alert_context = excluded.alert_context,
           sent_at = NULL,
           message_id = NULL,
           error = NULL
         WHERE notifications.status <> 'sent'`,
      )
      .bind(nodeId, now, now, contextJson)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  /** Queue a discovery-lane notification once; supersede any pending maybe recheck. */
  async queueDiscoveryNotification(
    nodeId: number,
    now: number,
    contextJson: string,
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.enqueueNotificationStatement(nodeId, now, contextJson),
      this.db
        .prepare(
          "UPDATE maybe_rechecks SET status = 'discovery' WHERE node_id = ? AND status = 'pending'",
        )
        .bind(nodeId),
    ]);
    return Number(results[0]?.meta?.changes ?? 0) > 0;
  }

  async suppressDiscoveryNotification(nodeId: number, now: number, reason: string): Promise<void> {
    await this.suppressedNotificationStatement(nodeId, now, reason).run();
  }

  async scheduleMaybeRecheck(
    nodeId: number,
    now: number,
    recheckAt: number,
    info: {
      productKey?: string | null;
      priceCents?: number | null;
      previousBestPriceCents?: number | null;
      previousBestNodeId?: number | null;
    } = {},
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO maybe_rechecks (
           node_id, created_at, recheck_at, status, product_key, price_cents,
           previous_best_price_cents, previous_best_node_id, attempts
         ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, 0)
         ON CONFLICT(node_id) DO NOTHING`,
      )
      .bind(
        nodeId,
        now,
        recheckAt,
        info.productKey ?? null,
        info.priceCents ?? null,
        info.previousBestPriceCents ?? null,
        info.previousBestNodeId ?? null,
      )
      .run();
  }

  async dueMaybeRechecks(
    now: number,
    limit: number,
  ): Promise<
    Array<{
      nodeId: number;
      title: string;
      permalink: string;
      merchant: string;
      postedTs: number | null;
      expired: boolean;
      votesUp: number;
      votesDown: number;
      commentCount: number;
      expiresAt: number | null;
      fetchedAt: number | null;
      imageUrl: string | null;
      productKey: string | null;
      priceCents: number | null;
      previousBestPriceCents: number | null;
      previousBestNodeId: number | null;
      attempts: number;
    }>
  > {
    const res = await this.db
      .prepare(
        `SELECT r.node_id AS node_id, d.title AS title, d.permalink AS permalink, d.merchant AS merchant,
                COALESCE(d.posted_ts, d.first_seen_at) AS posted_ts,
                COALESCE(d.expired, 0) AS expired,
                m.votes_up AS votes_up, m.votes_down AS votes_down, m.comment_count AS comment_count,
                m.expires_at AS expires_at, m.fetched_at AS fetched_at, m.image_url AS image_url,
                r.product_key AS product_key, r.price_cents AS price_cents,
                r.previous_best_price_cents AS previous_best_price_cents,
                r.previous_best_node_id AS previous_best_node_id, r.attempts AS attempts
         FROM maybe_rechecks r
         JOIN deals d ON d.node_id = r.node_id
         LEFT JOIN deal_meta m ON m.node_id = r.node_id
         WHERE r.status = 'pending' AND r.recheck_at <= ?
         ORDER BY r.recheck_at ASC, r.node_id ASC LIMIT ?`,
      )
      .bind(now, limit)
      .all<{
        node_id: number;
        title: string;
        permalink: string;
        merchant: string;
        posted_ts: number | null;
        expired: number;
        votes_up: number | null;
        votes_down: number | null;
        comment_count: number | null;
        expires_at: number | null;
        fetched_at: number | null;
        image_url: string | null;
        product_key: string | null;
        price_cents: number | null;
        previous_best_price_cents: number | null;
        previous_best_node_id: number | null;
        attempts: number;
      }>();
    return rowsOf(res).map((row) => ({
      nodeId: Number(row.node_id),
      title: row.title ?? "",
      permalink: row.permalink ?? "",
      merchant: row.merchant ?? "",
      postedTs: row.posted_ts ?? null,
      expired: Number(row.expired) === 1,
      votesUp: Number(row.votes_up ?? 0),
      votesDown: Number(row.votes_down ?? 0),
      commentCount: Number(row.comment_count ?? 0),
      expiresAt: row.expires_at ?? null,
      fetchedAt: row.fetched_at ?? null,
      imageUrl: row.image_url ?? null,
      productKey: row.product_key ?? null,
      priceCents:
        row.price_cents === null || row.price_cents === undefined ? null : Number(row.price_cents),
      previousBestPriceCents:
        row.previous_best_price_cents === null || row.previous_best_price_cents === undefined
          ? null
          : Number(row.previous_best_price_cents),
      previousBestNodeId:
        row.previous_best_node_id === null || row.previous_best_node_id === undefined
          ? null
          : Number(row.previous_best_node_id),
      attempts: Number(row.attempts ?? 0),
    }));
  }

  async retryMaybeRecheck(nodeId: number, attempts: number, nextAt: number): Promise<void> {
    await this.db
      .prepare("UPDATE maybe_rechecks SET attempts = ?, recheck_at = ? WHERE node_id = ?")
      .bind(attempts, nextAt, nodeId)
      .run();
  }

  async markMaybeRecheck(nodeId: number, status: string): Promise<void> {
    await this.db
      .prepare("UPDATE maybe_rechecks SET status = ? WHERE node_id = ?")
      .bind(status, nodeId)
      .run();
  }

  async promoteClassificationToAlert(nodeId: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE classifications
         SET verdict = 'alert',
             verdict_confidence = CASE WHEN verdict_confidence < 0.7 THEN 0.7 ELSE verdict_confidence END,
             raw = json_set(CASE WHEN json_valid(raw) THEN raw ELSE '{}' END, '$.promoted_by_community', 1)
         WHERE node_id = ?`,
      )
      .bind(nodeId)
      .run();
  }

  /**
   * Sent alerts within the dedupe window plus all still-pending alerts (which
   * may be from this cycle or waiting on retries), newest first.
   */
  async loadRecentAlerts(sinceTs: number, limit = 100): Promise<AlertRef[]> {
    const res = await this.db
      .prepare(
        `SELECT n.node_id AS node_id, d.title AS title, d.merchant AS merchant
         FROM notifications n
         JOIN deals d ON d.node_id = n.node_id
         WHERE n.status = 'pending' OR (n.status = 'sent' AND n.sent_at >= ?)
         ORDER BY n.node_id DESC
         LIMIT ?`,
      )
      .bind(sinceTs, limit)
      .all<{ node_id: number; title: string; merchant: string }>();
    return rowsOf(res).map((row) => ({
      nodeId: Number(row.node_id),
      title: row.title ?? "",
      merchant: row.merchant ?? "",
    }));
  }

  /**
   * Due pending notifications joined with their deal/classification so the
   * flush loop needs no extra lookups per message (one D1 query total).
   */
  async dueNotificationsWithContext(now: number, limit: number): Promise<DueNotification[]> {
    const res = await this.db
      .prepare(
        `SELECT n.node_id AS node_id, n.attempts AS attempts, n.alert_context AS alert_context,
                COALESCE(d.expired, 0) AS expired, m.expires_at AS expires_at,
                d.title AS title, d.permalink AS permalink, d.merchant AS merchant, d.posted_ts AS posted_ts,
                c.verdict AS verdict, c.verdict_confidence AS verdict_confidence,
                c.category AS category, c.match_score AS match_score, c.raw AS raw
         FROM notifications n
         LEFT JOIN deals d ON d.node_id = n.node_id
         LEFT JOIN classifications c ON c.node_id = n.node_id
         LEFT JOIN deal_meta m ON m.node_id = n.node_id
         WHERE n.status = 'pending' AND n.next_attempt_ts <= ?
         ORDER BY
           CASE
             WHEN COALESCE(c.verdict, '') = 'alert' THEN 0
             WHEN instr(COALESCE(n.alert_context, ''), '"discovery":') > 0 THEN 1
             ELSE 2
           END ASC,
           COALESCE(c.match_score, 0) DESC,
           COALESCE(c.verdict_confidence, 0) DESC,
           n.created_at ASC,
           n.node_id ASC
         LIMIT ?`,
      )
      .bind(now, limit)
      .all<{
        node_id: number;
        attempts: number;
        alert_context: string | null;
        expired: number;
        expires_at: number | null;
        title: string | null;
        permalink: string | null;
        merchant: string | null;
        posted_ts: number | null;
        verdict: Verdict | null;
        verdict_confidence: number | null;
        category: string | null;
        match_score: number | null;
        raw: string | null;
      }>();
    return rowsOf(res).map((row) => {
      let extra: Partial<AlertContext> = {};
      if (row.alert_context) {
        try {
          const parsed = JSON.parse(row.alert_context) as Partial<AlertContext>;
          extra = {
            community: parsed.community ?? null,
            priceCents: parsed.priceCents ?? null,
            previousBestPriceCents: parsed.previousBestPriceCents ?? null,
            previousBestNodeId: parsed.previousBestNodeId ?? null,
            discovery: parsed.discovery ?? null,
            imageUrl: typeof parsed.imageUrl === "string" ? parsed.imageUrl : null,
          };
        } catch {
          extra = {};
        }
      }
      const ctx: AlertContext | null =
        row.verdict && row.title !== null
          ? {
              nodeId: Number(row.node_id),
              title: row.title,
              permalink: row.permalink ?? "",
              merchant: row.merchant ?? "",
              verdict: row.verdict,
              confidence: Number(row.verdict_confidence ?? 0),
              category: row.category ?? "",
              matchScore: Number(row.match_score ?? 0),
              postedTs: row.posted_ts ?? null,
              reason: reasonFromRaw(row.raw),
              ...extra,
            }
          : null;
      return {
        nodeId: Number(row.node_id),
        attempts: Number(row.attempts ?? 0),
        expired:
          Number(row.expired) === 1 ||
          (row.expires_at !== null &&
            row.expires_at !== undefined &&
            Number(row.expires_at) <= now),
        ctx,
      };
    });
  }

  async countPendingDueNotifications(now: number): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM notifications WHERE status = 'pending' AND next_attempt_ts <= ?",
      )
      .bind(now)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async markNotificationSummarized(
    nodeId: number,
    now: number,
    messageId: number | null = null,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE notifications
         SET status = 'summarized', sent_at = ?, attempts = attempts + 1, message_id = ?, error = NULL
         WHERE node_id = ?`,
      )
      .bind(now, messageId, nodeId)
      .run();
  }

  /** Mark a whole overflow batch summarized in one D1 batch (one subrequest). */
  async markNotificationsSummarized(
    nodeIds: number[],
    now: number,
    messageId: number | null = null,
  ): Promise<void> {
    if (nodeIds.length === 0) return;
    await this.db.batch(
      nodeIds.map((nodeId) =>
        this.db
          .prepare(
            `UPDATE notifications
             SET status = 'summarized', sent_at = ?, attempts = attempts + 1, message_id = ?, error = NULL
             WHERE node_id = ?`,
          )
          .bind(now, messageId, nodeId),
      ),
    );
  }

  async markNotificationsSuppressed(
    items: Array<{ nodeId: number; reason: string }>,
  ): Promise<void> {
    if (items.length === 0) return;
    await this.db.batch(
      items.map((item) =>
        this.db
          .prepare("UPDATE notifications SET status = 'suppressed', error = ? WHERE node_id = ?")
          .bind(item.reason.slice(0, 200), item.nodeId),
      ),
    );
  }

  async markNotificationsFailed(
    items: Array<{ nodeId: number; attempts: number; error: string }>,
  ): Promise<void> {
    if (items.length === 0) return;
    await this.db.batch(
      items.map((item) =>
        this.db
          .prepare(
            "UPDATE notifications SET status = 'failed', attempts = ?, error = ? WHERE node_id = ?",
          )
          .bind(item.attempts, item.error.slice(0, 500), item.nodeId),
      ),
    );
  }

  async countSentSince(ts: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE status = 'sent' AND sent_at >= ?")
      .bind(ts)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async countSentByVerdictSince(ts: number): Promise<{ total: number; nonAlert: number }> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN c.verdict IS NULL OR c.verdict <> 'alert' THEN 1 ELSE 0 END), 0) AS non_alert
         FROM notifications n
         LEFT JOIN classifications c ON c.node_id = n.node_id
         WHERE n.status = 'sent' AND n.sent_at >= ?`,
      )
      .bind(ts)
      .first<{ total: number; non_alert: number }>();
    return {
      total: Number(row?.total ?? 0),
      nonAlert: Number(row?.non_alert ?? 0),
    };
  }

  async getAlertContext(nodeId: number): Promise<AlertContext | null> {
    const row = await this.db
      .prepare(
        `SELECT d.node_id, d.title, d.permalink, d.merchant, d.posted_ts,
                c.verdict, c.verdict_confidence, c.category, c.match_score, c.raw AS raw,
                n.alert_context AS alert_context
         FROM deals d
         JOIN classifications c ON c.node_id = d.node_id
         LEFT JOIN notifications n ON n.node_id = d.node_id
         WHERE d.node_id = ?`,
      )
      .bind(nodeId)
      .first<{
        node_id: number;
        title: string;
        permalink: string;
        merchant: string;
        posted_ts: number | null;
        verdict: Verdict;
        verdict_confidence: number;
        category: string;
        match_score: number;
        raw: string | null;
        alert_context: string | null;
      }>();
    if (!row) return null;
    let extra: Partial<AlertContext> = {};
    if (row.alert_context) {
      try {
        const parsed = JSON.parse(row.alert_context) as Partial<AlertContext>;
        extra = {
          community: parsed.community ?? null,
          priceCents: parsed.priceCents ?? null,
          previousBestPriceCents: parsed.previousBestPriceCents ?? null,
          previousBestNodeId: parsed.previousBestNodeId ?? null,
          discovery: parsed.discovery ?? null,
          imageUrl: typeof parsed.imageUrl === "string" ? parsed.imageUrl : null,
        };
      } catch {
        extra = {};
      }
    }
    return {
      nodeId: Number(row.node_id),
      title: row.title ?? "",
      permalink: row.permalink ?? "",
      merchant: row.merchant ?? "",
      verdict: row.verdict,
      confidence: Number(row.verdict_confidence ?? 0),
      category: row.category ?? "",
      matchScore: Number(row.match_score ?? 0),
      postedTs: row.posted_ts ?? null,
      reason: reasonFromRaw(row.raw),
      ...extra,
    };
  }

  async markNotificationSent(nodeId: number, now: number, messageId: number | null): Promise<void> {
    await this.db
      .prepare(
        `UPDATE notifications
         SET status = 'sent', sent_at = ?, attempts = attempts + 1, message_id = ?, error = NULL
         WHERE node_id = ?`,
      )
      .bind(now, messageId, nodeId)
      .run();
  }

  async markNotificationRetry(
    nodeId: number,
    attempts: number,
    nextAttemptTs: number,
    error: string,
  ): Promise<void> {
    await this.db
      .prepare(
        "UPDATE notifications SET attempts = ?, next_attempt_ts = ?, error = ? WHERE node_id = ?",
      )
      .bind(attempts, nextAttemptTs, error.slice(0, 500), nodeId)
      .run();
  }

  async markNotificationFailed(nodeId: number, attempts: number, error: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE notifications SET status = 'failed', attempts = ?, error = ? WHERE node_id = ?",
      )
      .bind(attempts, error.slice(0, 500), nodeId)
      .run();
  }

  async markNotificationSuppressed(nodeId: number, reason: string): Promise<void> {
    await this.db
      .prepare("UPDATE notifications SET status = 'suppressed', error = ? WHERE node_id = ?")
      .bind(reason.slice(0, 200), nodeId)
      .run();
  }

  // --------------------------------------------------------------- feedback
  async upsertFeedback(nodeId: number, signal: FeedbackSignal, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO feedback (node_id, signal, created_at) VALUES (?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET signal = excluded.signal, created_at = excluded.created_at`,
        )
        .bind(nodeId, signal, now),
      this.kvUpsertStatement("shopper_signals_changed_at", String(now)),
    ]);
    if (this.kvPrefetch) this.kvPrefetch.set("shopper_signals_changed_at", String(now));
  }

  async getFeedback(nodeId: number): Promise<FeedbackRow | null> {
    return this.db
      .prepare("SELECT id, node_id, signal, created_at FROM feedback WHERE node_id = ?")
      .bind(nodeId)
      .first<FeedbackRow>();
  }

  async getLatestFeedbackWithDeal(): Promise<FeedbackWithDeal | null> {
    return this.db
      .prepare(
        `SELECT f.id, f.node_id, f.signal, f.created_at,
                COALESCE(d.title, '') AS title, COALESCE(d.merchant, '') AS merchant
         FROM feedback f
         LEFT JOIN deals d ON d.node_id = f.node_id
         ORDER BY f.created_at DESC, f.id DESC
         LIMIT 1`,
      )
      .first<FeedbackWithDeal>();
  }

  async deleteFeedback(id: number, now = Math.floor(Date.now() / 1000)): Promise<void> {
    const res = await this.db.prepare("DELETE FROM feedback WHERE id = ?").bind(id).run();
    if (Number(res.meta?.changes ?? 0) > 0) {
      await this.setKV("shopper_signals_changed_at", String(now));
    }
  }

  /** Signal counts across all stored feedback. */
  async feedbackCounts(): Promise<{ like: number; nope: number; mute: number }> {
    const res = await this.db
      .prepare("SELECT signal, COUNT(*) AS n FROM feedback GROUP BY signal")
      .all<{ signal: string; n: number }>();
    const counts = { like: 0, nope: 0, mute: 0 };
    for (const row of res.results ?? []) {
      if (row.signal === "like" || row.signal === "nope" || row.signal === "mute") {
        counts[row.signal] = Number(row.n ?? 0);
      }
    }
    return counts;
  }

  /** One classification plus its deal title and stored model reason (for /why). */
  async getClassificationDetail(nodeId: number): Promise<ClassificationDetail | null> {
    const row = await this.db
      .prepare(
        `SELECT c.node_id AS node_id, COALESCE(d.title, '') AS title, c.verdict AS verdict,
                c.verdict_confidence AS verdict_confidence, c.match_score AS match_score,
                c.category AS category, c.model AS model, c.classified_at AS classified_at, c.raw AS raw,
                n.status AS notification_status, n.error AS notification_error
         FROM classifications c
         LEFT JOIN deals d ON d.node_id = c.node_id
         LEFT JOIN notifications n ON n.node_id = c.node_id
         WHERE c.node_id = ?`,
      )
      .bind(nodeId)
      .first<{
        node_id: number;
        title: string;
        verdict: string;
        verdict_confidence: number;
        match_score: number;
        category: string;
        model: string;
        classified_at: number;
        raw: string;
        notification_status: string | null;
        notification_error: string | null;
      }>();
    if (!row) return null;
    let reason = "";
    try {
      const raw = JSON.parse(row.raw || "{}") as Record<string, unknown>;
      if (typeof raw.reason === "string") reason = raw.reason.trim();
    } catch {
      // ignore malformed raw payloads; verdict fields are still useful
    }
    return {
      nodeId: Number(row.node_id),
      title: row.title ?? "",
      verdict: String(row.verdict ?? ""),
      confidence: Number(row.verdict_confidence ?? 0),
      matchScore: Number(row.match_score ?? 0),
      category: String(row.category ?? ""),
      model: String(row.model ?? ""),
      classifiedAt: Number(row.classified_at ?? 0),
      reason,
      notificationStatus: row.notification_status ?? null,
      notificationError: row.notification_error ?? null,
    };
  }

  async listRecentFeedback(limit = 10): Promise<RecentFeedbackRow[]> {
    const res = await this.db
      .prepare(
        `SELECT f.node_id AS node_id, f.signal AS signal, f.created_at AS created_at,
                COALESCE(d.title, '') AS title
         FROM feedback f
         LEFT JOIN deals d ON d.node_id = f.node_id
         ORDER BY f.created_at DESC, f.id DESC
         LIMIT ?`,
      )
      .bind(limit)
      .all<{ node_id: number; signal: FeedbackSignal; created_at: number; title: string }>();
    return rowsOf(res).map((row) => ({
      nodeId: Number(row.node_id),
      signal: row.signal,
      createdAt: Number(row.created_at),
      title: row.title ?? "",
    }));
  }

  /** Wipe all learned signals (feedback, preferences, mutes) and return the removed counts. */
  async clearShopperSignals(
    now = Math.floor(Date.now() / 1000),
  ): Promise<{ feedback: number; preferences: number; mutes: number }> {
    const results = await this.db.batch([
      this.db.prepare("DELETE FROM feedback"),
      this.db.prepare("DELETE FROM preferences"),
      this.db.prepare("DELETE FROM mutes"),
      this.kvUpsertStatement("shopper_signals_changed_at", String(now)),
    ]);
    if (this.kvPrefetch) this.kvPrefetch.set("shopper_signals_changed_at", String(now));
    return {
      feedback: Number(results[0]?.meta?.changes ?? 0),
      preferences: Number(results[1]?.meta?.changes ?? 0),
      mutes: Number(results[2]?.meta?.changes ?? 0),
    };
  }

  /**
   * Everything the classifier prompt needs (prefs, feedback examples, learned
   * notes, muted keys) loaded in one D1 batch = one subrequest.
   */
  /**
   * Recent real (non-filter) verdicts joined with their deal titles for
   * near-identical-title reuse. Only rows newer than the shopper's latest
   * signal are eligible (callers filter with getLatestShopperSignalAt).
   */
  async loadVerdictCache(sinceTs: number, limit = 250): Promise<CachedVerdict[]> {
    const res = await this.db
      .prepare(
        `SELECT c.node_id AS node_id, c.verdict AS verdict,
                c.verdict_confidence AS verdict_confidence,
                c.category AS category, c.match_score AS match_score,
                c.model AS model, c.raw AS raw, c.classified_at AS classified_at,
                d.title AS title, d.merchant AS merchant
         FROM classifications c
         JOIN deals d ON d.node_id = c.node_id
         WHERE c.classified_at >= ?
           AND c.verdict IN ('alert', 'maybe', 'ignore')
           AND c.model NOT IN ('age_filter', 'mute_filter')
         ORDER BY c.classified_at DESC
         LIMIT ?`,
      )
      .bind(sinceTs, limit)
      .all<{
        node_id: number;
        verdict: Verdict;
        verdict_confidence: number;
        category: string;
        match_score: number;
        model: string;
        raw: string;
        classified_at: number;
        title: string;
        merchant: string;
      }>();
    return (res.results ?? []).map((row) => {
      let raw: unknown;
      try {
        raw = row.raw ? JSON.parse(row.raw) : null;
      } catch {
        raw = null;
      }
      return {
        nodeId: Number(row.node_id),
        title: row.title ?? "",
        merchant: row.merchant ?? "",
        classifiedAt: Number(row.classified_at ?? 0),
        result: {
          verdict: row.verdict,
          confidence: Number(row.verdict_confidence ?? 0),
          matchScore: Number(row.match_score ?? 0),
          category: row.category || "other",
          model: row.model || "",
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          raw,
        },
      };
    });
  }

  /** Latest time the shopper changed feedback, preferences or mutes. */
  async getLatestShopperSignalAt(): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT MAX(ts) AS ts FROM (
           SELECT MAX(created_at) AS ts FROM feedback
           UNION ALL SELECT MAX(created_at) FROM preferences
           UNION ALL SELECT MAX(created_at) FROM mutes
           UNION ALL SELECT CAST(value AS INTEGER) FROM kv WHERE key = 'shopper_signals_changed_at'
         )`,
      )
      .first<{ ts: number | null }>();
    return Number(row?.ts ?? 0);
  }

  async loadClassifierInputs(
    now: number,
    exampleLimit = 4,
    notesLimit = 3,
  ): Promise<ClassifierInputs> {
    const since = now - 30 * 86400;
    const [prefsRes, likesRes, dislikesRes, merchantsRes, categoriesRes, mutesRes] =
      await this.db.batch([
        this.db.prepare("SELECT kind, text FROM preferences ORDER BY created_at ASC, id ASC"),
        this.db
          .prepare(
            `SELECT d.title AS title FROM feedback f
           JOIN deals d ON d.node_id = f.node_id
           WHERE f.signal = 'like'
           ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
          )
          .bind(exampleLimit),
        this.db
          .prepare(
            `SELECT d.title AS title FROM feedback f
           JOIN deals d ON d.node_id = f.node_id
           WHERE f.signal IN ('nope', 'mute')
           ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
          )
          .bind(exampleLimit),
        this.db
          .prepare(
            `SELECT d.merchant AS merchant, COUNT(*) AS n,
                  SUM(CASE WHEN f.signal = 'like' THEN 1 ELSE 0 END) AS likes
           FROM feedback f
           JOIN deals d ON d.node_id = f.node_id
           WHERE f.created_at >= ? AND d.merchant <> ''
           GROUP BY LOWER(d.merchant)
           HAVING COUNT(*) >= 2
           ORDER BY n DESC
           LIMIT 10`,
          )
          .bind(since),
        this.db
          .prepare(
            `SELECT c.category AS category, COUNT(*) AS n,
                  SUM(CASE WHEN f.signal = 'like' THEN 1 ELSE 0 END) AS likes
           FROM feedback f
           JOIN classifications c ON c.node_id = f.node_id
           WHERE f.created_at >= ? AND f.signal IN ('like', 'nope') AND c.category <> ''
           GROUP BY c.category
           HAVING COUNT(*) >= 2
           ORDER BY n DESC
           LIMIT 10`,
          )
          .bind(since),
        this.db.prepare("SELECT merchant_key, expires_at FROM mutes"),
      ]);

    const want: string[] = [];
    const avoid: string[] = [];
    for (const row of rowsOf(prefsRes as D1Result<{ kind: "want" | "avoid"; text: string }>)) {
      if (row.kind === "want") want.push(row.text);
      else if (row.kind === "avoid") avoid.push(row.text);
    }

    const notes = [
      ...formatMerchantNotes(rowsOf(merchantsRes as D1Result<MerchantStat>), notesLimit),
      ...formatCategoryNotes(rowsOf(categoriesRes as D1Result<CategoryStat>), notesLimit),
    ].slice(0, notesLimit + 2);

    const muteRows = rowsOf(
      mutesRes as D1Result<{ merchant_key: string; expires_at: number | null }>,
    );
    return {
      want,
      avoid,
      learned: {
        likedExamples: rowsOf(likesRes as D1Result<{ title: string }>).map((r) => r.title),
        dislikedExamples: rowsOf(dislikesRes as D1Result<{ title: string }>).map((r) => r.title),
        notes,
      },
      mutedKeys: new Set(
        muteRows
          .filter((r) => r.expires_at === null || Number(r.expires_at) > now)
          .map((r) => r.merchant_key),
      ),
      hasMuteSignal: muteRows.length > 0,
    };
  }

  async getLearnedContext(now: number, exampleLimit = 4, notesLimit = 3): Promise<LearnedContext> {
    return (await this.loadClassifierInputs(now, exampleLimit, notesLimit)).learned;
  }

  // ---------------------------------------------------------- price history
  async loadProductPrices(keys: string[]): Promise<Map<string, ProductPrice>> {
    const out = new Map<string, ProductPrice>();
    const unique = [...new Set(keys)].filter((key) => key.length > 0);
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const res = await this.db
      .prepare(
        `SELECT product_key, product_label, first_seen_at, last_seen_at, last_price_cents,
                last_node_id, observations, best_seen_price_cents, best_seen_node_id, best_seen_at,
                previous_best_price_cents, previous_best_node_id
         FROM product_prices WHERE product_key IN (${placeholders})`,
      )
      .bind(...unique)
      .all<{
        product_key: string;
        product_label: string;
        first_seen_at: number;
        last_seen_at: number;
        last_price_cents: number;
        last_node_id: number;
        observations: number;
        best_seen_price_cents: number;
        best_seen_node_id: number;
        best_seen_at: number;
        previous_best_price_cents: number | null;
        previous_best_node_id: number | null;
      }>();
    for (const row of rowsOf(res)) {
      out.set(row.product_key, {
        productKey: row.product_key,
        productLabel: row.product_label ?? "",
        firstSeenAt: Number(row.first_seen_at),
        lastSeenAt: Number(row.last_seen_at),
        lastPriceCents: Number(row.last_price_cents),
        lastNodeId: Number(row.last_node_id),
        observations: Number(row.observations),
        bestSeenPriceCents: Number(row.best_seen_price_cents),
        bestSeenNodeId: Number(row.best_seen_node_id),
        bestSeenAt: Number(row.best_seen_at),
        previousBestPriceCents:
          row.previous_best_price_cents === null || row.previous_best_price_cents === undefined
            ? null
            : Number(row.previous_best_price_cents),
        previousBestNodeId:
          row.previous_best_node_id === null || row.previous_best_node_id === undefined
            ? null
            : Number(row.previous_best_node_id),
      });
    }
    return out;
  }

  async deleteProductPrice(productKey: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM product_prices WHERE product_key = ?")
      .bind(productKey)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  private priceUpsertStatement(p: ProductPrice): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO product_prices (
           product_key, product_label, first_seen_at, last_seen_at, last_price_cents,
           last_node_id, observations, best_seen_price_cents, best_seen_node_id, best_seen_at,
           previous_best_price_cents, previous_best_node_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(product_key) DO UPDATE SET
           product_label = excluded.product_label,
           first_seen_at = excluded.first_seen_at,
           last_seen_at = excluded.last_seen_at,
           last_price_cents = excluded.last_price_cents,
           last_node_id = excluded.last_node_id,
           observations = excluded.observations,
           best_seen_price_cents = excluded.best_seen_price_cents,
           best_seen_node_id = excluded.best_seen_node_id,
           best_seen_at = excluded.best_seen_at,
           previous_best_price_cents = excluded.previous_best_price_cents,
           previous_best_node_id = excluded.previous_best_node_id`,
      )
      .bind(
        p.productKey,
        p.productLabel,
        p.firstSeenAt,
        p.lastSeenAt,
        p.lastPriceCents,
        p.lastNodeId,
        p.observations,
        p.bestSeenPriceCents,
        p.bestSeenNodeId,
        p.bestSeenAt,
        p.previousBestPriceCents ?? null,
        p.previousBestNodeId ?? null,
      );
  }

  private maybeRecheckStatement(
    nodeId: number,
    now: number,
    recheckAt: number,
    info: {
      productKey?: string | null;
      priceCents?: number | null;
      previousBestPriceCents?: number | null;
      previousBestNodeId?: number | null;
    } = {},
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO maybe_rechecks (
           node_id, created_at, recheck_at, status, product_key, price_cents,
           previous_best_price_cents, previous_best_node_id, attempts
         ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, 0)
         ON CONFLICT(node_id) DO NOTHING`,
      )
      .bind(
        nodeId,
        now,
        recheckAt,
        info.productKey ?? null,
        info.priceCents ?? null,
        info.previousBestPriceCents ?? null,
        info.previousBestNodeId ?? null,
      );
  }

  async saveClassificationBatch(
    outcomes: Array<{
      nodeId: number;
      result: ClassificationResult;
      now: number;
      call: {
        latencyMs: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
      };
      queueNotification: boolean;
      suppressedReason?: string | null;
      contextJson?: string | null;
      skipCallLog?: boolean;
      maybeRecheckAt?: number | null;
      maybeInfo?: {
        productKey?: string | null;
        priceCents?: number | null;
        previousBestPriceCents?: number | null;
        previousBestNodeId?: number | null;
      };
    }>,
    priceUpdates: ProductPrice[] = [],
  ): Promise<void> {
    const statements: D1PreparedStatement[] = [];
    for (const o of outcomes) {
      if (!o.skipCallLog) {
        statements.push(
          this.classifierCallStatement(
            o.nodeId,
            o.now,
            true,
            o.call.latencyMs,
            o.call.inputTokens,
            o.call.outputTokens,
            null,
          ),
        );
      }
      statements.push(
        this.classificationStatement(o.nodeId, o.result, o.now),
        this.markDealClassifiedStatement(o.nodeId),
      );
      if (o.queueNotification) {
        statements.push(this.enqueueNotificationStatement(o.nodeId, o.now, o.contextJson ?? null));
      } else if (o.suppressedReason) {
        statements.push(this.suppressedNotificationStatement(o.nodeId, o.now, o.suppressedReason));
      }
      if (o.maybeRecheckAt !== null && o.maybeRecheckAt !== undefined) {
        statements.push(this.maybeRecheckStatement(o.nodeId, o.now, o.maybeRecheckAt, o.maybeInfo));
      }
    }
    for (const p of priceUpdates) statements.push(this.priceUpsertStatement(p));
    if (statements.length > 0) await this.db.batch(statements);
  }

  async savePriceUpdates(prices: ProductPrice[]): Promise<void> {
    if (prices.length === 0) return;
    await this.db.batch(
      prices.map((p) =>
        this.db
          .prepare(
            `INSERT INTO product_prices (
               product_key, product_label, first_seen_at, last_seen_at, last_price_cents,
               last_node_id, observations, best_seen_price_cents, best_seen_node_id, best_seen_at,
               previous_best_price_cents, previous_best_node_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(product_key) DO UPDATE SET
               product_label = excluded.product_label,
               first_seen_at = excluded.first_seen_at,
               last_seen_at = excluded.last_seen_at,
               last_price_cents = excluded.last_price_cents,
               last_node_id = excluded.last_node_id,
               observations = excluded.observations,
               best_seen_price_cents = excluded.best_seen_price_cents,
               best_seen_node_id = excluded.best_seen_node_id,
               best_seen_at = excluded.best_seen_at,
               previous_best_price_cents = excluded.previous_best_price_cents,
               previous_best_node_id = excluded.previous_best_node_id`,
          )
          .bind(
            p.productKey,
            p.productLabel,
            p.firstSeenAt,
            p.lastSeenAt,
            p.lastPriceCents,
            p.lastNodeId,
            p.observations,
            p.bestSeenPriceCents,
            p.bestSeenNodeId,
            p.bestSeenAt,
            p.previousBestPriceCents ?? null,
            p.previousBestNodeId ?? null,
          ),
      ),
    );
  }

  // ------------------------------------------------------------------ mutes
  async addMute(merchant: string, now: number, expiresAt: number | null = null): Promise<void> {
    const clean = merchant.trim().slice(0, 80);
    const key = merchantKey(clean);
    if (!key) return;
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO mutes (merchant_key, merchant, created_at, expires_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(merchant_key) DO UPDATE SET
             merchant = excluded.merchant,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at`,
        )
        .bind(key, clean, now, expiresAt),
      this.kvUpsertStatement("shopper_signals_changed_at", String(now)),
    ]);
    if (this.kvPrefetch) this.kvPrefetch.set("shopper_signals_changed_at", String(now));
  }

  async removeMute(merchant: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
    return this.removeMuteByKey(merchantKey(merchant), now);
  }

  async removeMuteByKey(key: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
    if (!key) return false;
    const res = await this.db.prepare("DELETE FROM mutes WHERE merchant_key = ?").bind(key).run();
    const removed = Number(res.meta?.changes ?? 0) > 0;
    if (removed) await this.setKV("shopper_signals_changed_at", String(now));
    return removed;
  }

  async listMutes(now: number = Math.floor(Date.now() / 1000)): Promise<MuteRow[]> {
    const res = await this.db
      .prepare(
        `SELECT merchant_key, merchant, created_at, expires_at FROM mutes
         WHERE expires_at IS NULL OR expires_at > ?
         ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(now)
      .all<MuteRow>();
    return res.results ?? [];
  }

  async isMuted(merchant: string, now: number = Math.floor(Date.now() / 1000)): Promise<boolean> {
    const key = merchantKey(merchant);
    if (!key) return false;
    const row = await this.db
      .prepare(
        "SELECT 1 AS x FROM mutes WHERE merchant_key = ? AND (expires_at IS NULL OR expires_at > ?)",
      )
      .bind(key, now)
      .first<{ x: number }>();
    return row !== null;
  }

  // ------------------------------------------------------------ preferences
  async addPreference(
    kind: "want" | "avoid",
    text: string,
    now: number,
  ): Promise<"added" | "exists" | "limit"> {
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 200);
    if (!clean) return "exists";
    const [existingRes, countRes] = await this.db.batch([
      this.db
        .prepare("SELECT 1 AS x FROM preferences WHERE kind = ? AND text = ? COLLATE NOCASE")
        .bind(kind, clean),
      this.db.prepare("SELECT COUNT(*) AS n FROM preferences WHERE kind = ?").bind(kind),
    ]);
    if (rowsOf(existingRes as D1Result<{ x: number }>).length > 0) return "exists";
    const count = rowsOf(countRes as D1Result<{ n: number }>)[0];
    if (Number(count?.n ?? 0) >= MAX_PREFERENCES_PER_KIND) return "limit";
    await this.db.batch([
      this.db
        .prepare("INSERT OR IGNORE INTO preferences (kind, text, created_at) VALUES (?, ?, ?)")
        .bind(kind, clean, now),
      this.kvUpsertStatement("shopper_signals_changed_at", String(now)),
    ]);
    if (this.kvPrefetch) this.kvPrefetch.set("shopper_signals_changed_at", String(now));
    return "added";
  }

  async removePreference(
    kind: "want" | "avoid",
    text: string,
    now = Math.floor(Date.now() / 1000),
  ): Promise<boolean> {
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 200);
    const res = await this.db
      .prepare("DELETE FROM preferences WHERE kind = ? AND text = ? COLLATE NOCASE")
      .bind(kind, clean)
      .run();
    const removed = Number(res.meta?.changes ?? 0) > 0;
    if (removed) await this.setKV("shopper_signals_changed_at", String(now));
    return removed;
  }

  async listPreferences(): Promise<{ want: string[]; avoid: string[] }> {
    const res = await this.db
      .prepare("SELECT kind, text FROM preferences ORDER BY created_at ASC, id ASC")
      .all<{ kind: "want" | "avoid"; text: string }>();
    const want: string[] = [];
    const avoid: string[] = [];
    for (const row of res.results ?? []) {
      if (row.kind === "want") want.push(row.text);
      else if (row.kind === "avoid") avoid.push(row.text);
    }
    return { want, avoid };
  }

  // ------------------------------------------------------------------ stats
  /** Activity counts for digests/summaries over [sinceTs, untilTs]. */
  async summarySince(sinceTs: number, untilTs: number): Promise<PeriodSummary> {
    const [dealsRes, sentRes, alertListRes, verdictsRes, feedbackRes, capRes, learningRes] =
      await this.db.batch([
        this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM deals WHERE first_seen_at >= ? AND first_seen_at <= ?",
          )
          .bind(sinceTs, untilTs),
        this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM notifications WHERE status = 'sent' AND sent_at >= ? AND sent_at <= ?",
          )
          .bind(sinceTs, untilTs),
        this.db
          .prepare(
            `SELECT n.node_id AS node_id, d.title AS title, d.permalink AS permalink
           FROM notifications n
           JOIN deals d ON d.node_id = n.node_id
           WHERE n.status = 'sent' AND n.sent_at >= ? AND n.sent_at <= ?
           ORDER BY n.sent_at DESC LIMIT 20`,
          )
          .bind(sinceTs, untilTs),
        this.db
          .prepare(
            `SELECT verdict, COUNT(*) AS n FROM classifications
           WHERE classified_at >= ? AND classified_at <= ? AND verdict IN ('alert', 'maybe', 'ignore')
           GROUP BY verdict`,
          )
          .bind(sinceTs, untilTs),
        this.db
          .prepare(
            "SELECT signal, COUNT(*) AS n FROM feedback WHERE created_at >= ? AND created_at <= ? GROUP BY signal",
          )
          .bind(sinceTs, untilTs),
        this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM notifications
           WHERE status = 'suppressed' AND error = 'daily push cap reached'
             AND created_at >= ? AND created_at <= ?`,
          )
          .bind(sinceTs, untilTs),
        this.db.prepare(
          `SELECT
             (SELECT value FROM kv WHERE key = 'learning_started_at') AS learning_started_at,
             (SELECT value FROM kv WHERE key = 'learning_completed') AS learning_completed,
             (SELECT COUNT(*) FROM feedback) AS total_feedback,
             (SELECT COUNT(*) FROM feedback WHERE signal = 'like') AS total_likes`,
        ),
      ]);
    const first = <T>(res: D1Result<T> | undefined): T | undefined => rowsOf(res)[0];
    const verdicts: Record<string, number> = {};
    for (const row of rowsOf(verdictsRes as D1Result<{ verdict: string; n: number }>)) {
      verdicts[row.verdict] = Number(row.n ?? 0);
    }
    const feedback = { like: 0, nope: 0, mute: 0 };
    for (const row of rowsOf(feedbackRes as D1Result<{ signal: string; n: number }>)) {
      if (row.signal === "like" || row.signal === "nope" || row.signal === "mute") {
        feedback[row.signal] = Number(row.n ?? 0);
      }
    }
    return {
      newDeals: Number(first(dealsRes as D1Result<{ n: number }>)?.n ?? 0),
      alertsSent: Number(first(sentRes as D1Result<{ n: number }>)?.n ?? 0),
      alerts: rowsOf(
        alertListRes as D1Result<{ node_id: number; title: string; permalink: string }>,
      ).map((row) => ({
        nodeId: Number(row.node_id),
        title: row.title ?? "",
        permalink: row.permalink ?? "",
      })),
      verdicts,
      feedback,
      suppressedByCap: Number(first(capRes as D1Result<{ n: number }>)?.n ?? 0),
      learningStartedAt: (() => {
        const raw = first(
          learningRes as D1Result<{ learning_started_at: string | null }>,
        )?.learning_started_at;
        if (raw === null || raw === undefined || raw === "") return null;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.floor(n) : null;
      })(),
      learningCompleted:
        first(learningRes as D1Result<{ learning_completed: string | null }>)?.learning_completed ??
        null,
      totalFeedback: Number(
        first(learningRes as D1Result<{ total_feedback: number }>)?.total_feedback ?? 0,
      ),
      totalLikes: Number(first(learningRes as D1Result<{ total_likes: number }>)?.total_likes ?? 0),
    };
  }

  async stats(now: number): Promise<Record<string, unknown>> {
    // One D1 batch keeps /stats fast instead of ~20 sequential round trips.
    const statements = [
      this.db.prepare("SELECT verdict, COUNT(*) AS n FROM classifications GROUP BY verdict"),
      this.db.prepare("SELECT status, COUNT(*) AS n FROM notifications GROUP BY status"),
      this.db.prepare(
        `SELECT COALESCE(NULLIF(c.category, ''), 'other') AS category,
                SUM(CASE WHEN f.signal = 'like' THEN 1 ELSE 0 END) AS likes,
                SUM(CASE WHEN f.signal = 'nope' THEN 1 ELSE 0 END) AS nopes
         FROM feedback f
         JOIN classifications c ON c.node_id = f.node_id
         GROUP BY c.category
         ORDER BY (likes + nopes) DESC, c.category ASC
         LIMIT 8`,
      ),
      this.db.prepare("SELECT COUNT(*) AS n FROM deals"),
      this.db.prepare("SELECT COUNT(*) AS n FROM deals WHERE classified = 0 AND expired = 0"),
      this.db
        .prepare("SELECT COUNT(*) AS n FROM notifications WHERE status = 'sent' AND sent_at >= ?")
        .bind(now - 86400),
      this.db
        .prepare("SELECT COUNT(*) AS n FROM classifier_calls WHERE called_at >= ?")
        .bind(now - 86400),
      this.db
        .prepare("SELECT COUNT(*) AS n FROM classifier_calls WHERE called_at >= ? AND ok = 0")
        .bind(now - 86400),
      this.db.prepare("SELECT COUNT(*) AS n FROM feedback"),
      this.db.prepare("SELECT COUNT(*) AS n FROM mutes"),
      this.db.prepare("SELECT COUNT(*) AS n FROM preferences"),
      this.db.prepare("SELECT COUNT(*) AS n FROM deal_meta"),
      this.db.prepare("SELECT COUNT(*) AS n FROM deal_meta WHERE fetched_at >= ?").bind(now - 900),
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM deal_meta WHERE expired_flag = 1 OR (expires_at IS NOT NULL AND expires_at <= ?)",
        )
        .bind(now),
      this.db.prepare("SELECT COUNT(*) AS n FROM product_prices"),
      this.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE error LIKE 'not a new low%'"),
      this.db.prepare("SELECT COUNT(*) AS n FROM maybe_rechecks WHERE status = 'pending'"),
      this.db.prepare("SELECT value FROM kv WHERE key = 'live_last_ts'"),
      this.db.prepare("SELECT value FROM kv WHERE key = 'learning_started_at'"),
      this.db.prepare(
        "SELECT COUNT(*) AS n FROM notifications WHERE alert_context LIKE '%\"discovery\":%'",
      ),
      this.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE signal = 'like'"),
      this.db.prepare("SELECT value FROM kv WHERE key = 'learning_completed'"),
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM notifications n
           LEFT JOIN classifications c ON c.node_id = n.node_id
           WHERE n.status = 'sent' AND n.sent_at >= ?
             AND (c.verdict IS NULL OR c.verdict <> 'alert')`,
        )
        .bind(now - 86400),
      this.db.prepare("SELECT value FROM kv WHERE key = 'alerts_paused_until'"),
      this.db.prepare("SELECT value FROM kv WHERE key = 'last_heartbeat_at'"),
    ];
    const results = await this.db.batch(statements);
    const rowsAt = <T>(index: number): T[] => (results[index]?.results as T[] | undefined) ?? [];
    const countAt = (index: number): number => Number(rowsAt<{ n: number }>(index)[0]?.n ?? 0);
    const intKvAt = (index: number): number | null => {
      const raw = rowsAt<{ value: string }>(index)[0]?.value;
      if (raw === undefined) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.floor(n) : null;
    };

    const verdicts: Record<string, number> = {};
    for (const row of rowsAt<{ verdict: string; n: number }>(0)) {
      verdicts[row.verdict] = Number(row.n);
    }
    const notifications: Record<string, number> = {};
    for (const row of rowsAt<{ status: string; n: number }>(1)) {
      notifications[row.status] = Number(row.n);
    }
    return {
      deals_total: countAt(3),
      unclassified: countAt(4),
      verdicts,
      notifications,
      sent_last_24h: countAt(5),
      classifier_calls_24h: countAt(6),
      classifier_failures_24h: countAt(7),
      feedback_total: countAt(8),
      mutes_total: countAt(9),
      preferences_total: countAt(10),
      meta_total: countAt(11),
      meta_fresh: countAt(12),
      meta_expired: countAt(13),
      prices_total: countAt(14),
      price_gated_total: countAt(15),
      maybe_pending: countAt(16),
      feedback_by_category: rowsAt(2),
      feedback_likes: countAt(20),
      learning_completed: rowsAt<{ value: string }>(21)[0]?.value ?? null,
      maybe_sent_24h: countAt(22),
      alerts_paused_until: intKvAt(23),
      last_heartbeat_at: intKvAt(24),
      live_last_ts: intKvAt(17),
      learning_started_at: intKvAt(18),
      discovery_total: countAt(19),
    };
  }
}
