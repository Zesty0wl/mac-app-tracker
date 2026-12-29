import { Hono, type Context } from "hono";
import { html, raw } from "hono/html";
import { ago, cadence, clock, date, day, daysSince, iso, isQuiet, minutesAgo, size } from "./format";
import { layout, message, type Markup } from "./layout";
import { findApp, history, isFailing, lastCheck, latestReleases, rank, recent, type AppInfo, type AppRelease, type Release } from "./releases";
import { esc, site, type Site } from "./site";

// The release list, a page for each app, and the feeds. Everything is in the HTML, so it all works without JavaScript.

type App = { Bindings: Env };
const show = async (c: Context<App>, page: Parameters<typeof layout>[1], status: 200 | 404 = 200) => c.html(await layout(site(c.env), page), status);

const time = (at: string, text = day(at)): Markup => html`<time datetime="${iso(at)}" title="${day(at)}, ${clock(at)}">${text}</time>`;
const COPY = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>');
const DOWN = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-4.5 5 5 5-5M5 20h14"/></svg>');
const LINK = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 6 .4l3-3a4.2 4.2 0 0 0-6-6l-1.5 1.5M14 10a4 4 0 0 0-6-.4l-3 3a4.2 4.2 0 0 0 6 6l1.5-1.5"/></svg>');
/** Copies text. what is read out and announced, so it names the app as well. */
const copy = (text: string, what: string, kind: string, label: Markup | string = COPY, style = "icon"): Markup =>
  html`<button type="button" class="copy ${style}" data-copy="${text}" data-kind="${kind}" aria-label="Copy ${what}" title="Copy ${what}">${label}</button>`;
/** A version that wraps on a narrow screen does so after a dot, never inside a number. */
const num = (version: string): Markup => html`<span class="num">${raw(esc(version).replaceAll(".", ".<wbr>"))}</span>`;
const shortHash = (sha: string): string => `${sha.slice(0, 8)}…${sha.slice(-4)}`;
const best = (r: Release): string | null => r.direct ?? r.permanent;

// ---- The list ----

const SORTS = { name: "App", released: "Found", size: "Size" } as const;
type Sort = keyof typeof SORTS;

function sorted(apps: AppRelease[], by: Sort, desc: boolean): AppRelease[] {
  const value = { name: (a: AppRelease, b: AppRelease) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }), released: (a: AppRelease, b: AppRelease) => a.release.at.localeCompare(b.release.at), size: (a: AppRelease, b: AppRelease) => a.release.bytes - b.release.bytes }[by];
  return [...apps].sort((a, b) => (desc ? -1 : 1) * value(a, b));
}

const row = (s: Site, a: AppRelease, hidden: boolean): Markup => {
  const r = a.release, url = best(r), fresh = daysSince(r.at) < 7;
  return html`<tr ${hidden ? raw("hidden") : ""} data-name="${a.name.toLowerCase()}" data-ids="${`${a.app_id} ${a.identifier}`.toLowerCase()}" data-more="${a.description.toLowerCase()}" data-released="${iso(r.at)}" data-size="${r.bytes}">
<th scope="row"><a class="app" href="${s.base}/app/${encodeURIComponent(a.slug)}">${a.name}</a>${isFailing(a.check) ? html` <span class="tag wait">Checks failing</span>` : ""}</th>
<td class="v">${num(r.version)}${copy(r.version, `${a.name} version`, "version")}</td>
<td class="when">${time(r.at, ago(r.at))}${fresh ? html` <span class="tag new">New</span>` : ""}<small>${day(r.at)}</small></td>
<td class="size">${size(r.bytes)}</td>
<td class="hash">${r.sha256 ? html`<code title="${r.sha256}">${shortHash(r.sha256)}</code>${copy(r.sha256, `${a.name} SHA-256`, "checksum")}` : html`<span class="muted">${r.permanent ? "Not ready yet" : "Not published"}</span>`}</td>
<td class="get">${url ? html`${copy(url, `${a.name} download link`, "url", LINK)}<a class="icon" href="${url}" rel="noopener" aria-label="Download ${a.name} ${r.version}" title="Download">${DOWN}</a>` : ""}</td></tr>`;
};

