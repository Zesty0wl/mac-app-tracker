import { Hono, type Context } from "hono";
import { html, raw } from "hono/html";
import { layout, message, type Markup } from "./layout";
import { allowHourAndDay, visitor } from "./limits";
import { esc, site } from "./site";
import { cleanEmail, confirm, findByUnsubscribeToken, resendConfirmation, subscribe, subscriberStats, unsubscribe } from "./subscribers";
import { addSuggestion, listSuggestions, vote, type Suggestion } from "./suggestions";

// Subscribing to release emails, suggesting apps, and the sitemap. The forms work without JavaScript.

type App = { Bindings: Env };
type Page = Parameters<typeof layout>[1];
const show = async (c: Context<App>, page: Page, status: 200 | 400 | 404 | 409 | 429 = 200) => c.html(await layout(site(c.env), page), status);

const resendForm = (base: string, email = ""): Markup => html`<form method="post" action="${base}/resend-confirmation" class="row">
  ${email ? html`<input type="hidden" name="email" value="${email}">` : html`<input type="email" name="email" required maxlength="254" autocomplete="email" aria-label="Email address" placeholder="you@example.com">`}
  <button class="quiet">Send the link again</button></form>`;

const ALL_BOX = `<script>
const all = document.getElementById("all"), boxes = [...document.querySelectorAll(".apps input")];
const sync = () => boxes.forEach((b) => { b.disabled = all.checked; });
all.addEventListener("change", sync); sync();
document.querySelector("form").addEventListener("submit", () => window.qwa && qwa("Subscribe", { props: { apps: all.checked ? boxes.length : boxes.filter((b) => b.checked).length } }));
</script>`;

async function subscribePage(c: Context<App>, error = "", email = "", picked: string[] = []) {
  const { results } = await c.env.DB.prepare("SELECT app_id, name FROM tracked_apps WHERE enabled = 1 ORDER BY name COLLATE NOCASE").all<{ app_id: string; name: string }>();
  const contact = site(c.env).contact;
  return show(c, {
    title: "Release emails", path: "/subscribe",
    body: html`<h1>Get an email when an app is updated</h1><p class="lead">One email covers everything found in the same check, however many apps that is.</p>
${c.env.EMAIL_PROVIDER === "none" ? html`<p class="note">This copy of the tracker doesn't send email, so signing up here won't do anything.</p>` : ""}
${error ? html`<p class="note bad" role="alert">${error}</p>` : ""}
<form method="post" class="card"><div class="field"><label for="email">Email address</label><input type="email" id="email" name="email" required maxlength="254" autocomplete="email" value="${email}"></div>
<fieldset><legend>Apps</legend><label class="check"><input type="checkbox" name="apps" value="all" id="all" ${!picked.length || picked.includes("all") ? raw("checked") : ""}> Every app, including ones added later</label>
<div class="apps">${results.map((a) => html`<label class="check"><input type="checkbox" name="apps" value="${a.app_id}" ${picked.includes(a.app_id) ? raw("checked") : ""}> ${a.name}</label>`)}</div></fieldset>
<button>Subscribe</button></form>
<p class="muted">We'll email you a link to confirm. Already subscribed? Fill this in again to change your apps: the new choice replaces the old one when you confirm it. To stop, use the link at the bottom of any release email.${contact ? html` Need help? Write to <a href="mailto:${contact}">${contact}</a>.` : ""}</p>${raw(ALL_BOX)}`,
  }, error ? 400 : 200);
}

const tooMany = (c: Context<App>) => show(c, { title: "Please try later", body: message("Please try later", "There have been a lot of requests from your network. Please try again in an hour.", "", true) }, 429);
const mayEmail = async (c: Context<App>) => allowHourAndDay(c.env.DB, `subscribe:${(await visitor(c.env.DB, c.req.raw)).address}`, 10, 40);

async function unsubscribed(c: Context<App>, token: string) {
  if (!(await unsubscribe(c.env.DB, token))) return unknownLink(c);
  const s = site(c.env);
  return show(c, { title: "Unsubscribed", event: "Unsubscribed", hideQuery: true, body: message("You're unsubscribed", "You won't get any more release emails.", html`<p><a href="${s.base}/subscribe">Subscribe again</a></p>`) });
}
const unknownLink = (c: Context<App>) => {
  const { contact } = site(c.env);
  return show(c, {
    title: "Link not recognised", hideQuery: true,
    body: message("We don't recognise that link", "It may have been cut short when it was copied, or your address may already have been removed.", contact ? html`<p>Still getting emails? Write to <a href="mailto:${contact}">${contact}</a> and we'll remove you.</p>` : "", true),
  }, 400);
};

const webLink = (url: string, approved: boolean): Markup => (approved ? html`<a href="${url}" rel="nofollow noopener noreferrer">${url}</a>` : html`${url}`);

