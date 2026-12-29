import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import assets from "./assets.json";
import type { Site } from "./site";

export type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;
interface Page {
  title: string;
  body: Markup | Markup[];
  /** The page's address on this site. It marks the current link, and is the canonical address of a public page. */
  path?: string;
  description?: string;
  links?: Array<[path: string, label: string]>;
  wide?: boolean;
  /** Recorded in the site's analytics, when those are set up. */
  event?: string | null;
  /** What to record with the event. Never anything that identifies a person. */
  eventDetails?: Record<string, string>;
  /** Keeps a private link out of browser history and analytics. */
  hideQuery?: boolean;
  private?: boolean;
  noindex?: boolean;
  /** Structured data for search engines. */
  data?: object;
  /** The feed for this page, when it isn't the site's own. */
  feed?: { path: string; title: string };
}

const PUBLIC: Page["links"] = [["/", "Releases"], ["/subscribe", "Email alerts"], ["/suggest", "Suggest an app"], ["/api", "API"]];

/** Scripts, styles and connections can only come from this site, and from the analytics service if there is one. */
export function policy(s: Site, inlineStyles = false): string {
  const extra = s.analytics ? ` ${new URL(s.analytics.script).origin}` : "";
  return `default-src 'self'; script-src 'self'${extra}; connect-src 'self'${extra}; style-src 'self'${inlineStyles ? " 'unsafe-inline'" : ""}; img-src 'self' data:${inlineStyles ? " https:" : ""}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

export const stamp = assets.stamp;

export function layout(s: Site, p: Page): Markup {
  const analytics = p.private ? null : s.analytics, hide = p.private || p.hideQuery || p.noindex;
  const canonical = !hide && p.path ? `${s.url}${p.path}` : "", file = (path: string) => `${s.base}/static/${path}?v=${stamp}`;
  const heading = p.title === s.name ? s.name : `${p.title} | ${s.name}`;
  return html`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${heading}</title>
${p.description ? html`<meta name="description" content="${p.description}">` : ""}${hide ? html`<meta name="robots" content="noindex">` : ""}${p.private || p.hideQuery ? html`<meta name="referrer" content="no-referrer">` : ""}
${canonical ? html`<link rel="canonical" href="${canonical}"><meta property="og:type" content="website"><meta property="og:site_name" content="${s.name}"><meta property="og:title" content="${p.title}"><meta property="og:url" content="${canonical}">${p.description ? html`<meta property="og:description" content="${p.description}">` : ""}<meta property="og:image" content="${s.url}/static/img/og-image.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">` : ""}
<link rel="stylesheet" href="${file("css/pages.css")}"><script defer src="${file("js/site.js")}"></script>
${analytics ? html`<script defer src="${analytics.script}" data-site="${analytics.id}"></script>` : ""}
<link rel="icon" href="${file("img/favicon.ico")}" sizes="32x32"><link rel="icon" type="image/png" sizes="32x32" href="${file("img/icon-32.png")}"><link rel="apple-touch-icon" href="${file("img/apple-touch-icon.png")}">
${p.private ? "" : html`<link rel="alternate" type="application/atom+xml" title="${s.name}: new releases" href="${s.base}/feed.xml">`}${p.feed ? html`<link rel="alternate" type="application/atom+xml" title="${p.feed.title}" href="${s.base}${p.feed.path}">` : ""}
${p.data ? raw(`<script type="application/ld+json">${JSON.stringify(p.data).replace(/</g, "\\u003c")}</script>`) : ""}</head>
<body${p.hideQuery ? raw(" data-hide-query") : ""}${analytics ? raw(" data-analytics") : ""} ${analytics && p.event ? html`data-event="${p.event}" ${p.eventDetails ? html`data-event-details="${JSON.stringify(p.eventDetails)}"` : ""}` : ""}><a class="skip" href="#main">Skip to the content</a>
<header class="bar"><div class="bar-in"><a class="brand" href="${s.base}/"><img src="${file("img/logo.png")}" alt="" width="28" height="28"><span>${s.name}</span></a>
${(p.links ?? PUBLIC!).length ? html`<nav class="links" aria-label="Main">${(p.links ?? PUBLIC!).map(([path, label]) => html`<a href="${s.base}${path}" ${path === p.path ? raw('aria-current="page"') : ""}>${label}</a>`)}</nav>` : ""}</div></header>
<main id="main" class="${p.wide ? "wide" : ""}">${p.body}</main>
<footer><div class="foot">${p.private ? "" : html`<nav aria-label="More"><a href="${s.base}/status">Status</a><a href="${s.base}/feed.xml">Release feed</a><a href="${s.base}/api">API</a><a href="${s.base}/suggest">Suggest an app</a>${s.source ? html`<a href="${s.source}">Source code</a>` : ""}${s.contact ? html`<a href="mailto:${s.contact}">Contact</a>` : ""}</nav>`}
<p>An independent tool, not supported by any of the vendors whose apps it tracks. The data comes without warranty.</p><p>${s.name}, version ${s.version}</p></div></footer><p id="said" class="unseen" role="status"></p></body></html>`;
}

export const message = (title: string, text: string, more: Markup | "" = "", bad = false): Markup =>
  html`<h1>${title}</h1><div class="card"><p ${bad ? raw('role="alert"') : ""}>${text}</p>${more}</div>`;
