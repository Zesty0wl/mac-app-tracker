import { getMeta, log, now, setMeta, type TrackedApp, type VersionRow } from "./db";
import { daily } from "./maintenance";
import { notify } from "./notify";
import { isSigned, REMOVED } from "./releases";
import { analyse, kindOf, type Analysis } from "./scan/analyse";
import { resolve } from "./scan/resolve";
import { openRemote, UnsupportedError, USER_AGENT, type RemoteFile } from "./scan/source";

export interface Candidate {
  appId: string;
  appName: string;
  downloadUrl: string;
  /** Address before redirects: signed CDN addresses expire, this one doesn't. */
  sourceUrl: string;
  actualUrl: string;
  sizeBytes: number;
  etag: string | null;
  lastModified: string | null;
  analysis: Analysis;
}
export type ScanJob = { kind: "scan"; appId: string; force?: boolean } | { kind: "validate"; ids: number[] } | { kind: "notify" } | { kind: "daily" };
export interface ChecksumJob { versionId: number; candidate: Candidate }

export class ChangedError extends Error {}
const fileName = (url: string): string => decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function setScan(db: D1Database, appId: string, status: string, detail = ""): Promise<void> {
  const failed = status === "failed" ? 1 : 0;
  await db.prepare(
    `INSERT INTO app_scans (app_id, checked_at, status, detail, failures) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(app_id) DO UPDATE SET checked_at = ?2, status = ?3, detail = ?4, failures = CASE WHEN ?5 = 1 THEN failures + 1 ELSE 0 END`,
  ).bind(appId, now(), status, detail.slice(0, 500), failed).run();
}