const idea = (s: Suggestion, base: string, threshold: number): Markup => {
  const approved = s.status === "approved";
  const facts = ([["Identifier", s.identifier], ["Download", s.download_url], ["Release notes", s.release_notes_url], ["Why", s.description]] as const).filter(([, v]) => v);
  return html`<div class="idea"><div><strong>${s.name}</strong> ${approved ? "" : html`<span class="tag wait">Awaiting review</span>`}<div class="muted">${s.votes} of ${threshold} votes</div></div>
${approved ? html`<form method="post" action="${base}/suggest/${s.id}/vote"><button class="small ${s.has_voted ? "" : "quiet"}" ${s.has_voted ? raw("disabled") : ""} aria-label="${s.has_voted ? "You voted for" : "Vote for"} ${s.name}">${s.has_voted ? "Voted" : "Vote"}</button></form>` : html`<span></span>`}
${facts.length ? html`<details><summary>Details</summary>${facts.map(([k, v]) => html`<div>${k}: ${k === "Download" || k === "Release notes" ? webLink(v, approved) : v}</div>`)}</details>` : ""}</div>`;
};

const DONE: Record<string, { note: string; event: string }> = {
  sent: { note: "Thanks. Your suggestion is in, and voting opens once it's been reviewed.", event: "App Suggested" },
  voted: { note: "Your vote has been counted.", event: "Suggestion Upvote" },
};

async function suggestPage(c: Context<App>, error = "", form: Record<string, unknown> = {}, status: 200 | 400 | 404 | 409 | 429 = 200) {
  const { base } = site(c.env), { approval_threshold, suggestions } = await listSuggestions(c.env.DB, (await visitor(c.env.DB, c.req.raw)).voter);
  const done = error ? undefined : DONE[c.req.query("done") ?? ""];
  const field = (name: string, label: string, hint: string, max: number, type = "text", required = false) =>
    html`<div class="field"><label for="${name}">${label} <small>${hint}</small></label><input type="${type}" id="${name}" name="${name}" maxlength="${max}" value="${String(form[name] ?? "")}" ${required ? raw("required") : ""}></div>`;
  return show(c, {
    title: "Suggest an app", path: "/suggest", event: done?.event, hideQuery: !!done,
    body: html`<h1>Suggest an app to track</h1><p class="lead">Suggest a Mac app, or vote for one. Apps with ${approval_threshold} votes are considered for the tracker.</p>
${done ? html`<p class="note" role="status">${done.note}</p>` : ""}${error ? html`<p class="note bad" role="alert">${error}</p>` : ""}
<section class="card"><h2>Suggestions so far</h2>${suggestions.length ? suggestions.map((s) => idea(s, base, approval_threshold)) : html`<p class="muted">None yet.</p>`}</section>
<form method="post" action="${base}/suggest" class="card"><h2>Suggest another</h2>
${field("name", "App name", "", 200, "text", true)}${field("identifier", "Bundle or package identifier", "optional, such as com.example.app", 300)}
${field("download_url", "Download address", "optional, the installer itself if you can", 1000, "url")}${field("release_notes_url", "Release notes address", "optional", 1000, "url")}
<div class="field"><label for="description">Why track it? <small>optional, shown publicly</small></label><textarea id="description" name="description" maxlength="2000">${String(form.description ?? "")}</textarea></div>
${field("submitter_email", "Your email", "optional, only for questions and never shown", 320, "email")}
<div class="trap" aria-hidden="true"><label>Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label></div><button>Send suggestion</button></form>`,
  }, status);
}

