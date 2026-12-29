import type { Facts } from "./scan/analyse";
import { getMeta, type ComponentRow, type VersionRow } from "./db";

// The JSON shapes here are the original tracker's, which scripts depend on. One difference: a release that has just
// been found has a null checksum until its download has been hashed.

export const HIDDEN = "com.microsoft.intuneMDMAgent"; // its download addresses aren't published
const mb = (bytes: number): number => Math.round((bytes / 1048576) * 100) / 100;
const titleCase = (s: string): string => s.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
export const lastPart = (id: string): string => id.split(".").pop() ?? id;
export const appName = (path: string | null): string | null => (path?.includes(".app") ? path.split("/").pop()!.replace(".app", "") : null);

type Names = ((id: string) => string) & { isSuite: (id: string) => boolean };
async function names(db: D1Database): Promise<Names> {
  const { results } = await db.prepare("SELECT identifier, name, type FROM tracked_apps").all<{ identifier: string; name: string; type: string }>();
  const suites = new Set(results.filter((r) => r.type === "suite").map((r) => r.identifier));
  const byId = new Map(results.map((r) => [r.identifier, r.name]));
  return Object.assign((id: string) => byId.get(id) || titleCase(lastPart(id).replaceAll("_", " ")), { isSuite: (id: string) => suites.has(id) });
}

function group(rows: ComponentRow[]): Map<number, ComponentRow[]> {
  const out = new Map<number, ComponentRow[]>();
  for (const r of rows) (out.get(r.version_id) ?? out.set(r.version_id, []).get(r.version_id)!).push(r);
  return out;
}

export async function stats(db: D1Database) {
  const row = await db.prepare("SELECT COUNT(DISTINCT package_identifier) AS apps, COUNT(*) AS versions FROM versions").first<{ apps: number; versions: number }>();
  return { apps_tracked: row?.apps ?? 0, total_versions: row?.versions ?? 0, last_check: await getMeta(db, "last_check") };
}

