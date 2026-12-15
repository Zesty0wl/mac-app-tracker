import { getMeta } from "./db";

const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const time = (s: unknown): string => esc(String(s ?? "").slice(0, 16).replace("T", " "));
const table = (heads: string[], rows: string[][], empty: string): string => rows.length
  ? `<div class="wrap"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
  : `<p class="empty">${empty}</p>`;

export async function statusData(db: D1Database) {
  const [scans, open, closed, releases, logs] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT t.name, s.checked_at, s.status, s.detail, s.failures FROM tracked_apps t LEFT JOIN app_scans s ON s.app_id = t.app_id WHERE t.enabled = 1 ORDER BY s.status = 'failed' DESC, t.name"),
    db.prepare("SELECT identifier, field, theirs, ours, first_seen FROM parity WHERE resolved_at IS NULL ORDER BY first_seen"),
    db.prepare("SELECT identifier, field, theirs, ours, first_seen, resolved_at FROM parity WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 30"),
    db.prepare("SELECT identifier, version, ours_at, theirs_at FROM parity_releases ORDER BY ours_at DESC LIMIT 50"),
    db.prepare("SELECT at, level, source, message FROM log ORDER BY id DESC LIMIT 60"),
  ]);
  return {
    lastScan: await getMeta(db, "last_check"), comparison: JSON.parse((await getMeta(db, "parity")) ?? "null") as { at: string; apps: number; differences: number } | null,
    scans: scans!.results, open: open!.results, closed: closed!.results, releases: releases!.results, log: logs!.results,
  };
}

export async function statusPage(db: D1Database): Promise<string> {
  const d = await statusData(db);
  const c = d.comparison;
  const summary = !c ? "The trackers haven't been compared yet." : c.differences ? `${c.differences} difference${c.differences === 1 ? "" : "s"} across ${c.apps} apps.` : `All ${c.apps} apps match.`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Parallel run status</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem}h1{margin-bottom:.2rem}h2{margin-top:2.2rem;font-size:1.1rem}.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid #8884;vertical-align:top;overflow-wrap:anywhere}th{font-weight:600}.empty{opacity:.7}.lead{font-size:1.2rem}</style>
<h1>Parallel run</h1><p class="lead">${esc(summary)}</p><p>Compared ${c ? time(c.at) : "never"}. Last scan started ${d.lastScan ? time(d.lastScan) : "never"}. Times are UTC.</p>
<h2>Differences now</h2>${table(["App", "Field", "Docker", "Worker", "Since"], d.open.map((r) => [esc(r.identifier), esc(r.field), esc(r.theirs), esc(r.ours), time(r.first_seen)]), "None.")}
<h2>Releases found by both</h2>${table(["App", "Version", "Worker found it", "Docker found it"], d.releases.map((r) => [esc(r.identifier), esc(r.version), time(r.ours_at), time(r.theirs_at)]), "None since the run started.")}
<h2>Differences that went away</h2>${table(["App", "Field", "Docker", "Worker", "From", "To"], d.closed.map((r) => [esc(r.identifier), esc(r.field), esc(r.theirs), esc(r.ours), time(r.first_seen), time(r.resolved_at)]), "None.")}
<h2>Apps</h2>${table(["App", "Checked", "Result", "Detail"], d.scans.map((r) => [esc(r.name), time(r.checked_at), esc(r.status ?? "waiting"), esc(r.detail)]), "No apps.")}
<h2>Log</h2>${table(["Time", "Level", "Source", "Message"], d.log.map((r) => [time(r.at), esc(r.level), esc(r.source), esc(r.message)]), "Nothing logged.")}`;
}
