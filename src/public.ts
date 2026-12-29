import { Hono, type Context } from "hono";
import { html, raw } from "hono/html";
import { layout, message, type Markup } from "./layout";
import { allowHourAndDay, visitor } from "./limits";
import { findApp } from "./releases";
import { esc, site } from "./site";
import { changeChoice, choice, cleanEmail, confirm, findByUnsubscribeToken, resendConfirmation, subscribe, subscriberStats, unsubscribe } from "./subscribers";
import { addSuggestion, listSuggestions, vote, type Suggestion } from "./suggestions";

// Subscribing to release emails, suggesting apps, and the sitemap. The forms work without JavaScript.

type App = { Bindings: Env };
type Page = Parameters<typeof layout>[1];
const show = async (c: Context<App>, page: Page, status: 200 | 400 | 404 | 409 | 429 = 200) => c.html(await layout(site(c.env), page), status);

const resendForm = (base: string, email = ""): Markup => html`<form method="post" action="${base}/resend-confirmation" class="row">
  ${email ? html`<input type="hidden" name="email" value="${email}">` : html`<input type="email" name="email" required maxlength="254" autocomplete="email" aria-label="Email address" placeholder="you@example.com">`}
  <button class="quiet">Send the link again</button></form>`;

const appList = async (db: D1Database) =>
  (await db.prepare("SELECT app_id, name FROM tracked_apps WHERE enabled = 1 ORDER BY name COLLATE NOCASE").all<{ app_id: string; name: string }>()).results;

/** Every app, or chosen ones. Ticking an app is enough to choose it, even without JavaScript. */
const appChoice = (apps: Array<{ app_id: string; name: string }>, picked: string[]): Markup => {
  const every = !picked.length || picked.includes("all"), scope = (value: string, label: string, on: boolean) => html`<label class="check"><input type="radio" name="scope" value="${value}" ${on ? raw("checked") : ""}> ${label}</label>`;
  return html`<fieldset><legend>Which apps?</legend><input type="hidden" name="was" value="${every ? "all" : "some"}">${scope("all", "Every app, including ones added later", every)}${scope("some", "Only these", !every)}
<div class="apps" role="group" aria-label="Apps">${apps.map((a) => html`<label class="check"><input type="checkbox" name="apps" value="${a.app_id}" ${!every && picked.includes(a.app_id) ? raw("checked") : ""}> ${a.name}</label>`)}</div></fieldset>`;
};
const NONE = "-";
/** The apps chosen in a form: ["all"], some IDs that exist, or an empty list when nothing was. */
async function chosen(db: D1Database, form: Record<string, unknown>): Promise<string[]> {
  const picked = [form.apps ?? []].flat().map(String);
  // Without JavaScript, ticked apps and "every app" can arrive together. The one that was changed wins.
  if (picked.includes("all") || (form.scope === "all" && (!picked.length || form.was === "some"))) return ["all"];
  return (await appList(db)).map((a) => a.app_id).filter((id) => picked.includes(id));
}

async function subscribePage(c: Context<App>, error = "", email = "", picked: string[] = []) {
  const contact = site(c.env).contact;
  return show(c, {
    title: "Email alerts for new Mac app versions", path: "/subscribe", description: "Get one short email when the Mac apps you look after have a new version. Choose your apps, and unsubscribe with one click.",
    body: html`<h1>Get an email when an app is updated</h1><p class="lead">You get one email for each check that finds something, however many apps that is. Nothing else is sent, and every email has an unsubscribe link.</p>
${c.env.EMAIL_PROVIDER === "none" ? html`<p class="note">This copy of the tracker doesn't send email, so signing up here won't do anything.</p>` : ""}
${error ? html`<p class="note bad" role="alert">${error}</p>` : ""}
<form method="post" action="${site(c.env).base}/subscribe" class="card" id="subscribe"><div class="field"><label for="email">Email address</label><input type="email" id="email" name="email" required maxlength="254" autocomplete="email" value="${email}"></div>
${appChoice(await appList(c.env.DB), picked)}
<button>Subscribe</button><p class="muted">We'll email you a link to confirm. Your address is only used for these alerts.</p></form>
<p class="muted">Already subscribed? Use “Change your apps” at the bottom of any alert, or fill this in again.${contact ? html` Need help? Write to <a href="mailto:${contact}">${contact}</a>.` : ""}</p>`,
  }, error ? 400 : 200);
}

/** For analytics: how many apps someone chose. */
const howMany = (apps: string[]) => (!apps.length || apps.includes("all") ? "all" : String(apps.length));