/** Adds a release unless it's already recorded. Returns its id, and whether it's new. */
export async function insertVersion(db: D1Database, c: Candidate, checksum: string | null): Promise<{ id: number; isNew: boolean }> {
  const a = c.analysis;
  const same = checksum === null ? "size_bytes = ?3" : "checksum_sha256 = ?3";
  const key = checksum ?? c.sizeBytes;
  const find = () => db.prepare(`SELECT id FROM versions WHERE package_identifier = ?1 AND version = ?2 AND ${same} ORDER BY first_detected DESC`)
    .bind(a.packageIdentifier, a.version, key).first<number>("id");
  const existing = await find();
  if (existing !== null) return { id: existing, isNew: false };
  const row = await db.prepare(
    `INSERT INTO versions (first_detected, download_url, actual_url, version, size_bytes, checksum_sha256, package_identifier,
       app_path, bundle_id, num_files, install_kb, last_modified, etag, facts, announce_from)
     SELECT ?4, ?5, ?6, ?2, ?7, ?8, ?1, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
       -- Subscribers hear about a new version, but not about an app's first one or a rebuild of the current one.
       NULLIF((SELECT version FROM versions WHERE package_identifier = ?1 ORDER BY first_detected DESC, id DESC LIMIT 1), ?2)
     WHERE NOT EXISTS (SELECT 1 FROM versions WHERE package_identifier = ?1 AND version = ?2 AND ${same}) RETURNING id`,
  ).bind(a.packageIdentifier, a.version, key, now(), c.downloadUrl, c.actualUrl, c.sizeBytes, checksum, a.appPath, a.bundleId, a.numFiles, a.installKb, c.lastModified, c.etag, a.facts ? JSON.stringify(a.facts) : null)
    .first<number>("id");
  if (row === null) return { id: (await find())!, isNew: false };
  if (a.components.length) {
    const insert = db.prepare(`INSERT INTO components (version_id, package_identifier, version, app_path, bundle_id, install_location, num_files, install_kb) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    await db.batch(a.components.map((x) => insert.bind(row, x.packageIdentifier, x.version, x.appPath, x.bundleId, x.installLocation, x.numFiles, x.installKb)));
  }
  return { id: row, isNew: true };
}

/** Whether a download is one we've already recorded, going by its headers. */
export function isKnown(file: Pick<RemoteFile, "etag" | "lastModified" | "actualUrl" | "size">, recent: Array<Pick<VersionRow, "etag" | "last_modified" | "actual_url" | "size_bytes">>): boolean {
  return recent.some((r) =>
    (!!file.etag && file.etag === r.etag) ||
    (!!file.lastModified && file.lastModified === r.last_modified && file.size === r.size_bytes) ||
    (file.actualUrl === r.actual_url && file.size === r.size_bytes));
}

/** When the first file can't be read, another from the same release says what's in it. */
export async function examine(app: Pick<TrackedApp, "identifier" | "type">, urls: string[], first: RemoteFile): Promise<Analysis> {
  let problem: unknown;
  for (const [i, url] of urls.entries()) {
    try {
      const file = i === 0 ? first : await openRemote(url);
      const found = await analyse(file, app, fileName(file.actualUrl));
      // The release still offers the first file, so that's the kind to give.
      return i && found.facts ? { ...found, facts: { ...found.facts, kind: await kindOf(first) } } : found;
    } catch (e) {
      if (!(e instanceof UnsupportedError)) throw e;
      problem ??= e;
    }
  }
  throw problem;
}

export async function scanApp(env: Env, appId: string, force: boolean): Promise<string> {
  const app = await env.DB.prepare("SELECT app_id, name, url, identifier, type, url_type FROM tracked_apps WHERE app_id = ? AND enabled = 1").bind(appId).first<TrackedApp>();
  if (!app) return "skipped";
  const target = await resolve(app.url, app.url_type, env.GITHUB_TOKEN);
  const file = await openRemote(target.url);
  const { results: recent } = await env.DB.prepare(
    "SELECT id, version, etag, last_modified, actual_url, size_bytes, facts FROM versions WHERE package_identifier = ? ORDER BY first_detected DESC LIMIT 5",
  ).bind(app.identifier).all<VersionRow>();
  // A signed address stops working within hours, so keep the one that led to it.
  const actualUrl = isSigned(file.actualUrl) ? target.url : file.actualUrl;
  if (!force && isKnown(file, recent)) {
    // Mends releases recorded with a signed address, or marked as removed when it stopped working.
    if (actualUrl !== file.actualUrl && file.etag)
      await env.DB.prepare("UPDATE versions SET actual_url = ?1 WHERE package_identifier = ?2 AND etag = ?3 AND actual_url IS NOT ?1").bind(actualUrl, app.identifier, file.etag).run();
    // A release recorded before the tracker read these: look once.
    const newest = recent[0]!;
    if (newest.facts == null && isKnown(file, [newest])) {
      const facts = await examine(app, [target.url, ...target.alternates], file).then((a) => a.facts ?? {}, (e: unknown) => (e instanceof UnsupportedError ? {} : null));
      // null is a passing problem, such as the network: try again at the next check.
      if (facts) await env.DB.prepare("UPDATE versions SET facts = ? WHERE id = ?").bind(JSON.stringify(facts), newest.id).run();
    }
    await setScan(env.DB, appId, "unchanged");
    return "unchanged";
  }
  const started = Date.now();
  const analysis = await examine(app, [target.url, ...target.alternates], file);
  const candidate: Candidate = {
    appId, appName: app.name, // A feed is no use as a download link, so give the file it leads to.
    downloadUrl: app.url_type === "update_feed" ? target.url : app.url, sourceUrl: target.url, actualUrl,
    sizeBytes: file.size, etag: file.etag, lastModified: file.lastModified, analysis,
  };
  const { id, isNew } = await insertVersion(env.DB, candidate, null);
  if (isNew) await log(env.DB, "INFO", "scan", `New release: ${app.name} ${analysis.version} (${analysis.components.length} components, read in ${Date.now() - started} ms)`);
  // Known version, different headers (or a forced scan): the checksum shows whether the file was rebuilt.
  await env.CHECKSUMS.send({ versionId: id, candidate });
  await setScan(env.DB, appId, isNew ? "new" : "verifying", analysis.version);
  return isNew ? "new" : "verifying";
}

const HASH_BUFFER = 1024 * 1024;

/**
 * Hashes a download as it streams past, so the file can be any size. It reads into one reused buffer and waits for each
 * write: piping the body straight into the digest let chunks pile up and ran out of memory on multi-gigabyte files.
 */
export async function hashDownload(url: string, expectedSize: number): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" }, cache: "no-store" });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status} from ${new URL(res.url || url).host}`);
  }
  const length = Number(res.headers.get("content-length"));
  if (length && length !== expectedSize) {
    await res.body.cancel();
    throw new ChangedError("A different file is being served now");
  }
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  const reader = res.body.getReader({ mode: "byob" });
  let buffer = new ArrayBuffer(HASH_BUFFER);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.readAtLeast(HASH_BUFFER, new Uint8Array(buffer));
    if (value?.byteLength) {
      await writer.write(value);
      total += value.byteLength;
    }
    if (done || !value) break;
    buffer = value.buffer as ArrayBuffer; // reading hands the buffer over; take it back for the next read
  }
  await writer.close();
  if (total !== expectedSize) throw new Error(`Download ended early: ${total} of ${expectedSize} bytes`);
  return hex(await digest.digest);
}

