import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { adminRoutes } from "./admin";
import * as api from "./api";
import { handleMailEvent, type MailEvent } from "./bounces";
import { log } from "./db";
import { handleChecksum, handleScan, retryChecksums, startScan, startValidation, type ChecksumJob, type ScanJob } from "./jobs";
import { handleMail, requeueStuck, type MailJob } from "./mail";
import page from "./page.html";
import { compare } from "./parity";
import { publicRoutes } from "./public";
import { esc, site, type Site } from "./site";
import { statusData, statusPage } from "./status";

type App = { Bindings: Env };

const DAILY_HOUR = 3; // UTC

/** The page is rendered when the Worker is built; what differs between sites is filled in here. */
const home = (s: Site): string => page
  .replaceAll("@@BASE@@", s.base).replaceAll("@@URL@@", () => esc(s.url)).replaceAll("@@NAME@@", () => esc(s.name)).replaceAll("@@SOURCE@@", () => esc(s.source))
  .replace("<!--ANALYTICS-->", () => (s.analytics ? `<script defer src="${esc(s.analytics.script)}" data-site="${esc(s.analytics.id)}"></script>` : ""));

// Paths here are relative to the path in SITE_URL, which fetch() strips, so the tracker can live at any address.
const routes = new Hono<App>()
  .use(async (c, next) => {
    await next();
    if (c.env.NOINDEX === "true") c.header("X-Robots-Tag", "noindex");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
  })
  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT name FROM tracked_apps WHERE enabled = 1 ORDER BY name COLLATE NOCASE").all<{ name: string }>();
    const items = results.map((r) => `<li>${esc(r.name)}</li>`).join("");
    return c.html(home(site(c.env)).replace("<!--APP_COUNT-->", String(results.length)).replace("<!--APP_LIST-->", () => items));
  })
  .get("/api/stats", async (c) => c.json(await api.stats(c.env.DB)))
  .get("/api/apps", async (c) => c.json(await api.apps(c.env.DB)))
  .get("/api/latest", async (c) => c.json(await api.latest(c.env.DB)))
  .get("/api/all-versions", async (c) => c.json(await api.allVersions(c.env.DB)))
  .get("/api/app/:id/versions", async (c) => c.json(await api.appVersions(c.env.DB, c.req.param("id"))))
  .get("/api/app/:id/heatmap", async (c) => c.json(await api.heatmap(c.env.DB, c.req.param("id"))))
  .get("/status", async (c) => c.html(await statusPage(c.env.DB)))
  .get("/status.json", async (c) => c.json(await statusData(c.env.DB)))
  .route("/", publicRoutes)
  .route("/admin", adminRoutes)
  .get("/static/*", (c) => c.env.ASSETS.fetch(c.req.raw));

routes.onError((e, c) => {
  if (e instanceof HTTPException) return e.getResponse();
  console.error(JSON.stringify({ level: "ERROR", source: "web", path: c.req.path, message: e.message }));
  return c.json({ error: "Something went wrong" }, 500);
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { base } = site(env);
    if (base) {
      // The page's links are relative, so its address needs the trailing slash.
      if (url.pathname === "/" || url.pathname === base) return Response.redirect(`${url.origin}${base}/${url.search}`, 302);
      if (!url.pathname.startsWith(`${base}/`)) return new Response("Not found", { status: 404 });
      url.pathname = url.pathname.slice(base.length);
    }
    return routes.fetch(new Request(url, request), env, ctx);
  },

  async scheduled(_event, env) {
    // Compare first: the last hour's scans have finished by now, this hour's haven't started.
    try {
      await compare(env);
    } catch (e) {
      await log(env.DB, "WARN", "parity", e instanceof Error ? e.message : String(e));
    }
    await startScan(env);
    await retryChecksums(env);
    await startValidation(env);
    await requeueStuck(env);
    if (new Date().getUTCHours() >= DAILY_HOUR) await env.SCANS.send({ kind: "daily" });
  },

  async queue(batch, env) {
    if (batch.queue.endsWith("-mail")) return handleMail(env, batch.messages as Message<MailJob>[]);
    for (const message of batch.messages) {
      if (batch.queue.endsWith("-mail-events")) await handleMailEvent(env, message.body as MailEvent);
      else if (batch.queue.endsWith("-checksums")) await handleChecksum(env, message as Message<ChecksumJob>);
      else await handleScan(env, message as Message<ScanJob>);
    }
  },
} satisfies ExportedHandler<Env, ScanJob | ChecksumJob | MailJob | MailEvent>;
