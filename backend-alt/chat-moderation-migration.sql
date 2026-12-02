-- Autumn Chat moderation migration
-- Run this once in the autumn-chat D1 Console after the existing chat schema.
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','admin'));
CREATE TABLE IF NOT EXISTS user_timeouts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  reason TEXT,
  moderator_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS user_timeouts_expiry_idx ON user_timeouts(expires_at);
UPDATE users SET role='admin' WHERE username='ebert_autumndev' COLLATE NOCASE;
