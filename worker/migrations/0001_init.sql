CREATE TABLE tracked_apps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  identifier TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'single',
  url_type TEXT NOT NULL DEFAULT 'direct',
  enabled INTEGER NOT NULL DEFAULT 1,
  release_notes_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- checksum_sha256 is NULL between a release being found and its download being hashed.
CREATE TABLE versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  first_detected TEXT NOT NULL,
  download_url TEXT NOT NULL,
  actual_url TEXT,
  version TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT,
  checksum_attempts INTEGER NOT NULL DEFAULT 0,
  package_identifier TEXT NOT NULL,
  app_path TEXT,
  bundle_id TEXT,
  num_files INTEGER,
  install_kb INTEGER,
  last_modified TEXT,
  etag TEXT
);
CREATE UNIQUE INDEX idx_versions_release ON versions(package_identifier, version, checksum_sha256);
CREATE INDEX idx_versions_detected ON versions(package_identifier, first_detected DESC);

CREATE TABLE components (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  package_identifier TEXT NOT NULL,
  version TEXT NOT NULL,
  app_path TEXT,
  bundle_id TEXT,
  install_location TEXT,
  num_files INTEGER,
  install_kb INTEGER
);
CREATE INDEX idx_components_version ON components(version_id);

CREATE TABLE app_scans (
  app_id TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Comparison with another running tracker (COMPARE_URL). One row per difference, closed when it goes away.
CREATE TABLE parity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identifier TEXT NOT NULL,
  field TEXT NOT NULL,
  theirs TEXT,
  ours TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX idx_parity_open ON parity(resolved_at);

-- Releases both trackers have found since the comparison started, and when each one found them.
CREATE TABLE parity_releases (
  identifier TEXT NOT NULL,
  version TEXT NOT NULL,
  ours_at TEXT NOT NULL,
  theirs_at TEXT NOT NULL,
  PRIMARY KEY (identifier, version)
);