async function managePage(c: Context<App>, token: string, who: { email: string; apps: string[] }, note = "", error = "") {
  const { base } = site(c.env);
  return show(c, {
    title: "Your email alerts", hideQuery: true, ...(note ? { event: "Alerts Changed", eventDetails: { apps: howMany(who.apps) } } : {}),
    body: html`<h1>Your email alerts</h1><p class="lead">For ${who.email}</p>${note ? html`<p class="note" role="status">${note}</p>` : ""}${error ? html`<p class="note bad" role="alert">${error}</p>` : ""}
<form method="post" action="${base}/manage-subscriptions" class="card"><input type="hidden" name="token" value="${token}">${appChoice(await appList(c.env.DB), who.apps)}<button>Save</button></form>
<form method="post" action="${base}/unsubscribe" class="card"><h2>Stop all of them</h2><input type="hidden" name="token" value="${token}"><button class="quiet">Unsubscribe</button></form>`,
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
    title: "Suggest a Mac app to track", description: "Suggest a Mac app for the tracker, or vote for one that's been suggested.", path: "/suggest", event: done?.event, hideQuery: !!done,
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
  .get("/subscribe", async (c) => {
    const app = c.req.query("app") && (await findApp(c.env.DB, c.req.query("app")!));
    return subscribePage(c, "", "", app && app.app_id && app.tracked ? [app.app_id] : []);
  })
  .post("/subscribe", async (c) => {
    const form = await c.req.parseBody({ all: true }), typed = String(form.email ?? "");
    const picked = await chosen(c.env.DB, form), email = cleanEmail(typed);
    if (!email) return subscribePage(c, "That email address doesn't look right. Check it for typing mistakes.", typed, picked.length ? picked : [NONE]);
    if (!picked.length) return subscribePage(c, "Choose at least one app.", typed, [NONE]);
    if (!(await mayEmail(c))) return tooMany(c);
    await subscribe(c.env, email, picked.includes("all") ? [] : picked);
    return show(c, {
      title: "Check your email", hideQuery: true, event: "Subscribe", eventDetails: { apps: howMany(picked) },
      body: c.env.EMAIL_PROVIDER === "none" ? message("Recorded, but no email is coming", "This copy of the tracker doesn't send email, so there's no link to confirm with.") : message("Check your email", `We've sent a link to ${email}. Your alerts start once you open it.`, html`<p class="muted">Can't find it? Look in your junk and quarantine folders. The link works for 8 weeks.</p>${resendForm(site(c.env).base, email)}`),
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
  // Reached from the link in an email, which proves who it is, so changes here take effect at once.
  .get("/manage-subscriptions", async (c) => {
    const token = c.req.query("token");
    if (!token) return c.redirect(`${site(c.env).base}/subscribe`, 302);
    const who = await choice(c.env.DB, token);
    if (who) return managePage(c, token, who);
    if ((await findByUnsubscribeToken(c.env.DB, token)) === null) return unknownLink(c);
    return show(c, { title: "Not subscribed", hideQuery: true, body: message("You aren't subscribed", "You have unsubscribed, or haven't confirmed your address yet, so no release emails are being sent to you.", html`<p><a class="button" href="${site(c.env).base}/subscribe">Subscribe</a></p>`) });
  })
  .post("/manage-subscriptions", async (c) => {
    const form = await c.req.parseBody({ all: true }), token = String(form.token ?? ""), who = await choice(c.env.DB, token);
    if (!who) return unknownLink(c);
    const picked = await chosen(c.env.DB, form);
    if (!picked.length) return managePage(c, token, { ...who, apps: [NONE] }, "", "Choose at least one app, or unsubscribe below.");
    const apps = picked.includes("all") ? [] : picked;
    await changeChoice(c.env.DB, who.id, apps);
    return managePage(c, token, { ...who, apps }, apps.length ? `Saved. You'll get alerts for ${apps.length} app${apps.length === 1 ? "" : "s"}.` : "Saved. You'll get alerts for every app.");
  })
  // Opening the link only asks: mail scanners open links too, and mustn't unsubscribe anyone.
  .get("/unsubscribe", async (c) => {
    const token = c.req.query("token") ?? "";
    if ((await findByUnsubscribeToken(c.env.DB, token)) === null) return unknownLink(c);
    const { base } = site(c.env);
    return show(c, { title: "Unsubscribe", hideQuery: true, body: message("Stop release emails?", "You won't get any more emails about new releases.", html`<form method="post" action="${base}/unsubscribe"><input type="hidden" name="token" value="${token}"><button>Unsubscribe</button></form>${(await choice(c.env.DB, token)) ? html`<p class="muted">To get emails about fewer apps instead, <a href="${base}/manage-subscriptions?token=${encodeURIComponent(token)}">change your apps</a>.</p>` : ""}`) });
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
    const { results } = await c.env.DB.prepare("SELECT t.app_id, MAX(v.first_detected) AS at FROM tracked_apps t JOIN versions v ON v.package_identifier = t.identifier WHERE t.enabled = 1 GROUP BY t.app_id ORDER BY t.app_id").all<{ app_id: string; at: string }>();
    const entry = (path: string, at?: string) => `<url><loc>${esc(url + path)}</loc>${at ? `<lastmod>${at.slice(0, 19)}Z</lastmod>` : ""}</url>`;
    const newest = results.map((r) => r.at).sort().pop();
    return c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[entry("/", newest), entry("/subscribe"), entry("/suggest"), entry("/api"), entry("/status"), ...results.map((r) => entry(`/app/${encodeURIComponent(r.app_id.toLowerCase())}`, r.at))].join("")}</urlset>`, 200, { "Content-Type": "application/xml; charset=utf-8" });
  });
