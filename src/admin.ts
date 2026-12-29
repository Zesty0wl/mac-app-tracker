import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { html, raw } from "hono/html";
import { stats } from "./api";
import { getMeta, log, now } from "./db";
import { cadence, day, isQuiet } from "./format";
import { render, type MailKind } from "./emails";
import { startScan } from "./jobs";
import { layout, policy, type Markup } from "./layout";
import { allow, sha256, visitor } from "./limits";
import { enqueue } from "./mail";
import { maintainMailbox } from "./mailbox";
import { notify } from "./notify";
import { compare } from "./parity";
import { getSettings, saveSettings } from "./settings";
import { site } from "./site";
import { cleanEmail, deleteUnconfirmed, sendReminders, subscriberStats } from "./subscribers";
import { isWebAddress } from "./suggestions";

type App = { Bindings: Env };
type Form = Record<string, string | File>;
const LINKS: Array<[string, string]> = [["/admin", "Overview"], ["/admin/apps", "Apps"], ["/admin/suggestions", "Suggestions"], ["/admin/subscribers", "Subscribers"], ["/admin/email", "Email"], ["/admin/log", "Log"], ["/admin/sign-out", "Sign out"]];
const NOTES: Record<string, string> = { saved: "Saved.", deleted: "Deleted.", started: "Started. Results appear in the log.", queued: "Queued. It shows below once it has been handled." };

const COOKIE = "tracker_admin", HOURS = 12;