async function home(c: Context<App>) {
  const old = c.req.query("app");
  const s = site(c.env);
  if (old) {
    const app = await findApp(c.env.DB, old);
    return c.redirect(app ? `${s.base}/app/${encodeURIComponent(app.slug)}` : `${s.base}/?q=${encodeURIComponent(old)}`, app ? 301 : 302);
  }
  const { apps, lastCheck: checked } = await latestReleases(c.env.DB);
  const q = (c.req.query("q") ?? "").trim().slice(0, 100), asked = c.req.query("sort") ?? "";
  const by: Sort = Object.hasOwn(SORTS, asked) ? asked as Sort : "released", dir = c.req.query("dir"), desc = dir ? dir === "desc" : by !== "name";
  const ranks = new Map(apps.map((a) => [a, q ? rank(a, q) : 0])), found = apps.filter((a) => ranks.get(a) !== null).length;
  // Apps that don't match are sent too, hidden, so that the search can be changed without another visit.
  const inOrder = sorted(apps, by, desc), list = q && !asked ? inOrder.sort((a, b) => (ranks.get(a) ?? 9) - (ranks.get(b) ?? 9)) : inOrder;
  const week = apps.filter((a) => daysSince(a.release.at) < 7).length;
  const head = (key: Sort) => {
    const on = key === by && (!q || !!asked), next = on ? (desc ? "asc" : "desc") : key === "name" ? "asc" : "desc";
    return html`<th scope="col" class="${key}" ${on ? html`aria-sort="${desc ? "descending" : "ascending"}"` : ""}><a href="?${q ? `q=${encodeURIComponent(q)}&` : ""}sort=${key}&dir=${next}" data-sort="${key}">${SORTS[key]}</a></th>`;
  };
  return show(c, {
    title: "Latest Mac app versions, downloads and checksums", path: "/", wide: true, noindex: !!(q || asked),
    description: `Current versions of ${apps.length} Mac apps that IT teams deploy, with release dates, direct installer links and SHA-256 checksums. Checked every hour.`,
    data: { "@context": "https://schema.org", "@type": "WebSite", name: s.name, url: `${s.url}/`, potentialAction: { "@type": "SearchAction", target: `${s.url}/?q={query}`, "query-input": "required name=query" } },
    body: html`<div class="intro"><div><h1>Latest versions of the Mac apps you deploy</h1>
<p class="lead">Versions, installer links and checksums for ${apps.length} apps, read from the vendors' own downloads every hour.</p></div>
<p class="pulse">${checked ? html`<b class="${daysSince(checked) > 0.1 ? "off" : ""}">Checked ${time(checked, minutesAgo(checked))}</b>` : html`<b class="off">Not checked yet</b>`}<span>${week === 1 ? "1 app" : `${week} apps`} had a new version this week</span></p></div>
<form class="find" role="search" method="get" action="${s.base}/"><label class="unseen" for="q">Find an app</label><input type="search" id="q" name="q" value="${q}" placeholder="Find an app" autocomplete="off" autocapitalize="off" spellcheck="false"><kbd aria-hidden="true">/</kbd><button class="noscript">Find</button><a class="button quiet" href="${s.base}/subscribe">Get email alerts</a></form>
<p id="none" class="card" ${found ? raw("hidden") : ""}>${apps.length ? html`No tracked app matches that. <a href="${s.base}/suggest">Suggest it</a>, or <a href="${s.base}/">show every app</a>.` : "No releases yet. They appear here after the first check."}</p>
<div class="sheet" id="list" ${found ? "" : raw("hidden")}><table class="releases"><caption class="unseen">The newest release of each app</caption><thead><tr>${head("name")}<th scope="col">Version</th>${head("released")}${head("size")}<th scope="col" class="hash">SHA-256</th><th scope="col" class="get">Download</th></tr></thead>
<tbody>${list.map((a) => row(s, a, ranks.get(a) === null))}</tbody></table></div>`,
  });
}

