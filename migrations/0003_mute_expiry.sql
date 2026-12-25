-- Optional expiry for temporary mutes (/mute <store> 7d). NULL = permanent.
ALTER TABLE mutes ADD COLUMN expires_at INTEGER;
