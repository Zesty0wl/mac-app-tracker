-- A release is announced by email when announce_from (the version it replaced) is set and announced_at isn't.
ALTER TABLE versions ADD COLUMN announce_from TEXT;
ALTER TABLE versions ADD COLUMN announced_at TEXT;

CREATE TABLE subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  confirmed INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  last_notification TEXT,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  last_reminder_at TEXT,
  bounce_count INTEGER NOT NULL DEFAULT 0,
  last_bounce_at TEXT,
  last_bounce_status TEXT,
  unsubscribe_token TEXT NOT NULL UNIQUE
);

-- A subscriber with no rows here gets every app. Rows outlive a deleted app on purpose: removing the last one
-- would turn "only that app" into "every app".
CREATE TABLE subscriptions (
  subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  PRIMARY KEY (subscriber_id, app_id)
) WITHOUT ROWID;

-- The apps someone picked wait here until they click the link, so nobody else can change their choices.
CREATE TABLE confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  apps TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_confirmations_subscriber ON confirmations(subscriber_id);

-- Unsubscribe links in emails sent by an earlier installation, which issued a new one for every email.
CREATE TABLE old_unsubscribe_tokens (
  token TEXT PRIMARY KEY,
  subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX idx_old_tokens_subscriber ON old_unsubscribe_tokens(subscriber_id);

-- Every email, written before it's sent. Bodies are rendered from kind and data when needed.
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subscriber_id INTEGER REFERENCES subscribers(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  error TEXT
);
CREATE INDEX idx_outbox_status ON outbox(status, updated_at);
CREATE INDEX idx_outbox_recipient ON outbox(recipient, created_at);

CREATE TABLE suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  identifier TEXT NOT NULL DEFAULT '',
  download_url TEXT NOT NULL DEFAULT '',
  release_notes_url TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  submitter_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  admin_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  alerted_at TEXT
);
CREATE TABLE suggestion_votes (
  suggestion_id INTEGER NOT NULL REFERENCES suggestions(id) ON DELETE CASCADE,
  voter TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (suggestion_id, voter)
) WITHOUT ROWID;

CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL) WITHOUT ROWID;