// ---- One app ----

const WEEKS = 53, CELL = 14;
/** A year of releases, one square a day. The empty squares are a repeated pattern, which keeps the page small. */
function calendar(name: string, all: Release[]): Markup | "" {
  const DAY = 86400_000, today = Math.floor(Date.now() / DAY), monday = today - ((today + 3) % 7), first = monday - (WEEKS - 1) * 7;
  const days = new Map<number, string[]>();
  for (const r of all) {
    const n = Math.floor(date(r.at).getTime() / DAY);
    if (n >= first) days.set(n, [...(days.get(n) ?? []), r.version]);
  }
  if (!days.size) return "";
  const total = [...days.values()].flat().length, x = (n: number) => Math.floor((n - first) / 7) * CELL, y = (n: number) => ((n - first) % 7) * CELL;
  const months: Markup[] = [];
  for (let week = 0, last = -1; week < WEEKS; week++) {
    const d = new Date((first + week * 7) * DAY), m = d.getUTCMonth();
    if (m !== last && d.getUTCDate() <= 7 && week < WEEKS - 2) months.push(html`<text x="${week * CELL}" y="10">${d.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}</text>`);
    last = m;
  }
  const summary = `${total} release${total === 1 ? "" : "s"} on ${days.size} day${days.size === 1 ? "" : "s"}.`;
  return html`<section class="card" aria-labelledby="activity"><h2 id="activity">The last year</h2><p class="muted">${summary}</p>
<div class="year" tabindex="0" role="region" aria-label="Release calendar"><svg viewBox="0 0 ${WEEKS * CELL} ${7 * CELL + 18}" width="${WEEKS * CELL}" height="${7 * CELL + 18}" role="img" aria-label="${name}: ${summary}">
<defs><pattern id="d" width="${CELL}" height="${CELL}" patternUnits="userSpaceOnUse"><rect width="11" height="11" rx="2.5" class="d0"/></pattern></defs>${months}
<g transform="translate(0 18)"><rect width="${(WEEKS - 1) * CELL}" height="${7 * CELL}" fill="url(#d)"/><rect x="${(WEEKS - 1) * CELL}" width="${CELL}" height="${(today - monday + 1) * CELL}" fill="url(#d)"/>
${[...days].map(([n, versions]) => html`<rect x="${x(n)}" y="${y(n)}" width="11" height="11" rx="2.5" class="d${Math.min(3, versions.length)}"><title>${day(new Date(n * DAY).toISOString())}: ${versions.join(", ")}</title></rect>`)}</g></svg></div></section>`;
}

const KINDS = { pkg: "Package (PKG)", dmg: "Disk image (DMG)", zip: "ZIP archive" };
const macs = (archs: string[] = []): string => (archs.length > 1 ? "Apple silicon and Intel Macs" : archs[0] === "arm64" ? "Apple silicon Macs" : archs[0] ? "Intel Macs" : "");
const parts = (r: Release): Markup => html`<ul class="parts">${r.parts.map((x) => html`<li><b>${x.name}</b> <span class="num">${x.version}</span><small>${x.id}</small></li>`)}</ul>`;
const SHOWN = 12;

