/** UTC, in the format the original tracker stored and its API returns (no trailing Z). */
export const now = (): string => new Date().toISOString().slice(0, -1);

export async function log(db: D1Database, level: "INFO" | "WARN" | "ERROR", source: string, message: string): Promise<void> {
  console.log(JSON.stringify({ level, source, message }));
  await db.prepare("INSERT INTO log (at, level, source, message) VALUES (?, ?, ?, ?)").bind(now(), level, source, message.slice(0, 2000)).run();
}

export async function setMeta(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2").bind(key, value).run();
}
export const getMeta = (db: D1Database, key: string): Promise<string | null> =>
  db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first<string>("value");

export interface TrackedApp {
  app_id: string; name: string; url: string; identifier: string; type: string; url_type: string;
}
export interface VersionRow {
  id: number; first_detected: string; download_url: string; actual_url: string | null; version: string; size_bytes: number;
  checksum_sha256: string | null; package_identifier: string; app_path: string | null; bundle_id: string | null;
  num_files: number | null; install_kb: number | null; last_modified: string | null; etag: string | null;
  /** JSON: see Facts in scan/analyse.ts. null until the installer has been read for them. */
  facts?: string | null;
}
export interface ComponentRow {
  version_id: number; package_identifier: string; version: string; app_path: string | null; bundle_id: string | null;
  install_location: string | null; num_files: number | null; install_kb: number | null;
}
