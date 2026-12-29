import { Hono } from "hono";
import { html } from "hono/html";
import { getMeta } from "./db";
import { clock, date, day, iso, minutesAgo } from "./format";
import { layout } from "./layout";
import { site } from "./site";

// Whether the checks are running, for anyone who relies on them. The details of a problem are on the admin pages.

interface Check { app_id: string; name: string; checked_at: string | null; status: string | null; failures: number | null; last_release: string | null }
const LATE = 2 * 3600_000 + 600_000; // checks are hourly, so by now two have been missed

export async function statusData(db: D1Database) {
  const { results } = await db.prepare(
    `SELECT t.app_id, t.name, s.checked_at, s.status, s.failures, (SELECT MAX(first_detected) FROM versions v WHERE v.package_identifier = t.identifier) AS last_release
     FROM tracked_apps t LEFT JOIN app_scans s ON s.app_id = t.app_id WHERE t.enabled = 1 ORDER BY COALESCE(s.status, '') = 'failed' DESC, t.name COLLATE NOCASE`,
  ).all<Check>();
  const last = await getMeta(db, "last_check"), failing = results.filter((r) => r.status === "failed").length, waiting = results.filter((r) => !r.status).length;
  const state = !last ? "waiting" : Date.now() - date(last).getTime() > LATE ? "late" : failing ? "partial" : "ok";
  return {
    state, last_check: last && iso(last), failing, waiting,
    apps: results.map((r) => ({ id: r.app_id, name: r.name, state: !r.status ? "waiting" : r.status === "failed" ? "failing" : "ok", checked_at: r.checked_at && iso(r.checked_at), last_release: r.last_release && iso(r.last_release) })),
  };
}

export const statusRoutes = new Hono<{ Bindings: Env }>()
  .get("/status.json", async (c) => c.json(await statusData(c.env.DB)))
  .get("/status", async (c) => {
    const d = await statusData(c.env.DB), s = site(c.env), n = d.apps.length;
    const [title, text] = {
      waiting: ["Nothing has been checked yet", "The first check hasn't run."],
      late: ["Checks are running late", "No check has started for more than two hours, so releases may be missing."],
      partial: [`${d.failing} of ${n} apps couldn't be checked`, "The others are fine. A failed check is tried again within the hour, and often works then."],
      ok: ["Everything is working", d.waiting ? `${n - d.waiting} of ${n} apps are being checked every hour. The rest are waiting for their first check.` : `All ${n} apps are being checked every hour.`],
    }[d.state]!;
    const tag = { ok: html`<span class="tag good">Working</span>`, failing: html`<span class="tag bad">Last check failed</span>`, waiting: html`<span class="tag">Waiting</span>` };
    return c.html(await layout(s, {
      title: "Tracker status", path: "/status", description: `Whether ${s.name} is checking for new releases, and when each app was last checked.`,
      body: html`<h1>${title!}</h1><p class="lead">${text!} ${d.last_check ? html`The last check started ${minutesAgo(d.last_check)}, at ${clock(d.last_check)}.` : ""}</p>
<div class="card"><div class="scroll"><table><thead><tr><th scope="col">App</th><th scope="col">State</th><th scope="col">Checked</th><th scope="col" class="extra">Last release</th></tr></thead><tbody>
${d.apps.map((a) => html`<tr><td><a href="${s.base}/app/${encodeURIComponent(a.id.toLowerCase())}">${a.name}</a></td><td>${tag[a.state as keyof typeof tag]}</td><td>${a.checked_at ? minutesAgo(a.checked_at) : "Not yet"}</td><td class="extra">${a.last_release ? day(a.last_release) : "None yet"}</td></tr>`)}</tbody></table></div></div>
<p class="muted">Also available as <a href="${s.base}/status.json">JSON</a>.</p>`,
    }));
  });