async function appPage(c: Context<App>) {
  const s = site(c.env), wanted = c.req.param("id") ?? "", app = await findApp(c.env.DB, wanted);
  if (!app) return notFound(c, `There's no app called “${wanted.slice(0, 80)}” here.`);
  if (wanted !== app.slug) return c.redirect(`${s.base}/app/${encodeURIComponent(app.slug)}`, 301);
  const [all, check] = await Promise.all([history(c.env.DB, app.identifier), app.app_id ? lastCheck(c.env.DB, app.app_id) : null]), now = all[0], path = `/app/${encodeURIComponent(app.slug)}`;
  const crumbs = html`<nav class="crumbs" aria-label="You are here"><a href="${s.base}/">Releases</a><span aria-hidden="true">/</span><span aria-current="page">${app.name}</span></nav>`;
  const feed = { path: `${path}/feed.xml`, title: `${app.name} releases` };
  if (!now) return show(c, { title: app.name, path, noindex: true, feed, body: html`${crumbs}<h1>${app.name}</h1><p class="card">No release has been found yet. New apps are checked within the hour.</p>` });
  const everything = c.req.query("history") === "all", list = everything ? all : all.slice(0, SHOWN), url = best(now), every = cadence(all.map((r) => r.at));
  const fact = (label: string, value: Markup | string, wide = false) => html`<div class="${wide ? "full" : ""}"><dt>${label}</dt><dd>${value}</dd></div>`;
  const needs = now.facts.minOs ? `macOS ${now.facts.minOs.replace(/(\.0)+$/, "")} or later` : "", runs = macs(now.facts.archs);
  const command = `curl -fsS "${s.url}/api/app/${app.slug}/latest" | plutil -extract version raw -`;
  return show(c, {
    title: `${app.name} for Mac: version ${now.version}, download and checksum`, path, noindex: everything, wide: true, feed,
    description: `${app.name} ${now.version} for macOS was found on ${day(now.at)} (${size(now.bytes)}). ${now.permanent ? "Installer link, SHA-256 checksum and" : "Bundle details and"} the history of ${all.length} release${all.length === 1 ? "" : "s"}.`,
    data: { "@context": "https://schema.org", "@graph": [
      { "@type": "SoftwareApplication", name: app.name, operatingSystem: needs || "macOS", applicationCategory: "BusinessApplication", softwareVersion: now.version, dateModified: iso(now.at), fileSize: size(now.bytes), url: `${s.url}${path}`, ...(url ? { downloadUrl: url } : {}), ...(app.release_notes_url ? { releaseNotes: app.release_notes_url } : {}) },
      { "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Releases", item: `${s.url}/` }, { "@type": "ListItem", position: 2, name: app.name, item: `${s.url}${path}` }] },
    ] },
    body: html`${crumbs}<div class="title"><div><h1>${app.name}</h1>${app.description ? html`<p class="lead">${app.description}</p>` : ""}</div></div>
${app.tracked ? "" : html`<p class="note">This app is no longer checked for new releases. Its history is kept here.</p>`}${check && app.tracked && isFailing(check) ? html`<p class="note wait">The last ${check.failures} hourly checks of this app failed, so there may be a newer version than this one.</p>` : app.tracked && isQuiet(all.map((r) => r.at)) ? (every ? html`<p class="note wait">Nothing new has been found since ${day(now.at)}, which is unusual for this app. The vendor may have moved the download, so check their website before relying on this.</p>` : daysSince(now.at) > 180 ? html`<p class="note">Nothing new has been found since ${day(now.at)}. This app isn't updated often, so that may be right. The vendor's website will say.</p>` : "") : ""}
<section class="card current" aria-labelledby="current"><div class="hero"><div><h2 id="current">${app.tracked ? "Current version" : "Last version found"}</h2><p class="big">${num(now.version)}${copy(now.version, `${app.name} version`, "version")}</p>
<p>Found ${time(now.at, ago(now.at))}, ${day(now.at)} at ${clock(now.at)}.${every && app.tracked ? ` Usually updated about every ${every === 1 ? "day" : `${every} days`}.` : ""}${check?.at && app.tracked && !isFailing(check) ? html` Checked ${minutesAgo(check.at)}.` : ""}</p></div>
<div class="actions">${url ? html`<a class="button" href="${url}" rel="noopener">Download <small>${size(now.bytes)}</small></a>` : ""}${app.tracked ? html`<a class="button quiet" href="${s.base}/subscribe?app=${encodeURIComponent(app.app_id!)}">Email me new versions</a>` : ""}${app.release_notes_url ? html`<a class="button quiet" href="${app.release_notes_url}" rel="noopener">Release notes</a>` : ""}</div></div>
<dl class="facts">
${now.permanent ? fact("SHA-256", now.sha256 ? html`<code>${now.sha256}</code>${copy(now.sha256, `${app.name} SHA-256`, "checksum")}` : "Not ready yet. It's added once the download has been hashed.", true) : ""}
${now.direct ? fact("This exact installer", html`<a href="${now.direct}" rel="noopener">${now.direct}</a>${copy(now.direct, "the link to this installer", "url")}`, true) : ""}
${now.permanent && now.permanent !== now.direct ? fact("Always the newest", html`<a href="${now.permanent}" rel="noopener">${now.permanent}</a>${copy(now.permanent, "the link that always gives the newest version", "url")}`, true) : ""}
${now.permanent ? "" : fact("Download", "The vendor doesn't publish an address for this one.", true)}
${needs || runs ? fact("Installs on", `${needs}${needs && runs ? ", " : ""}${runs}`) : ""}
${now.facts.kind ? fact("Installer type", KINDS[now.facts.kind]) : ""}
${now.facts.signer ? fact("Signed by", html`<span>${now.facts.signer}</span>`) : ""}${now.facts.team ? fact("Team identifier", html`<code>${now.facts.team}</code>${copy(now.facts.team, "team identifier", "identifier")}`) : ""}
${now.facts.appVersion && now.facts.appVersion !== now.version && app.type !== "suite" ? fact("Version the app reports", html`${num(now.facts.appVersion)}${copy(now.facts.appVersion, "the version the app reports", "version")}`) : ""}
${fact("Package identifier", html`<code>${app.identifier}</code>${copy(app.identifier, "package identifier", "identifier")}`)}
${app.type !== "suite" && now.bundleId && now.bundleId !== app.identifier ? fact("Bundle identifier", html`<code>${now.bundleId}</code>${copy(now.bundleId, "bundle identifier", "identifier")}`) : ""}
${app.type !== "suite" && now.appPath ? fact("Installs to", html`<code>${now.appPath}</code>${copy(now.appPath, "install path", "path")}`) : ""}
${fact("Size", `${size(now.bytes)} download${now.installKb ? `, ${size(now.installKb * 1024)} installed` : ""}`)}${now.modified ? fact("Vendor's date for the file", html`${time(now.modified)}`) : ""}</dl></section>
${now.parts.length ? html`<section class="card" aria-labelledby="inside"><h2 id="inside">Also in this installer</h2>${parts(now)}</section>` : ""}
<section class="card" aria-labelledby="script"><h2 id="script">Use it in a script</h2><p>This prints the current version, using only what comes with macOS.</p><div class="code"><pre tabindex="0"><code>${command}</code></pre>${copy(command, "the command", "command")}</div>
<p class="muted"><a href="${s.base}/api">Read the API guide</a>, or follow <a href="${s.base}${feed.path}">this app's feed</a>.</p></section>
${calendar(app.name, all)}
<section class="card" aria-labelledby="history"><h2 id="history">Release history</h2>
<table class="releases old"><caption class="unseen">Releases of ${app.name}, newest first</caption><thead><tr><th scope="col">Version</th><th scope="col">Found</th><th scope="col">Size</th><th scope="col" class="hash">SHA-256</th><th scope="col" class="get">Download</th></tr></thead><tbody>
${list.map((r, i) => html`<tr><th scope="row" class="v">${num(r.version)}${copy(r.version, `version ${r.version}`, "version")}</th><td class="when">${time(r.at)}<small>${ago(r.at)}</small></td><td class="size">${size(r.bytes)}</td>
<td class="hash">${r.sha256 ? html`<code title="${r.sha256}">${shortHash(r.sha256)}</code>${copy(r.sha256, `the SHA-256 of ${r.version}`, "checksum")}` : html`<span class="muted">${r.permanent ? "Not ready yet" : "Not published"}</span>`}</td>
<td class="get">${r.direct || (!i && url) ? html`${copy(r.direct ?? url!, `the download link for ${r.version}`, "url", LINK)}<a class="icon" href="${r.direct ?? url!}" rel="noopener" aria-label="Download ${r.version}" title="Download">${DOWN}</a>` : r.permanent ? html`<span class="muted">Gone</span>` : ""}</td></tr>
${i && r.parts.length ? html`<tr class="more"><td colspan="5"><details><summary>${r.parts.length} other part${r.parts.length === 1 ? "" : "s"}<span class="unseen"> in ${r.version}</span></summary>${parts(r)}</details></td></tr>` : ""}`)}</tbody></table>
${all.length > list.length ? html`<p class="after"><a class="button quiet" href="?history=all#history">Show all ${all.length} releases</a></p>` : ""}
<p class="muted">“Found” is when an hourly check first saw the release. “Gone” means the vendor has taken that installer down, or serves a newer one from the same address.</p></section>`,
  });
}

