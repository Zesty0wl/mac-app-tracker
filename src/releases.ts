import { appName, HIDDEN, lastPart } from "./api";
import type { Facts } from "./scan/analyse";
import { getMeta, type ComponentRow, type VersionRow } from "./db";

// What the public pages and feeds show about apps and their releases.

export const REMOVED = "[download removed]";

/** Some hosts redirect to an address with a signature that stops working within hours, so it isn't worth showing or keeping. */
export const isSigned = (url: string): boolean => /[?&](sig|signature|x-amz-signature|x-goog-signature)=/i.test(url);

export interface AppInfo {
  /** The last part of the app's address on this site. */
  slug: string;
  app_id: string | null;
  name: string;
  identifier: string;
  description: string;
  release_notes_url: string;
  type: string;
  tracked: boolean;
}
export interface Release {
  id: number;
  version: string;
  at: string;
  bytes: number;
  /** null until the download has been hashed. */
  sha256: string | null;
  /** This exact installer. null when it's gone, replaced at the same address, or not published. */
  direct: string | null;
  /** The vendor's own address, which always leads to the newest release. */
  permanent: string | null;
  bundleId: string | null;
  appPath: string | null;
  installKb: number | null;
  /** The date the vendor's server gives the file. */
  modified: string | null;
  parts: Array<{ name: string; version: string; id: string }>;
  facts: Partial<Facts>;
}
export interface AppRelease extends AppInfo { release: Release; check: Check }
/** How the hourly checks of an app are going. */
export interface Check { at: string | null; /** Failed checks in a row. */ failures: number }
/** One failure is usually a passing problem, so it takes a few before people are told. */
export const isFailing = (c: Check): boolean => c.failures >= 3;

type AppRow = { app_id: string; name: string; identifier: string; description: string; release_notes_url: string; type: string; enabled: number };
const slug = (id: string): string => id.toLowerCase();
const info = (a: AppRow): AppInfo => ({ slug: slug(a.app_id), app_id: a.app_id, name: a.name, identifier: a.identifier, description: a.description, release_notes_url: a.release_notes_url, type: a.type, tracked: !!a.enabled });

/** The end of an identifier reads as a name, unless it's only a version such as "v3". */
const ending = (id: string): string => (/\.v?\d+$/i.test(id) ? id.split(".").slice(-2).join(" ") : lastPart(id)).replaceAll("_", " ");
const part = (c: ComponentRow) => ({ name: appName(c.app_path) ?? ending(c.package_identifier), version: c.version, id: c.package_identifier });