export async function checksumRelease(env: Env, job: ChecksumJob): Promise<void> {
  const { candidate: c, versionId } = job;
  const label = `${c.appName} ${c.analysis.version}`;
  await env.DB.prepare("UPDATE versions SET checksum_attempts = checksum_attempts + 1 WHERE id = ?").bind(versionId).run();
  const started = Date.now();
  const sha = await hashDownload(c.sourceUrl, c.sizeBytes);
  const seconds = (Date.now() - started) / 1000;
  const speed = `${Math.round(c.sizeBytes / 1e6)} MB in ${seconds.toFixed(1)} s, ${(c.sizeBytes / 1e6 / Math.max(seconds, 0.001)).toFixed(0)} MB/s`;

  const stored = await env.DB.prepare("SELECT checksum_sha256 FROM versions WHERE id = ?").bind(versionId).first<string>("checksum_sha256");
  if (stored === null) {
    await env.DB.prepare("UPDATE versions SET checksum_sha256 = ? WHERE id = ?").bind(sha, versionId).run();
    await log(env.DB, "INFO", "checksum", `${label}: checksum added (${speed})`);
  } else if (stored === sha) {
    await env.DB.prepare("UPDATE versions SET etag = ?, last_modified = ?, actual_url = ? WHERE id = ?").bind(c.etag, c.lastModified, c.actualUrl, versionId).run();
    await log(env.DB, "INFO", "checksum", `${label}: checksum matches the stored one (${speed})`);
  } else {
    const { isNew } = await insertVersion(env.DB, c, sha);
    await log(env.DB, isNew ? "WARN" : "INFO", "checksum", `${label}: ${isNew ? "same version, rebuilt file: recorded as a new release" : "matches an earlier build"} (${speed})`);
  }
}

// ---- Download links ----

const GONE = [403, 404, 410];

async function status(url: string, init: RequestInit): Promise<number> {
  const res = await fetch(url, { ...init, headers: { "User-Agent": USER_AGENT, ...init.headers }, signal: AbortSignal.timeout(15_000) });
  await res.body?.cancel();
  return res.status;
}