export async function notFound(c: Context<App>, text = "The address may be old, or have a typing mistake in it.") {
  const { base } = site(c.env);
  return show(c, { title: "Page not found", noindex: true, event: "404", eventDetails: { path: c.req.path.slice(0, 200) }, body: message("We can't find that page", text, html`<form role="search" class="row" action="${base}/"><input type="search" name="q" aria-label="Find an app" placeholder="Find an app"><button>Find</button></form><p><a href="${base}/">See every app</a></p>`) }, 404);
}

// ---- Feeds ----

function atom(s: Site, title: string, path: string, page: string, items: Array<{ app: AppInfo; release: Release }>): string {
  const updated = items[0] ? iso(items[0].release.at) : "1970-01-01T00:00:00Z";
  return `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><title>${esc(title)}</title><id>${esc(s.url + path)}</id><link rel="self" href="${esc(s.url + path)}"/><link href="${esc(s.url + page)}"/><updated>${updated}</updated><author><name>${esc(s.name)}</name></author>
${items.map(({ app, release: r }) => {
    const link = `${s.url}/app/${encodeURIComponent(app.slug)}`, facts = [`Size: ${size(r.bytes)}`, r.sha256 && `SHA-256: ${r.sha256}`, r.direct && `Download: ${r.direct}`, app.release_notes_url && `Release notes: ${app.release_notes_url}`].filter(Boolean);
    return `<entry><title>${esc(`${app.name} ${r.version}`)}</title><id>${esc(`${link}#${r.id}`)}</id><link href="${esc(link)}"/><updated>${iso(r.at)}</updated><content type="text">${esc(facts.join("\n"))}</content></entry>`;
  }).join("\n")}</feed>`;
}
const FEED = { "Content-Type": "application/atom+xml; charset=utf-8", "Cache-Control": "public, max-age=900" };

export const pageRoutes = new Hono<App>()
  .get("/", home)
  .get("/app", (c) => c.redirect(`${site(c.env).base}/`, 301))
  .get("/app/:id", appPage)
  .get("/feed.xml", async (c) => {
    const s = site(c.env);
    return c.body(atom(s, `${s.name}: new releases`, "/feed.xml", "/", (await recent(c.env.DB, 60)).map((a) => ({ app: a, release: a.release }))), 200, FEED);
  })
  .get("/app/:id/feed.xml", async (c) => {
    const s = site(c.env), app = await findApp(c.env.DB, c.req.param("id"));
    if (!app) return notFound(c);
    const path = `/app/${encodeURIComponent(app.slug)}`;
    return c.body(atom(s, `${app.name} releases`, `${path}/feed.xml`, path, (await history(c.env.DB, app.identifier)).slice(0, 40).map((release) => ({ app, release }))), 200, FEED);
  });
