/** Shared types for the ozb-deals Cloudflare Worker. */

export interface Env {
  DB: D1Database;
  AI: Ai;
  POLLER?: DurableObjectNamespace;

  // Vars (wrangler.toml [vars])
  LIVE_URL?: string;
  CLASSIFIER_MODEL?: string;
  CLASSIFY_CONCURRENCY?: string;
  FALLBACK_CLASSIFIER_MODEL?: string;
  ALERT_MIN_CONFIDENCE?: string;
  MAX_PUSHES_PER_DAY?: string;
  LEARNING_PHASE_DAYS?: string;
  HOT_WINDOW_MINUTES?: string;
  HOT_FAST_MINUTES?: string;
  HOT_MIN_UPVOTES?: string;
  HOT_FAST_NET_VOTES?: string;
  HOT_SLOW_NET_VOTES?: string;
  HOT_COMMENT_NET_VOTES?: string;
  HOT_MIN_COMMENTS?: string;
  HOT_CONTROVERSIAL_RATIO?: string;
  DUPLICATE_WINDOW_HOURS?: string;
  VERDICT_CACHE_HOURS?: string;
  PUBLIC_BASE_URL?: string;
  WEBHOOK_CHECK_INTERVAL_SECONDS?: string;
  HEALTH_ALERT_COOLDOWN_SECONDS?: string;
  TIMEZONE?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  DIGEST_HOUR?: string;
  WEEKLY_SUMMARY_DAY?: string;
  WEEKLY_SUMMARY_HOUR?: string;
  RSS_URL?: string;
  META_MAX_AGE_SECONDS?: string;
  META_REFRESH_MIN_SECONDS?: string;
  RETENTION_CALLS_DAYS?: string;
  RETENTION_NOTIFICATIONS_DAYS?: string;
  RETENTION_META_DAYS?: string;
  RETENTION_DEALS_DAYS?: string;
  PRICE_HISTORY_DAYS?: string;
  MAYBE_RECHECK_SECONDS?: string;
  MAX_ALERT_AGE_SECONDS?: string;
  INITIAL_LOOKBACK_SECONDS?: string;
  MAX_CLASSIFY_PER_CYCLE?: string;
  MAX_CLASSIFY_PER_DAY?: string;
  MAX_NOTIFY_PER_CYCLE?: string;
  MAX_PUSH_ATTEMPTS?: string;
  POLL_INTERVAL_SECONDS?: string;
  PROFILE_ABOUT?: string;
  PROFILE_WANT?: string;
  PROFILE_AVOID?: string;
  DRY_RUN?: string;

  // Secrets (wrangler secret put)
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ADMIN_KEY?: string;
}

export interface Profile {
  about: string;
  want: string[];
  avoid: string[];
}

export interface LiveRecord {
  nodeId: number;
  title: string;
  permalink: string;
  dealType: string;
  action: string;
  postedTs: number;
  author: string;
}

export interface LiveResponse {
  timestamp: number;
  records: LiveRecord[];
}

export type Verdict = "alert" | "maybe" | "ignore";
export type FeedbackSignal = "like" | "nope" | "mute";
export type DiscoveryTrigger = "upvotes" | "net_fast" | "net_slow" | "discussion";

export interface DiscoveryInfo {
  trigger: DiscoveryTrigger;
  controversial: boolean;
  votesUp: number;
  votesDown: number;
  commentCount: number;
  ageSeconds: number;
}

export interface ClassificationResult {
  verdict: Verdict;
  confidence: number;
  matchScore: number;
  category: string;
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  raw: unknown;
}

export interface DealRow {
  node_id: number;
  title: string;
  permalink: string;
  deal_type: string;
  action: string;
  posted_ts: number | null;
  first_seen_at: number;
  merchant: string;
  expired: number;
  // Joined from deal_meta (optional; absent until metadata is fetched).
  votes_up?: number | null;
  votes_down?: number | null;
  comment_count?: number | null;
  click_count?: number | null;
  expires_at?: number | null;
  expired_flag?: number | null;
  title_note?: string | null;
  image_url?: string | null;
  meta_fetched_at?: number | null;
}

export interface AlertContext {
  nodeId: number;
  title: string;
  permalink: string;
  merchant: string;
  verdict: Verdict;
  confidence: number;
  category: string;
  matchScore: number;
  postedTs: number | null;
  /** Short model explanation from the classification (untrusted text, escaped before display). */
  reason?: string | null;
  /** OzBargain-hosted image for the deal (validated RSS URL). */
  imageUrl?: string | null;
  community?: {
    votesUp: number;
    votesDown: number;
    commentCount: number;
    expiresAt: number | null;
    fetchedAt: number;
  } | null;
  priceCents?: number | null;
  previousBestPriceCents?: number | null;
  previousBestNodeId?: number | null;
  discovery?: DiscoveryInfo | null;
}

export interface LearnedContext {
  likedExamples: string[];
  dislikedExamples: string[];
  notes: string[];
}

/** Pending notification joined with its deal + classification (one D1 query). */
export interface DueNotification {
  nodeId: number;
  attempts: number;
  expired: boolean;
  ctx: AlertContext | null;
}

export interface CycleSummary {
  feed: string;
  new_deals: number;
  classified: number;
  alerts_queued: number;
  stale: number;
  skipped_muted: number;
  classifier_errors: number;
  notifications_sent: number;
  notifications_retrying: number;
  notifications_failed: number;
  notifications_suppressed: number;
  duplicates_suppressed: number;
  classify_budget_skipped: number;
  price_gated_suppressed: number;
  maybe_promoted: number;
  discovery_queued: number;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type?: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  date?: number;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}