/** Marks links as removed only when both a HEAD and a one-byte GET say so: some hosts reject HEAD. */
async function validate(db: D1Database, ids: number[]): Promise<void> {
  const { results } = await db.prepare(`SELECT id, actual_url FROM versions WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: number; actual_url: string }>();
  const gone: number[] = [];
  for (const { id, actual_url } of results) {
    try {
      if (!GONE.includes(await status(actual_url, { method: "HEAD" }))) continue;
      if (GONE.includes(await status(actual_url, { headers: { Range: "bytes=0-0" } }))) gone.push(id);
    } catch { /* a network problem says nothing about the link */ }
  }
  if (!gone.length) return;
  await db.batch(gone.map((id) => db.prepare("UPDATE versions SET actual_url = ? WHERE id = ?").bind(REMOVED, id)));
  await log(db, "INFO", "validate", `${gone.length} download link(s) no longer work`);
}

// ---- Schedule ----

const NOTIFY_DELAY = 20 * 60;

export async function startScan(env: Env, force = false, only?: string): Promise<number> {
  const { results } = await env.DB.prepare("SELECT app_id FROM tracked_apps WHERE enabled = 1 AND (?1 IS NULL OR app_id = ?1) ORDER BY app_id").bind(only ?? null).all<{ app_id: string }>();
  if (results.length) await env.SCANS.sendBatch(results.map((r) => ({ body: { kind: "scan", appId: r.app_id, force } satisfies ScanJob })));
  if (!only) await setMeta(env.DB, "last_check", now());
  // Subscribers are told in one go, once the scans and most checksums have finished.
  await env.SCANS.send({ kind: "notify" } satisfies ScanJob, { delaySeconds: NOTIFY_DELAY });
  return results.length;
}

/** Picks up releases whose checksum job died without reporting anything (the runtime stopping it, for example). */
export async function retryChecksums(env: Env): Promise<void> {
  const hourAgo = new Date(Date.now() - 3600_000).toISOString().slice(0, -1);
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT t.app_id FROM versions v JOIN tracked_apps t ON t.identifier = v.package_identifier
     WHERE v.checksum_sha256 IS NULL AND v.first_detected < ? AND v.checksum_attempts < 12 AND t.enabled = 1`,
  ).bind(hourAgo).all<{ app_id: string }>();
  for (const { app_id } of results) {
    await log(env.DB, "WARN", "checksum", `${app_id}: still no checksum after an hour, trying again`);
    await env.SCANS.send({ kind: "scan", appId: app_id, force: true } satisfies ScanJob);
  }
}

/** Links are checked once a day, spread over several jobs. */
export async function startValidation(env: Env): Promise<void> {
  const today = now().slice(0, 10);
  if ((await getMeta(env.DB, "last_validation")) === today) return;
  const { results } = await env.DB.prepare("SELECT id FROM versions WHERE actual_url LIKE 'http%' ORDER BY id").all<{ id: number }>();
  for (let i = 0; i < results.length; i += 50) {
    await env.SCANS.send({ kind: "validate", ids: results.slice(i, i + 50).map((r) => r.id) } satisfies ScanJob);
  }
  await setMeta(env.DB, "last_validation", today);
}

export async function handleScan(env: Env, message: Message<ScanJob>): Promise<void> {
  const job = message.body;
  try {
    if (job.kind === "validate") await validate(env.DB, job.ids);
    else if (job.kind === "notify") await notify(env);
    else if (job.kind === "daily") await daily(env);
    else await scanApp(env, job.appId, job.force ?? false);
    message.ack();
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const final = e instanceof UnsupportedError || message.attempts > 2;
    if (final && job.kind === "scan") {
      await setScan(env.DB, job.appId, "failed", detail);
      await log(env.DB, "ERROR", "scan", `${job.appId}: ${detail}`);
    } else if (final) await log(env.DB, "ERROR", job.kind, detail);
    if (final) message.ack(); else message.retry();
  }
}

export async function handleChecksum(env: Env, message: Message<ChecksumJob>): Promise<void> {
  const { candidate: c, versionId } = message.body;
  try {
    await checksumRelease(env, message.body);
    message.ack();
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    await log(env.DB, "WARN", "checksum", `${c.appName} ${c.analysis.version} (attempt ${message.attempts}): ${detail}`);
    if (e instanceof ChangedError) {
      // Replaced between the scan and the download: look again.
      await env.SCANS.send({ kind: "scan", appId: c.appId });
      message.ack();
    } else if (message.attempts > 3) {
      await log(env.DB, "ERROR", "checksum", `${c.appName} ${c.analysis.version}: gave up, version ${versionId} has no new checksum`);
      message.ack();
    } else message.retry();
  }
}