async function sign(env: Env, expires: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`session:${expires}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** Compares hashes, so the time taken says nothing about the secret. */
async function same(a: string, b: string): Promise<boolean> {
  const bytes = async (s: string) => new TextEncoder().encode(await sha256(s));
  return crypto.subtle.timingSafeEqual(await bytes(a), await bytes(b));
}
async function signedIn(c: Context<App>): Promise<boolean> {
  if (!c.env.ADMIN_TOKEN) return false;
  const header = c.req.header("authorization");
  if (header) return same(header, `Bearer ${c.env.ADMIN_TOKEN}`);
  const [expires, mac] = (getCookie(c, COOKIE) ?? "").split(".");
  return !!expires && !!mac && Number(expires) > Date.now() && (await same(mac, await sign(c.env, expires)));
}

const page = async (c: Context<App>, title: string, path: string, body: Markup, error = "", status: 200 | 400 = 200) => {
  const note = NOTES[c.req.query("done") ?? ""];
  return c.html(await layout(site(c.env), {
    title, path, links: LINKS, wide: true, private: true,
    body: html`<h1>${title}</h1>${error ? html`<p class="note bad" role="alert">${error}</p>` : note ? html`<p class="note" role="status">${note}</p>` : ""}${body}`,
  }), status);
};
const back = (c: Context<App>, path: string, done = "saved") => c.redirect(`${site(c.env).base}${path}?done=${done}`, 303);
const time = (v: unknown): string => (v ? String(v).slice(0, 16).replace("T", " ") : "");
const table = (heads: string[], rows: Markup[], empty: string): Markup =>
  rows.length ? html`<div class="scroll"><table><thead><tr>${heads.map((h) => html`<th scope="col">${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>` : html`<p class="muted">${empty}</p>`;
const tick = (name: string, label: string, on: boolean): Markup => html`<label class="check"><input type="checkbox" name="${name}" value="1" ${on ? raw("checked") : ""}> ${label}</label>`;
const number = (name: string, label: string, value: number): Markup => html`<div class="field"><label for="${name}">${label}</label><input type="number" min="1" max="365" id="${name}" name="${name}" value="${value}"></div>`;

const APP_FIELDS = [
  ["app_id", "ID", "lower-case letters, numbers, - and _; it can't be changed later"], ["name", "Name", ""], ["url", "Download address", ""],
  ["identifier", "Package or bundle identifier", ""], ["release_notes_url", "Release notes address", "optional"], ["description", "Description", "optional"],
] as const;
const URL_TYPES = { direct: "Installer, or a link that leads to one", metadata_json: "JSON with the download address", github_release: "Latest GitHub release", update_feed: "Update feed (RELEASES.json)" };

async function appForm(c: Context<App>, a: Record<string, unknown>, error = "") {
  const adding = !c.req.param("id"), from = String(a.from ?? "");
  const { base } = site(c.env);
  return page(c, adding ? "Add an app" : `Edit ${a.name}`, "/admin/apps", html`<form method="post" class="card" action="${base}/admin/apps/${adding ? "new" : c.req.param("id")}">
${APP_FIELDS.filter(([k]) => adding || k !== "app_id").map(([k, label, hint]) => html`<div class="field"><label for="${k}">${label} <small>${hint}</small></label><input id="${k}" name="${k}" value="${String(a[k] ?? "")}" ${["release_notes_url", "description"].includes(k) ? "" : raw("required")}></div>`)}
<div class="field"><label for="type">Contents</label><select id="type" name="type">${[["single", "One app"], ["suite", "A suite of apps"]].map(([v, l]) => html`<option value="${v!}" ${a.type === v ? raw("selected") : ""}>${l!}</option>`)}</select></div>
<div class="field"><label for="url_type">The download address is</label><select id="url_type" name="url_type">${Object.entries(URL_TYPES).map(([v, l]) => html`<option value="${v}" ${a.url_type === v ? raw("selected") : ""}>${l}</option>`)}</select></div>
${tick("enabled", "Check this app every hour", a.enabled !== 0 && a.enabled !== "")}${from ? html`<input type="hidden" name="from" value="${from}">` : ""}
<p class="row"><button>${adding ? "Add and check now" : "Save"}</button> <a href="${base}/admin/apps">Cancel</a></p></form>`, error, error ? 400 : 200);
}

async function checkApp(db: D1Database, f: Form, id: string | null): Promise<string> {
  const v = (k: string) => String(f[k] ?? "").trim();
  if (id === null && !/^[A-Za-z0-9_-]{1,60}$/.test(v("app_id"))) return "The ID can only have letters, numbers, - and _.";
  if (!v("name") || !v("identifier")) return "A name and an identifier are needed.";
  if (!isWebAddress(v("url"))) return "The download address must start with https://.";
  if (v("release_notes_url") && !isWebAddress(v("release_notes_url"))) return "The release notes address must start with https://.";
  if (!["single", "suite"].includes(v("type")) || !(v("url_type") in URL_TYPES)) return "Choose one of the listed types.";
  const clash = await db.prepare("SELECT name FROM tracked_apps WHERE (identifier = ?1 OR app_id = ?2) AND app_id != ?3").bind(v("identifier"), v("app_id"), id ?? "").first<string>("name");
  return clash ? `${clash} already uses that ID or identifier.` : "";
}

const signInPage = async (c: Context<App>, error = "") => c.html(await layout(site(c.env), {
  title: "Sign in", links: [], private: true,
  body: html`<h1>Sign in</h1>${error ? html`<p class="note bad" role="alert">${error}</p>` : ""}<form method="post" action="${site(c.env).base}/admin/sign-in" class="card"><div class="field"><label for="token">Admin token <small>the ADMIN_TOKEN secret</small></label><input type="password" id="token" name="token" required autocomplete="current-password"></div><button>Sign in</button></form>`,
}), error ? 401 : 200);

export const adminRoutes = new Hono<App>()
  // Browsers never add an Authorization header by themselves, so requests with one don't need the cross-site check.
  .use((c, next) => (c.req.header("authorization") ? next() : csrf()(c, next)))
  .get("/sign-in", (c) => signInPage(c))
  .post("/sign-in", async (c) => {
    const { address } = await visitor(c.env.DB, c.req.raw);
    if (!(await allow(c.env.DB, `sign-in:${address}`, 10, 900))) return signInPage(c, "Too many attempts. Try again in 15 minutes.");
    if (!c.env.ADMIN_TOKEN || !(await same(String((await c.req.parseBody()).token ?? ""), c.env.ADMIN_TOKEN))) {
      await log(c.env.DB, "WARN", "admin", "Sign-in with the wrong token");
      return signInPage(c, "That token isn't right.");
    }
    const expires = String(Date.now() + HOURS * 3600_000), path = `${site(c.env).base}/admin`;
    setCookie(c, COOKIE, `${expires}.${await sign(c.env, expires)}`, { path, httpOnly: true, secure: true, sameSite: "Strict", maxAge: HOURS * 3600 });
    await log(c.env.DB, "INFO", "admin", "Signed in");
    return c.redirect(path, 303);
  })
  .use(async (c, next) => {
    if (await signedIn(c)) { await next(); c.header("Cache-Control", "no-store"); return; }
    if (c.req.method === "GET" && !c.req.header("authorization")) return c.redirect(`${site(c.env).base}/admin/sign-in`, 303);
    return c.json({ error: "Unauthorised" }, 401);
  })
  .get("/sign-out", (c) => {
    deleteCookie(c, COOKIE, { path: `${site(c.env).base}/admin`, secure: true });
    return c.redirect(`${site(c.env).base}/`, 303);
  })
  // For scripts. ?force=1 re-reads and re-hashes every installer, ?app= limits it to one, ?compare=1 only compares, ?notify=1 only sends what's due.
  .post("/run", async (c) => {
    if (c.req.query("compare")) { await compare(c.env); return c.json({ compared: true }); }
    if (c.req.query("notify")) { await notify(c.env); return c.json({ notified: true }); }
    return c.json({ queued: await startScan(c.env, c.req.query("force") === "1", c.req.query("app")) });
  })

  .get("/", async (c) => {
    const [tracker, people, problems, recent, dates] = await Promise.all([
      stats(c.env.DB), subscriberStats(c.env.DB),
      c.env.DB.prepare("SELECT t.app_id, t.name, s.checked_at, s.detail, s.failures FROM app_scans s JOIN tracked_apps t ON t.app_id = s.app_id WHERE s.status = 'failed' AND t.enabled = 1 ORDER BY t.name").all<{ app_id: string; name: string; checked_at: string; detail: string; failures: number }>(),
      c.env.DB.prepare("SELECT at, level, source, message FROM log ORDER BY id DESC LIMIT 15").all<LogRow>(),
      c.env.DB.prepare("SELECT t.app_id, t.name, json_group_array(v.first_detected) AS dates FROM tracked_apps t JOIN versions v ON v.package_identifier = t.identifier WHERE t.enabled = 1 GROUP BY t.app_id ORDER BY t.name").all<{ app_id: string; name: string; dates: string }>(),
    ]);
    const { base } = site(c.env);
    // An address that stops being updated never fails, so silence is the only sign.
    const quiet = dates.results.map((a) => ({ ...a, list: (JSON.parse(a.dates) as string[]).sort() })).map((a) => ({ ...a, last: a.list.at(-1)!, every: cadence(a.list) })).filter((a) => isQuiet(a.list) && !problems.results.some((p) => p.app_id === a.app_id));
    return page(c, "Overview", "/admin", html`<div class="stats"><div>Apps<b>${tracker.apps_tracked}</b></div><div>Releases<b>${tracker.total_versions}</b></div><div>Subscribers<b>${people.active_subscribers}</b></div><div>Last check (UTC)<b>${time(tracker.last_check).slice(11) || "Never"}</b></div></div>
<section class="card"><h2>Apps with problems</h2>${table(["App", "Checked", "Failures in a row", "Problem"], problems.results.map((r) => html`<tr><td><a href="${base}/admin/apps/${r.app_id}">${r.name}</a></td><td>${time(r.checked_at)}</td><td>${r.failures}</td><td>${r.detail}</td></tr>`), "None.")}</section>
${quiet.length ? html`<section class="card"><h2>Unusually quiet</h2><p class="muted">Nothing new for at least three months, though the checks work. The vendor may have moved the download, so it's worth comparing with their website.</p>${table(["App", "Last release", "Usually"], quiet.map((a) => html`<tr><td><a href="${base}/admin/apps/${a.app_id}">${a.name}</a></td><td>${day(a.last)}</td><td>${a.every ? `About every ${a.every} days` : "Not enough releases to say"}</td></tr>`), "")}</section>` : ""}
<section class="card"><h2>Recent activity</h2>${logTable(recent.results)}<form method="post" action="${base}/admin/scan"><p><button class="quiet">Check every app now</button></p></form></section>`);
  })
  .post("/scan", async (c) => { await startScan(c.env); return back(c, "/admin", "started"); })

  .get("/apps", async (c) => {
    const { base } = site(c.env);
    const { results } = await c.env.DB.prepare("SELECT t.app_id, t.name, t.identifier, t.enabled, s.status, s.checked_at, (SELECT version FROM versions v WHERE v.package_identifier = t.identifier ORDER BY first_detected DESC, id DESC LIMIT 1) AS version FROM tracked_apps t LEFT JOIN app_scans s ON s.app_id = t.app_id ORDER BY t.name COLLATE NOCASE").all<Record<string, string | number | null>>();
    return page(c, "Apps", "/admin/apps", html`<p><a class="button" href="${base}/admin/apps/new">Add an app</a></p><div class="card">${table(["App", "Newest version", "Last check (UTC)", "State", "Actions"], results.map((a) => html`<tr><td><a href="${base}/app/${String(a.app_id).toLowerCase()}"><strong>${a.name}</strong></a><br><span class="muted">${a.identifier}</span></td><td>${a.version ?? "None yet"}</td><td>${time(a.checked_at)}</td>
<td>${a.enabled ? (a.status === "failed" ? html`<span class="tag bad">Failing</span>` : html`<span class="tag good">On</span>`) : html`<span class="tag">Off</span>`}</td>
<td><div class="row"><a class="button quiet small" href="${base}/admin/apps/${a.app_id}">Edit</a>${a.enabled ? html`<form method="post" action="${base}/admin/apps/${a.app_id}/check"><button class="quiet small">Check now</button></form>` : ""}<form method="post" action="${base}/admin/apps/${a.app_id}/delete"><button class="danger small" data-ask="Stop tracking ${a.name}? Its release history is kept.">Delete</button></form></div></td></tr>`), "No apps yet.")}</div>`);
  })
  .get("/apps/new", async (c) => {
    const from = c.req.query("from");
    const s = from ? await c.env.DB.prepare("SELECT name, identifier, download_url AS url, release_notes_url, description FROM suggestions WHERE id = ?").bind(from).first<Record<string, string>>() : null;
    return appForm(c, s ? { ...s, from, app_id: s.name!.toLowerCase().replace(/[^a-z0-9]+/g, "") } : {});
  })
  .post("/apps/new", async (c) => {
    const f = await c.req.parseBody() as Form, error = await checkApp(c.env.DB, f, null);
    if (error) return appForm(c, { ...f, enabled: f.enabled ?? "" }, error);
    const v = (k: string) => String(f[k] ?? "").trim();
    await c.env.DB.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, description, type, url_type, enabled, release_notes_url, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)")
      .bind(v("app_id"), v("name"), v("url"), v("identifier"), v("description"), v("type"), v("url_type"), f.enabled ? 1 : 0, v("release_notes_url"), now()).run();
    if (f.from) await c.env.DB.prepare("UPDATE suggestions SET status = 'tracked', updated_at = ? WHERE id = ?").bind(now(), v("from")).run();
    await log(c.env.DB, "INFO", "admin", `Added ${v("name")}`);
    if (f.enabled) await startScan(c.env, false, v("app_id"));
    return back(c, "/admin/apps");
  })
  .get("/apps/:id", async (c) => {
    const a = await c.env.DB.prepare("SELECT * FROM tracked_apps WHERE app_id = ?").bind(c.req.param("id")).first();
    return a ? appForm(c, a) : c.notFound();
  })
  .post("/apps/:id", async (c) => {
    const id = c.req.param("id"), f = await c.req.parseBody() as Form, error = await checkApp(c.env.DB, f, id);
    if (error) return appForm(c, { ...f, enabled: f.enabled ?? "" }, error);
    const v = (k: string) => String(f[k] ?? "").trim();
    const old = await c.env.DB.prepare("SELECT identifier FROM tracked_apps WHERE app_id = ?").bind(id).first<string>("identifier");
    if (old === null) return c.notFound();
    await c.env.DB.prepare("UPDATE tracked_apps SET name = ?, url = ?, identifier = ?, description = ?, type = ?, url_type = ?, enabled = ?, release_notes_url = ?, updated_at = ? WHERE app_id = ?")
      .bind(v("name"), v("url"), v("identifier"), v("description"), v("type"), v("url_type"), f.enabled ? 1 : 0, v("release_notes_url"), now(), id).run();
    await log(c.env.DB, "INFO", "admin", `Changed ${v("name")}`);
    return back(c, "/admin/apps");
  })
  .post("/apps/:id/check", async (c) => ((await startScan(c.env, false, c.req.param("id"))) ? back(c, "/admin/apps", "started") : c.notFound()))
  .post("/apps/:id/delete", async (c) => {
    const name = await c.env.DB.prepare("DELETE FROM tracked_apps WHERE app_id = ? RETURNING name").bind(c.req.param("id")).first<string>("name");
    if (name) await log(c.env.DB, "INFO", "admin", `Deleted ${name}`);
    return back(c, "/admin/apps", "deleted");
  })

  .get("/suggestions", async (c) => {
    const { base } = site(c.env), settings = await getSettings(c.env.DB);
    const { results } = await c.env.DB.prepare("SELECT s.*, (SELECT COUNT(*) FROM suggestion_votes v WHERE v.suggestion_id = s.id) AS votes FROM suggestions s ORDER BY s.status = 'pending' DESC, s.status = 'approved' DESC, votes DESC, s.id DESC").all<Record<string, string | number>>();
    const act = (id: unknown, action: string, label: string, style = "quiet", ask = "") => html`<form method="post" action="${base}/admin/suggestions/${String(id)}/${action}"><button class="${style} small" ${ask ? html`data-ask="${ask}"` : ""}>${label}</button></form>`;
    return page(c, "Suggestions", "/admin/suggestions", html`<div class="card">${table(["App", "Details", "Votes", "State", ""], results.map((s) => html`<tr><td><strong>${s.name}</strong><br><span class="muted">${time(s.created_at)}</span></td>
<td class="any">${[s.identifier, s.download_url, s.release_notes_url, s.description, s.submitter_email && `From ${s.submitter_email}`].filter(Boolean).map((x) => html`<div>${x}</div>`)}
<details><summary>${s.admin_notes ? "Edit (has notes)" : "Edit"}</summary><form method="post" action="${base}/admin/suggestions/${s.id}/edit">${(["name", "identifier", "download_url", "release_notes_url", "description", "submitter_email", "admin_notes"] as const).map((k) => html`<div class="field"><label>${k.replaceAll("_", " ")} <input name="${k}" value="${s[k]}" ${k === "name" ? raw("required") : k.endsWith("_url") ? raw('type="url"') : ""}></label></div>`)}<button class="small">Save</button></form></details></td>
<td>${s.votes}</td><td><span class="tag ${{ pending: "wait", approved: "good", tracked: "good", rejected: "bad" }[String(s.status)] ?? ""}">${s.status}</span></td>
<td><div class="row">${s.status === "tracked" ? "" : html`<a class="button small" href="${base}/admin/apps/new?from=${s.id}">Track it</a>${s.status === "approved" ? "" : act(s.id, "approve", "Approve")}${s.status === "rejected" ? "" : act(s.id, "reject", "Reject")}`}${act(s.id, "delete", "Delete", "danger", `Delete the suggestion of ${s.name}?`)}</div></td></tr>`), "No suggestions yet.")}</div>
<form method="post" action="${base}/admin/suggestions/settings" class="card"><h2>Settings</h2>${number("approval_threshold", "Votes needed to be considered", settings.approval_threshold)}
<div class="field"><label for="notify">Email new suggestions to <small>optional; one email for all of them, at most every hour</small></label><input type="email" id="notify" name="suggestion_notify_email" value="${settings.suggestion_notify_email}"></div><button>Save</button></form>`);
  })
  .post("/suggestions/settings", async (c) => {
    const f = await c.req.parseBody();
    if (f.suggestion_notify_email && !cleanEmail(f.suggestion_notify_email)) return page(c, "Suggestions", "/admin/suggestions", html`<p><a href="suggestions">Back</a></p>`, "That email address doesn't look right.", 400);
    await saveSettings(c.env.DB, ["approval_threshold", "suggestion_notify_email"], f);
    return back(c, "/admin/suggestions");
  })
  .post("/suggestions/:id{[0-9]+}/:action{approve|reject|delete|edit}", async (c) => {
    const { id, action } = c.req.param(), db = c.env.DB;
    if (action === "delete") { await db.prepare("DELETE FROM suggestions WHERE id = ?").bind(id).run(); return back(c, "/admin/suggestions", "deleted"); }
    if (action === "edit") {
      const f = await c.req.parseBody(), v = (k: string) => String(f[k] ?? "").trim();
      for (const k of ["download_url", "release_notes_url"]) if (v(k) && !isWebAddress(v(k))) return page(c, "Suggestions", "/admin/suggestions", html`<p>Go back and correct it.</p>`, "Web addresses must start with http:// or https://.", 400);
      if (!v("name")) return page(c, "Suggestions", "/admin/suggestions", html`<p>Go back and correct it.</p>`, "A name is needed.", 400);
      await db.prepare("UPDATE suggestions SET name = ?, identifier = ?, download_url = ?, release_notes_url = ?, description = ?, submitter_email = ?, admin_notes = ?, updated_at = ? WHERE id = ?")
        .bind(v("name"), v("identifier"), v("download_url"), v("release_notes_url"), v("description"), v("submitter_email"), v("admin_notes"), now(), id).run();
    } else await db.prepare("UPDATE suggestions SET status = ?, updated_at = ? WHERE id = ?").bind(action === "approve" ? "approved" : "rejected", now(), id).run();
    return back(c, "/admin/suggestions");
  })

  .get("/subscribers", async (c) => {
    const { base } = site(c.env), settings = await getSettings(c.env.DB), totals = await subscriberStats(c.env.DB), q = (c.req.query("q") ?? "").trim().toLowerCase();
    const { results } = await c.env.DB.prepare(
      `SELECT s.*, (SELECT group_concat(app_id, ', ') FROM subscriptions p WHERE p.subscriber_id = s.id) AS apps FROM subscribers s WHERE ?1 = '' OR instr(s.email, ?1) ORDER BY s.id DESC LIMIT 500`,
    ).bind(q).all<Record<string, string | number | null>>();
    const state = (s: Record<string, string | number | null>) => (!s.active ? html`<span class="tag">Unsubscribed</span>` : s.confirmed ? html`<span class="tag good">Active</span>` : html`<span class="tag wait">Not confirmed</span>`);
    return page(c, "Subscribers", "/admin/subscribers", html`<div class="stats"><div>Active<b>${totals.active_subscribers}</b></div><div>Not confirmed<b>${totals.pending_confirmations}</b></div><div>All addresses<b>${totals.total_subscribers}</b></div></div>
<div class="card"><form method="get" class="row" role="search"><input name="q" value="${q}" aria-label="Find an address" placeholder="Find an address" class="short"><button class="quiet">Find</button></form>
${table(["Address", "State", "Apps", "Signed up", "Last email", "Bounces", ""], results.map((s) => html`<tr><td>${s.email}</td><td>${state(s)}</td><td>${s.apps ?? (s.confirmed ? "Every app" : "")}</td><td>${time(s.created_at)}</td><td>${time(s.last_notification)}</td><td>${s.bounce_count || ""}</td>
<td><div class="row"><a class="button quiet small" href="${base}/admin/subscribers/${s.id}">Edit</a><form method="post" action="${base}/admin/subscribers/${s.id}/delete"><button class="danger small" data-ask="Delete ${s.email}? This can't be undone.">Delete</button></form></div></td></tr>`), "No subscribers.")}${results.length === 500 ? html`<p class="muted">Showing the newest 500.</p>` : ""}</div>
<form method="post" action="${base}/admin/subscribers/settings" class="card"><h2>Unconfirmed addresses</h2>${tick("reminders_enabled", "Remind people who haven't confirmed (twice at most)", settings.reminders_enabled)}${number("reminder_days", "Days to wait before reminding", settings.reminder_days)}
${tick("cleanup_enabled", "Delete addresses that are never confirmed", settings.cleanup_enabled)}${number("cleanup_days", "Days to keep them", settings.cleanup_days)}
<p class="row"><button>Save</button><button class="quiet" name="now" value="remind" data-ask="Save, and send the reminders that are due now?">Save and remind now</button><button class="danger" name="now" value="clean" data-ask="Save, and delete unconfirmed addresses older than this now? This can't be undone.">Save and delete now</button></p></form>`);
  })
  .post("/subscribers/settings", async (c) => {
    const f = await c.req.parseBody(), db = c.env.DB;
    await saveSettings(db, ["reminders_enabled", "reminder_days", "cleanup_enabled", "cleanup_days"], f);
    const s = await getSettings(db);
    if (f.now === "remind") await log(db, "INFO", "subscribers", `${await sendReminders(c.env, s.reminder_days)} reminder(s) sent by hand`);
    if (f.now === "clean") await log(db, "INFO", "subscribers", `${await deleteUnconfirmed(db, s.cleanup_days)} unconfirmed address(es) deleted by hand`);
    return back(c, "/admin/subscribers");
  })
  .get("/subscribers/:id{[0-9]+}", async (c) => {
    const [who, apps] = await c.env.DB.batch<Record<string, string | number | null>>([
      c.env.DB.prepare("SELECT * FROM subscribers WHERE id = ?").bind(c.req.param("id")),
      c.env.DB.prepare("SELECT t.app_id, t.name, p.app_id IS NOT NULL AS picked FROM tracked_apps t LEFT JOIN subscriptions p ON p.app_id = t.app_id AND p.subscriber_id = ? ORDER BY t.name COLLATE NOCASE").bind(c.req.param("id")),
    ]);
    const s = who!.results[0];
    if (!s) return c.notFound();
    return page(c, String(s.email), "/admin/subscribers", html`<form method="post" class="card"><div class="field"><label for="email">Email address</label><input type="email" id="email" name="email" required value="${s.email}"></div>
${tick("confirmed", "Confirmed", !!s.confirmed)}${tick("active", "Subscribed", !!s.active)}<fieldset><legend>Apps <small class="muted">none ticked means every app</small></legend><div class="apps">${apps!.results.map((a) => html`<label class="check"><input type="checkbox" name="apps" value="${a.app_id}" ${a.picked ? raw("checked") : ""}> ${a.name}</label>`)}</div></fieldset>
${s.last_bounce_at ? html`<p class="muted">Last bounce ${time(s.last_bounce_at)} ${s.last_bounce_status ?? ""}</p>` : ""}<button>Save</button></form>`);
  })
  .post("/subscribers/:id{[0-9]+}", async (c) => {
    const id = c.req.param("id"), f = await c.req.parseBody({ all: true }), email = cleanEmail(f.email), db = c.env.DB;
    const taken = email && (await db.prepare("SELECT 1 FROM subscribers WHERE email = ? AND id != ?").bind(email, id).first());
    if (!email || taken) return page(c, "Subscriber", "/admin/subscribers", html`<p>Go back and correct it.</p>`, taken ? "Another subscriber has that address." : "That email address doesn't look right.", 400);
    await db.batch([
      db.prepare("UPDATE subscribers SET email = ?, confirmed = ?, active = ? WHERE id = ?").bind(email, f.confirmed ? 1 : 0, f.active ? 1 : 0, id),
      db.prepare("DELETE FROM subscriptions WHERE subscriber_id = ?").bind(id),
      db.prepare("INSERT INTO subscriptions (subscriber_id, app_id) SELECT ?1, value FROM json_each(?2)").bind(id, JSON.stringify([f.apps ?? []].flat().map(String))),
    ]);
    return back(c, "/admin/subscribers");
  })
  .post("/subscribers/:id{[0-9]+}/delete", async (c) => {
    await c.env.DB.prepare("DELETE FROM subscribers WHERE id = ?").bind(c.req.param("id")).run();
    return back(c, "/admin/subscribers", "deleted");
  })

  .get("/email", async (c) => emailPage(c))
  .post("/email/test", async (c) => {
    const to = cleanEmail((await c.req.parseBody()).to);
    if (!to) return emailPage(c, "That email address doesn't look right.");
    await enqueue(c.env, [{ kind: "test", recipient: to, subscriberId: null, data: {} }]);
    return back(c, "/admin/email", "queued");
  })
  .post("/email/mailbox", async (c) => {
    const f = await c.req.parseBody();
    await saveSettings(c.env.DB, ["mailbox_enabled", "bounce_threshold", "clear_sent", "permanent_delete"], f);
    if (!f.preview) return back(c, "/admin/email");
    try {
      const r = await maintainMailbox(c.env, await getSettings(c.env.DB), true);
      return emailPage(c, "", `Nothing was changed. A run now would read ${r.scanned} message(s), count ${r.matched} bounce(s), remove ${r.removed} subscriber(s), and clear ${r.bounces + r.dmarc + r.autoReplies} report(s) and reply(ies) and ${r.sentItems} sent item(s).`);
    } catch (e) {
      return emailPage(c, e instanceof Error ? e.message : String(e));
    }
  })
  .get("/email/:id{[0-9]+}", async (c) => {
    const row = await c.env.DB.prepare("SELECT o.*, s.unsubscribe_token FROM outbox o LEFT JOIN subscribers s ON s.id = o.subscriber_id WHERE o.id = ?").bind(c.req.param("id")).first<Record<string, string>>();
    if (!row) return c.notFound();
    const email = await render(c.env, row.kind as MailKind, JSON.parse(row.data!), row.unsubscribe_token ?? null);
    // An email carries its own styles, and the preview follows this page's rules.
    c.header("Content-Security-Policy", policy(site(c.env), true));
    return page(c, email?.subject ?? "Nothing to show", "/admin/email", email ? html`<p class="muted">To ${row.recipient}. ${row.status} ${time(row.updated_at)} UTC. ${row.error ?? ""}</p><iframe sandbox="allow-popups" title="The email as sent" srcdoc="${email.html}"></iframe><h2>Plain text version</h2><pre class="card">${email.text}</pre>` : html`<p>What this email was about has been deleted.</p>`);
  })

  .get("/log", async (c) => {
    const level = c.req.query("level") ?? "", source = c.req.query("source") ?? "", { base } = site(c.env);
    const [rows, sources] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT at, level, source, message FROM log WHERE (?1 = '' OR level = ?1) AND (?2 = '' OR source = ?2) ORDER BY id DESC LIMIT 500").bind(level, source),
      c.env.DB.prepare("SELECT DISTINCT source FROM log ORDER BY source"),
    ]);
    const pick = (name: string, label: string, value: string, all: string[]) => html`<select name="${name}" aria-label="${label}" class="fit"><option value="">${label}: all</option>${all.map((x) => html`<option ${x === value ? raw("selected") : ""}>${x}</option>`)}</select>`;
    return page(c, "Log", "/admin/log", html`<div class="card"><form method="get" class="row">${pick("level", "Level", level, ["INFO", "WARN", "ERROR"])}${pick("source", "Source", source, (sources!.results as Array<{ source: string }>).map((s) => s.source))}<button class="quiet">Show</button></form>${logTable(rows!.results as LogRow[])}</div>
<div class="row">${c.env.COMPARE_URL ? html`<a href="${base}/admin/compare">Comparison with the other tracker</a>` : ""}<form method="post" action="${base}/admin/log/clear"><button class="danger small" data-ask="Delete the whole log? This can't be undone.">Clear the log</button></form></div>`);
  })
  .get("/compare", async (c) => {
    const [open, closed, found] = await c.env.DB.batch<Record<string, string>>([
      c.env.DB.prepare("SELECT identifier, field, theirs, ours, first_seen FROM parity WHERE resolved_at IS NULL ORDER BY first_seen"),
      c.env.DB.prepare("SELECT identifier, field, theirs, ours, first_seen, resolved_at FROM parity WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 30"),
      c.env.DB.prepare("SELECT identifier, version, ours_at, theirs_at FROM parity_releases ORDER BY ours_at DESC LIMIT 50"),
    ]);
    const last = JSON.parse((await getMeta(c.env.DB, "parity")) ?? "null") as { at: string; apps: number; differences: number } | null;
    const cells = (rows: Array<Record<string, string>>, keys: string[]) => rows.map((r) => html`<tr>${keys.map((k) => html`<td>${k.endsWith("_at") || k === "first_seen" ? time(r[k]) : r[k]}</td>`)}</tr>`);
    return page(c, "Comparison", "/admin/log", html`<p class="lead">${last ? `${last.differences || "No"} difference${last.differences === 1 ? "" : "s"} across ${last.apps} apps, compared ${time(last.at)} UTC.` : "The trackers haven't been compared yet."}</p>
<section class="card"><h2>Differences now</h2>${table(["App", "Field", "Theirs", "Ours", "Since (UTC)"], cells(open!.results, ["identifier", "field", "theirs", "ours", "first_seen"]), "None.")}</section>
<section class="card"><h2>Releases found by both</h2>${table(["App", "Version", "Found here", "Found there"], cells(found!.results, ["identifier", "version", "ours_at", "theirs_at"]), "None yet.")}</section>
<section class="card"><h2>Differences that went away</h2>${table(["App", "Field", "Theirs", "Ours", "From", "To"], cells(closed!.results, ["identifier", "field", "theirs", "ours", "first_seen", "resolved_at"]), "None.")}</section>`);
  })
  .post("/log/clear", async (c) => { await c.env.DB.prepare("DELETE FROM log").run(); return back(c, "/admin/log", "deleted"); });

interface LogRow { at: string; level: string; source: string; message: string }
const logTable = (rows: LogRow[]): Markup => table(["Time (UTC)", "Level", "Source", "Message"], rows.map((r) => html`<tr><td>${time(r.at)}</td><td><span class="tag ${{ ERROR: "bad", WARN: "wait" }[r.level] ?? ""}">${r.level}</span></td><td>${r.source}</td><td>${r.message}</td></tr>`), "Nothing logged.");

async function emailPage(c: Context<App>, error = "", note = "") {
  const { base } = site(c.env), settings = await getSettings(c.env.DB), provider = c.env.EMAIL_PROVIDER;
  const { results } = await c.env.DB.prepare("SELECT id, created_at, kind, recipient, status, error FROM outbox ORDER BY id DESC LIMIT 100").all<Record<string, string | number | null>>();
  const what = { none: "Email is off. Messages are kept below and nothing is sent.", cloudflare: `Sent through Cloudflare from ${c.env.MAIL_FROM}. Addresses that don't exist, keep bouncing or report an email as spam are switched off.`, m365: `Sent through Microsoft 365 from ${c.env.MAIL_FROM}.`, resend: `Sent through Resend from ${c.env.MAIL_FROM}.` }[provider] ?? `Unknown provider "${provider}".`;
  return page(c, "Email", "/admin/email", html`${note ? html`<p class="note" role="status">${note}</p>` : ""}<section class="card"><h2>Sending</h2><p>${what}</p><p class="muted">The provider is set in wrangler.jsonc, and any keys it needs are Worker secrets.</p>
<form method="post" action="${base}/admin/email/test" class="row"><input type="email" name="to" required aria-label="Send a test to" placeholder="Send a test to" class="short"><button class="quiet">Send a test</button></form></section>
${provider === "m365" ? html`<form method="post" action="${base}/admin/email/mailbox" class="card"><h2>Mailbox maintenance</h2><p class="muted">Once a day: counts bounces, and clears bounce reports, DMARC reports and automatic replies. Anything a person wrote is left alone.</p>
${tick("mailbox_enabled", "Run every day", settings.mailbox_enabled)}${number("bounce_threshold", "Remove a subscriber after this many bounces", settings.bounce_threshold)}${tick("clear_sent", "Empty Sent Items too", settings.clear_sent)}${tick("permanent_delete", "Delete permanently instead of moving to Deleted Items", settings.permanent_delete)}
<p class="row"><button>Save</button><button class="quiet" name="preview" value="1">Save and preview a run</button></p></form>` : ""}
<section class="card"><h2>Last 100 emails</h2>${table(["Created (UTC)", "To", "Email", "State"], results.map((r) => html`<tr><td>${time(r.created_at)}</td><td>${r.recipient}</td><td><a href="${base}/admin/email/${r.id}">${r.kind}</a></td><td><span class="tag ${{ sent: "good", failed: "bad", queued: "wait", sending: "wait" }[String(r.status)] ?? ""}">${r.status}</span> ${r.error ?? ""}</td></tr>`), "None yet.")}</section>`, error, error ? 400 : 200);
}