export async function apps(db: D1Database) {
  const name = await names(db);
  // SQLite returns the other columns from the row that has the MAX().
  const { results } = await db.prepare(
    `SELECT v.package_identifier AS id, MAX(v.first_detected) AS last_checked, v.download_url,
       (SELECT release_notes_url FROM tracked_apps t WHERE t.identifier = v.package_identifier LIMIT 1) AS notes
     FROM versions v GROUP BY v.package_identifier`,
  ).all<{ id: string; last_checked: string; download_url: string; notes: string | null }>();
  return results
    .map((r) => ({ id: r.id, name: name(r.id), last_checked: r.last_checked, download_url: r.download_url, release_notes_url: r.notes ?? "" }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function appVersions(db: D1Database, id: string) {
  const [v, c] = await db.batch([
    db.prepare("SELECT * FROM versions WHERE package_identifier = ? ORDER BY first_detected DESC").bind(id),
    db.prepare("SELECT * FROM components WHERE version != '0' AND version_id IN (SELECT id FROM versions WHERE package_identifier = ?) ORDER BY package_identifier").bind(id),
  ]);
  const components = group(c!.results as ComponentRow[]);
  return (v!.results as VersionRow[]).map((r) => {
    const hide = r.package_identifier === HIDDEN;
    return {
      id: r.id, first_detected: r.first_detected, download_url: hide ? "—" : r.download_url, actual_url: hide ? "—" : r.actual_url,
      version: r.version, size_bytes: r.size_bytes, size_mb: mb(r.size_bytes), checksum: hide ? "—" : r.checksum_sha256,
      package_identifier: r.package_identifier, app_path: r.app_path, bundle_id: r.bundle_id, num_files: r.num_files,
      install_kb: r.install_kb, last_modified: r.last_modified, etag: r.etag,
      components: (components.get(r.id) ?? []).map((x) => ({
        name: appName(x.app_path) ?? titleCase(lastPart(x.package_identifier).replaceAll("_", " ")),
        package_identifier: x.package_identifier, version: x.version, app_path: x.app_path, bundle_id: x.bundle_id,
        install_location: x.install_location, num_files: x.num_files, install_kb: x.install_kb,
      })),
    };
  });
}

export async function heatmap(db: D1Database, id: string) {
  const { results } = await db.prepare(
    "SELECT DATE(first_detected) AS date, COUNT(*) AS value FROM versions WHERE package_identifier = ? GROUP BY DATE(first_detected) ORDER BY date",
  ).bind(id).all<{ date: string; value: number }>();
  return results;
}

export async function allVersions(db: D1Database) {
  const name = await names(db);
  const { results } = await db.prepare("SELECT * FROM versions ORDER BY first_detected DESC").all<VersionRow>();
  return results.map((r) => {
    const hide = r.package_identifier === HIDDEN;
    return {
      id: r.id, app_name: name(r.package_identifier), package_identifier: r.package_identifier, first_detected: r.first_detected,
      download_url: hide ? "—" : r.download_url, actual_url: hide ? "—" : r.actual_url, version: r.version,
      size_bytes: r.size_bytes, checksum: hide ? "—" : r.checksum_sha256,
    };
  });
}

export interface LatestApp {
  name: string; package_identifier: string; type: string; version: string; detected: string; download_url: string; direct_url: string | null;
  size_bytes: number; size_mb: number; sha256: string | null; last_modified: string | null; etag: string | null;
  app_path?: string; bundle_id?: string | null; num_files?: number | null; install_kb?: number | null;
  components?: Array<{ name: string; package_identifier: string; version: string; bundle_id: string | null; app_path: string | null }>;
  component_count?: number;
  app_version?: string | null; app_build?: string | null; installer_type?: string | null; minimum_os?: string | null; architectures?: string[]; signed_by?: string | null; team_id?: string | null;
}

/** The newest release of every app, or of one. */
export async function latest(db: D1Database, only?: string): Promise<{ generated: string; apps: LatestApp[] }> {
  const name = await names(db);
  const newest = "SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY package_identifier ORDER BY first_detected DESC) AS n FROM versions WHERE ?1 IS NULL OR package_identifier = ?1) WHERE n = 1";
  const [v, c] = await db.batch([
    db.prepare(`SELECT * FROM versions WHERE id IN (${newest}) ORDER BY package_identifier`).bind(only ?? null),
    db.prepare(`SELECT * FROM components WHERE version != '0' AND version_id IN (${newest}) ORDER BY package_identifier`).bind(only ?? null),
  ]);
  const components = group(c!.results as ComponentRow[]);
  const list = (v!.results as VersionRow[]).map((r): LatestApp => {
    const hide = r.package_identifier === HIDDEN, suite = name.isSuite(r.package_identifier), facts = JSON.parse(r.facts ?? "{}") as Partial<Facts>;
    const parts = (components.get(r.id) ?? []).map((x) => ({
      name: appName(x.app_path) ?? lastPart(x.package_identifier), package_identifier: x.package_identifier, version: x.version,
      bundle_id: x.bundle_id, app_path: x.app_path,
    }));
    return {
      name: name(r.package_identifier), package_identifier: r.package_identifier, type: suite ? "suite" : "application",
      version: r.version, detected: r.first_detected, download_url: hide ? "—" : r.download_url, direct_url: hide ? "—" : r.actual_url,
      size_bytes: r.size_bytes, size_mb: mb(r.size_bytes), sha256: hide ? "—" : r.checksum_sha256, last_modified: r.last_modified, etag: r.etag,
      app_version: (!suite && facts.appVersion) || null, app_build: (!suite && facts.appBuild) || null, installer_type: facts.kind ?? null, minimum_os: facts.minOs ?? null, architectures: facts.archs ?? [], signed_by: facts.signer ?? null, team_id: facts.team ?? null,
      ...(!suite && r.app_path ? { app_path: r.app_path, bundle_id: r.bundle_id, num_files: r.num_files, install_kb: r.install_kb } : {}),
      ...(parts.length ? { components: parts, component_count: parts.length } : {}),
    };
  });
  return { generated: new Date().toISOString().slice(0, 19).replace("T", " "), apps: list };
}