export const publicRoutes = new Hono<App>()
  .get("/subscribe", (c) => subscribePage(c))
  .post("/subscribe", async (c) => {
    const form = await c.req.parseBody({ all: true }), typed = String(form.email ?? "");
    const picked = [form.apps ?? []].flat().map(String), email = cleanEmail(typed);
    if (!email) return subscribePage(c, "That email address doesn't look right.", typed, picked);
    if (!picked.length) return subscribePage(c, "Choose at least one app.", typed, ["-"]);
    if (!(await mayEmail(c))) return tooMany(c);
    const { results } = await c.env.DB.prepare("SELECT app_id FROM tracked_apps WHERE enabled = 1 AND app_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(picked)).all<{ app_id: string }>();
    // An empty list means every app, so a choice of only unknown apps must not become one.
    if (!picked.includes("all") && !results.length) return subscribePage(c, "Choose at least one app.", typed, ["-"]);
    await subscribe(c.env, email, picked.includes("all") ? [] : results.map((r) => r.app_id));
    return show(c, {
      title: "Check your email", hideQuery: true,
      body: message("Check your email", `We've sent a link to ${email}. Nothing is sent to you until you open it.`, html`<p class="muted">Can't find it? Look in your junk and quarantine folders. The link works for 8 weeks.</p>${resendForm(site(c.env).base, email)}`),
    });
  })
  .post("/resend-confirmation", async (c) => {
    const email = cleanEmail((await c.req.parseBody()).email);
    if (!email) return show(c, { title: "Check the address", body: message("That address doesn't look right", "Please type it again.", resendForm(site(c.env).base), true) }, 400);
    if (!(await mayEmail(c))) return tooMany(c);
    c.executionCtx.waitUntil(resendConfirmation(c.env, email));
    // The same answer either way, so this can't be used to find out who subscribes.
    return show(c, { title: "Check your email", hideQuery: true, event: "Resend Confirmation", body: message("Check your email", `If ${email} has a subscription waiting to be confirmed, the link is on its way again.`) });
  })
  .get("/confirm-subscription", async (c) => {
    const result = await confirm(c.env.DB, c.req.query("token") ?? ""), { base } = site(c.env);
    if (result === "confirmed") return show(c, { title: "Subscription confirmed", event: "Subscription Confirmed", hideQuery: true, body: message("You're subscribed", "We'll email you when the apps you chose are updated.", html`<p><a href="${base}/">See the latest releases</a></p>`) });
    const why = { expired: "That link has expired.", used: "That link has been used, and the address was unsubscribed afterwards.", invalid: "That link isn't one of ours. It may have been cut short when it was copied." }[result];
    return show(c, { title: "Link not accepted", hideQuery: true, body: message("We couldn't confirm that", why, result === "used" ? html`<p><a href="${base}/subscribe">Subscribe again</a></p>` : html`<p>Type your address to get the link again, or <a href="${base}/subscribe">start again</a>.</p>${resendForm(base)}`, true) }, 400);
  })
  .get("/manage-subscriptions", (c) => c.redirect(`${site(c.env).base}/subscribe`, 301))
  // Opening the link only asks: mail scanners open links too, and mustn't unsubscribe anyone.
  .get("/unsubscribe", async (c) => {
    const token = c.req.query("token") ?? "";
    if ((await findByUnsubscribeToken(c.env.DB, token)) === null) return unknownLink(c);
    const { base } = site(c.env);
    return show(c, { title: "Unsubscribe", hideQuery: true, body: message("Stop release emails?", "You won't get any more emails about new releases.", html`<form method="post" action="${base}/unsubscribe"><input type="hidden" name="token" value="${token}"><button>Unsubscribe</button></form><p class="muted">To get emails about fewer apps instead, <a href="${base}/subscribe">change your choice</a>.</p>`) });
  })
  // Also where mail apps' own unsubscribe buttons send their one-click request (RFC 8058).
  .post("/unsubscribe", async (c) => {
    const form = await c.req.parseBody(), token = c.req.query("token") ?? String(form.token ?? "");
    if (form["List-Unsubscribe"] !== "One-Click") return unsubscribed(c, token);
    return (await unsubscribe(c.env.DB, token)) ? c.text("Unsubscribed") : c.text("Unknown link", 400);
  })
  .get("/suggest", (c) => suggestPage(c))
  .post("/suggest", async (c) => {
    const form = await c.req.parseBody();
    const result = await addSuggestion(c.env.DB, form, await visitor(c.env.DB, c.req.raw));
    return result.ok ? c.redirect(`${site(c.env).base}/suggest?done=sent`, 303) : suggestPage(c, result.error, form, result.status);
  })
  .post("/suggest/:id{[0-9]+}/vote", async (c) => {
    const result = await vote(c.env.DB, Number(c.req.param("id")), await visitor(c.env.DB, c.req.raw));
    return result.ok ? c.redirect(`${site(c.env).base}/suggest?done=voted`, 303) : suggestPage(c, result.error, {}, result.status);
  })
  .get("/api/subscription-stats", async (c) => c.json(await subscriberStats(c.env.DB)))
  .get("/api/suggestions", async (c) => c.json(await listSuggestions(c.env.DB, (await visitor(c.env.DB, c.req.raw)).voter)))
  .post("/api/suggestions", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Send a JSON object" }, 400);
    const result = await addSuggestion(c.env.DB, body as Record<string, unknown>, await visitor(c.env.DB, c.req.raw));
    return result.ok ? c.json({ id: result.id, status: "pending" }, 201) : c.json({ error: result.error }, result.status);
  })
  .post("/api/suggestions/:id{[0-9]+}/vote", async (c) => {
    const result = await vote(c.env.DB, Number(c.req.param("id")), await visitor(c.env.DB, c.req.raw));
    return result.ok ? c.json({ votes: result.votes }) : c.json({ error: result.error }, result.status);
  })
  .get("/sitemap.xml", async (c) => {
    const { url } = site(c.env);
    const { results } = await c.env.DB.prepare("SELECT t.identifier, MAX(v.first_detected) AS at FROM tracked_apps t JOIN versions v ON v.package_identifier = t.identifier WHERE t.enabled = 1 GROUP BY t.identifier ORDER BY t.identifier").all<{ identifier: string; at: string }>();
    const entry = (path: string, at?: string) => `<url><loc>${esc(url + path)}</loc>${at ? `<lastmod>${at.slice(0, 19)}Z</lastmod>` : ""}</url>`;
    const newest = results.map((r) => r.at).sort().pop();
    return c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[entry("/", newest), entry("/subscribe"), entry("/suggest"), ...results.map((r) => entry(`/?app=${encodeURIComponent(r.identifier)}`, r.at))].join("")}</urlset>`, 200, { "Content-Type": "application/xml; charset=utf-8" });
  });
