-- Initial schema for ozb-deals-worker (Cloudflare D1 / SQLite).
-- All timestamps are unix seconds. Booleans are 0/1 integers.

CREATE TABLE IF NOT EXISTS deals (
    node_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    permalink TEXT NOT NULL,
    deal_type TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    posted_ts INTEGER,
    first_seen_at INTEGER NOT NULL,
    merchant TEXT NOT NULL DEFAULT '',
    expired INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS classifications (
    node_id INTEGER PRIMARY KEY,
    verdict TEXT NOT NULL,
    verdict_confidence REAL NOT NULL DEFAULT 0,
    category TEXT NOT NULL DEFAULT '',
    match_score REAL NOT NULL DEFAULT 0,
    match_confidence REAL NOT NULL DEFAULT 0,
    model TEXT NOT NULL DEFAULT '',
    latency_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    raw TEXT NOT NULL DEFAULT '',
    classified_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
    node_id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    next_attempt_ts INTEGER NOT NULL,
    sent_at INTEGER,
    message_id INTEGER,
    error TEXT
);

CREATE TABLE IF NOT EXISTS classifier_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id INTEGER,
    called_at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    latency_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    error TEXT
);

CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- One feedback signal per deal from Telegram buttons. Tapping again (or a later
-- command) updates the signal; /undo deletes the most recent row.
CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id INTEGER NOT NULL UNIQUE,
    signal TEXT NOT NULL CHECK (signal IN ('like', 'nope', 'mute')),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mutes (
    merchant_key TEXT PRIMARY KEY,
    merchant TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS preferences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('want', 'avoid')),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, text)
);

CREATE INDEX IF NOT EXISTS idx_notifications_pending
    ON notifications (status, next_attempt_ts);
CREATE INDEX IF NOT EXISTS idx_classifier_calls_called_at
    ON classifier_calls (called_at);
CREATE INDEX IF NOT EXISTS idx_feedback_created_at
    ON feedback (created_at);