function vendorDate(header: string | null): string | null {
  const time = Date.parse(header ?? "");
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Newest first. An older release at the same address as a newer one can't be downloaded any more. */
export function releases(rows: VersionRow[], components: ComponentRow[] = []): Release[] {
  const seen = new Set<string>(), parts = new Map<number, Release["parts"]>();
  for (const c of components) (parts.get(c.version_id) ?? parts.set(c.version_id, []).get(c.version_id)!).push(part(c));
  return rows.map((r) => {
    const hidden = r.package_identifier === HIDDEN, url = r.actual_url;
    const usable = !hidden && !!url && url.startsWith("http") && !isSigned(url) && !seen.has(url);
    if (url) seen.add(url);
    return {
      id: r.id, version: r.version, at: r.first_detected, bytes: r.size_bytes, sha256: hidden ? null : r.checksum_sha256,
      direct: usable ? url : null, permanent: hidden ? null : r.download_url,
      bundleId: r.bundle_id, appPath: r.app_path, installKb: r.install_kb, modified: vendorDate(r.last_modified), parts: parts.get(r.id) ?? [], facts: JSON.parse(r.facts ?? "{}") as Partial<Facts>,
    };
  });
}

/** Every app being checked that has a release, newest release first. */
export async function latestReleases(db: D1Database): Promise<{ apps: AppRelease[]; lastCheck: string | null }> {
  const [apps, versions] = await db.batch([
    db.prepare("SELECT t.app_id, t.name, t.identifier, t.description, t.release_notes_url, t.type, t.enabled, s.checked_at, s.failures FROM tracked_apps t LEFT JOIN app_scans s ON s.app_id = t.app_id WHERE t.enabled = 1"),
    db.prepare("SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY package_identifier ORDER BY first_detected DESC, id DESC) AS n FROM versions) WHERE n = 1 ORDER BY first_detected DESC, id DESC"),
  ]);
  const byId = new Map((apps!.results as Array<AppRow & { checked_at: string | null; failures: number | null }>).map((a) => [a.identifier, a]));
  const list = (versions!.results as VersionRow[]).flatMap((v) => {
    const a = byId.get(v.package_identifier);
    return a ? [{ ...info(a), release: releases([v])[0]!, check: { at: a.checked_at, failures: a.failures ?? 0 } }] : [];
  });
  return { apps: list, lastCheck: await getMeta(db, "last_check") };
}

// Earlier versions of the site accepted these in ?app=.
const ALIASES: Record<string, string> = { intune: HIDDEN };

/** Finds an app by its short ID or its package identifier, whatever the case. Apps no longer tracked keep their history. */
export async function findApp(db: D1Database, id: string): Promise<AppInfo | null> {
  const wanted = ALIASES[id.toLowerCase()] ?? id;
  const row = await db.prepare("SELECT app_id, name, identifier, description, release_notes_url, type, enabled FROM tracked_apps WHERE app_id = ?1 COLLATE NOCASE OR identifier = ?1 COLLATE NOCASE ORDER BY app_id = ?1 COLLATE NOCASE DESC LIMIT 1").bind(wanted).first<AppRow>();
  if (row) return info(row);
  const identifier = await db.prepare("SELECT package_identifier FROM versions WHERE package_identifier = ? COLLATE NOCASE LIMIT 1").bind(wanted).first<string>("package_identifier");
  return identifier ? { slug: slug(identifier), app_id: null, name: lastPart(identifier).replaceAll("_", " "), identifier, description: "", release_notes_url: "", type: "single", tracked: false } : null;
}

export async function lastCheck(db: D1Database, appId: string): Promise<Check> {
  const row = await db.prepare("SELECT checked_at, failures FROM app_scans WHERE app_id = ?").bind(appId).first<{ checked_at: string; failures: number }>();
  return { at: row?.checked_at ?? null, failures: row?.failures ?? 0 };
}

export async function history(db: D1Database, identifier: string): Promise<Release[]> {
  const [v, c] = await db.batch([
    db.prepare("SELECT * FROM versions WHERE package_identifier = ? ORDER BY first_detected DESC, id DESC").bind(identifier),
    db.prepare("SELECT * FROM components WHERE version != '0' AND version_id IN (SELECT id FROM versions WHERE package_identifier = ?) ORDER BY package_identifier").bind(identifier),
  ]);
  return releases(v!.results as VersionRow[], c!.results as ComponentRow[]);
}

/** The newest releases of every tracked app, for the feed. */
export async function recent(db: D1Database, limit: number): Promise<Array<AppInfo & { release: Release }>> {
  const [apps, versions] = await db.batch([
    db.prepare("SELECT app_id, name, identifier, description, release_notes_url, type, enabled FROM tracked_apps WHERE enabled = 1"),
    db.prepare("SELECT * FROM versions WHERE package_identifier IN (SELECT identifier FROM tracked_apps WHERE enabled = 1) ORDER BY first_detected DESC, id DESC LIMIT ?").bind(limit),
  ]);
  const byId = new Map((apps!.results as AppRow[]).map((a) => [a.identifier, info(a)]));
  const rows = versions!.results as VersionRow[], list = releases(rows);
  return rows.map((r, i) => ({ ...byId.get(r.package_identifier)!, release: list[i]! }));
}

/**
 * How well an app matches a search: 0 is best, null is no match. A name beats an identifier, which beats a description,
 * so "word" finds Microsoft Word before a suite that mentions it. site.js does the same in the browser.
 */
export function rank(a: AppInfo, search: string): number | null {
  const q = search.trim().toLowerCase().replace(/\s+/g, " "), name = a.name.toLowerCase(), ids = `${a.app_id ?? ""} ${a.identifier}`.toLowerCase(), more = a.description.toLowerCase();
  const one = (w: string): number | null => (name === w || ids.split(" ").includes(w) ? 0 : name.startsWith(w) ? 1 : ` ${name}`.includes(` ${w}`) ? 2 : name.includes(w) ? 3 : ids.includes(w) ? 4 : more.includes(w) ? 5 : null);
  const whole = one(q);
  if (whole !== null) return whole;
  const each = q.split(" ").map(one);
  return each.includes(null) ? null : Math.max(...each as number[]);
}
