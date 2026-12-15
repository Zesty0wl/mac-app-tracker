import { latest, type LatestApp } from "./api";
import { log, now, setMeta } from "./db";

// While this copy runs beside another tracker, compare what they both say is current. Short-lived differences are
// normal (they scan at different times), so each one is recorded with when it appeared and when it went away.

interface Difference { identifier: string; field: string; theirs: string; ours: string }

const describe = (a: LatestApp): Record<string, string> => ({
  version: a.version,
  sha256: a.sha256 ?? "(not ready)",
  size_bytes: String(a.size_bytes),
  num_files: String(a.num_files ?? ""),
  components: (a.components ?? []).map((c) => `${c.package_identifier} ${c.version}`).sort().join(", "),
});

export function differences(theirs: LatestApp[], ours: LatestApp[]): Difference[] {
  const mine = new Map(ours.map((a) => [a.package_identifier, a]));
  const out: Difference[] = [];
  for (const t of theirs) {
    const o = mine.get(t.package_identifier);
    mine.delete(t.package_identifier);
    if (!o) { out.push({ identifier: t.package_identifier, field: "app", theirs: "tracked", ours: "missing" }); continue; }
    const a = describe(t), b = describe(o);
    // With different versions the other fields differ too, which would only be noise.
    const fields = a.version !== b.version ? ["version"] : Object.keys(a);
    for (const field of fields) if (a[field] !== b[field]) out.push({ identifier: t.package_identifier, field, theirs: a[field]!, ours: b[field]! });
  }
  for (const id of mine.keys()) out.push({ identifier: id, field: "app", theirs: "missing", ours: "tracked" });
  return out;
}

export async function compare(env: Env): Promise<void> {
  if (!env.COMPARE_URL) return;
  const res = await fetch(env.COMPARE_URL, { headers: { "User-Agent": "mac-app-tracker" }, cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    await res.body?.cancel();
    await log(env.DB, "WARN", "parity", `The other tracker answered HTTP ${res.status}`);
    return;
  }
  const theirs = (await res.json<{ apps: LatestApp[] }>()).apps;
  const ours = (await latest(env.DB)).apps;
  const at = now();
  const found = differences(theirs, ours);
  const { results: open } = await env.DB.prepare("SELECT id, identifier, field, theirs, ours FROM parity WHERE resolved_at IS NULL").all<Difference & { id: number }>();
  const key = (d: Difference) => JSON.stringify([d.identifier, d.field, d.theirs, d.ours]);
  const known = new Map(open.map((d) => [key(d), d.id]));
  const work: D1PreparedStatement[] = [];
  for (const d of found) {
    const id = known.get(key(d));
    known.delete(key(d));
    work.push(id
      ? env.DB.prepare("UPDATE parity SET last_seen = ? WHERE id = ?").bind(at, id)
      : env.DB.prepare("INSERT INTO parity (identifier, field, theirs, ours, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)").bind(d.identifier, d.field, d.theirs, d.ours, at, at));
  }
  for (const id of known.values()) work.push(env.DB.prepare("UPDATE parity SET resolved_at = ? WHERE id = ?").bind(at, id));
  const byId = new Map(ours.map((a) => [a.package_identifier, a]));
  for (const t of theirs) {
    const o = byId.get(t.package_identifier);
    // Imported history has the same detection time on both sides; releases found independently don't.
    if (o && o.version === t.version && o.detected !== t.detected)
      work.push(env.DB.prepare("INSERT OR IGNORE INTO parity_releases (identifier, version, ours_at, theirs_at) VALUES (?, ?, ?, ?)").bind(t.package_identifier, t.version, o.detected, t.detected));
  }
  if (work.length) await env.DB.batch(work);
  await setMeta(env.DB, "parity", JSON.stringify({ at, apps: theirs.length, differences: found.length }));
}
