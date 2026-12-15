import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Site } from "./site";

export type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;
interface Page {
  title: string;
  body: Markup | Markup[];
  path?: string;
  links?: Array<[path: string, label: string]>;
  wide?: boolean;
  /** Recorded in the site's analytics, when those are set up. */
  event?: string | null;
  /** Keeps a private link out of browser history and analytics. */
  hideQuery?: boolean;
  private?: boolean;
}

const PUBLIC: Page["links"] = [["/", "Releases"], ["/subscribe", "Notifications"], ["/suggest", "Suggest an app"]];

export function layout(s: Site, p: Page): Markup {
  const analytics = p.private ? null : s.analytics;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${p.title} | ${s.name}</title>${p.private || p.hideQuery ? html`<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">` : ""}
${p.hideQuery ? raw("<script>history.replaceState(null,'',location.pathname)</script>") : ""}
<link rel="icon" href="${s.base}/static/img/favicon.ico" sizes="any"><link rel="icon" type="image/png" sizes="32x32" href="${s.base}/static/img/icon-32.png"><link rel="apple-touch-icon" href="${s.base}/static/img/apple-touch-icon.png">
<link rel="stylesheet" href="${s.base}/static/css/pages.css?v=${s.version}">
${analytics ? html`<script defer src="${analytics.script}" data-site="${analytics.id}"></script>${raw("<script>window.qwa=window.qwa||function(){(window.qwa.q=window.qwa.q||[]).push(arguments)}</script>")}` : ""}
${analytics && p.event ? raw(`<script>qwa(${JSON.stringify(p.event).replace(/</g, "\\u003c")})</script>`) : ""}</head>
<body><header class="bar"><div class="bar-in"><a class="brand" href="${s.base}/"><img src="${s.base}/static/img/logo.png" alt="" width="32" height="32">${s.name}</a>
<nav class="links">${(p.links ?? PUBLIC!).map(([path, label]) => html`<a href="${s.base}${path}" ${path === p.path ? raw('aria-current="page"') : ""}>${label}</a>`)}</nav></div></header>
<main class="${p.wide ? "wide" : ""}">${p.body}</main>
<footer><p>${s.name}, version ${s.version}</p><p>Not supported by any of the vendors whose apps it tracks. The data comes without warranty.</p>${s.source ? html`<p><a href="${s.source}">Source code</a></p>` : ""}</footer></body></html>`;
}

export const message = (title: string, text: string, more: Markup | "" = "", bad = false): Markup =>
  html`<h1>${title}</h1><div class="card"><p ${bad ? raw('role="alert"') : ""}>${text}</p>${more}</div>`;
