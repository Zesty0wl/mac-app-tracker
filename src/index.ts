import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { adminRoutes } from "./admin";
import * as api from "./api";
import { handleMailEvent, type MailEvent } from "./bounces";
import { log } from "./db";
import { handleChecksum, handleScan, retryChecksums, startScan, startValidation, type ChecksumJob, type ScanJob } from "./jobs";
import { handleMail, requeueStuck, type MailJob } from "./mail";
import { policy, stamp } from "./layout";
import { notFound, pageRoutes } from "./pages";
import { docRoutes } from "./docs";
import { compare } from "./parity";
import { publicRoutes } from "./public";
import { findApp } from "./releases";
import { site } from "./site";
import { statusRoutes } from "./status";

type App = { Bindings: Env };

const DAILY_HOUR = 3; // UTC

const identifier = async (db: D1Database, id: string): Promise<string> => (await findApp(db, id))?.identifier ?? id;

// Paths here are relative to the path in SITE_URL, which fetch() strips, so the tracker can live at any address.
const routes = new Hono<App>()
  .use(async (c, next) => {
    await next();
    if (c.env.NOINDEX === "true") c.header("X-Robots-Tag", "noindex");
    // Reading the public data from another site's page is fine: there's nothing private in it.
    if (c.req.method === "GET" && /^\/(api\/|status\.json|.*feed\.xml)/.test(c.req.path)) c.header("Access-Control-Allow-Origin", "*");
    c.header("X-Content-Type-Options", "nosniff");
    if (!c.res.headers.has("Content-Security-Policy")) c.header("Content-Security-Policy", policy(site(c.env)));
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  })
  .get("/api/stats", async (c) => c.json(await api.stats(c.env.DB)))
  .get("/api/apps", async (c) => c.json(await api.apps(c.env.DB)))
  .get("/api/latest", async (c) => c.json(await api.latest(c.env.DB)))
  .get("/api/all-versions", async (c) => c.json(await api.allVersions(c.env.DB)))
  .get("/api/app/:id/latest", async (c) => {
    const app = await findApp(c.env.DB, c.req.param("id")), found = app && (await api.latest(c.env.DB, app.identifier)).apps[0];
    return found ? c.json(found) : c.json({ error: "No such app" }, 404);
  })
  // These two have always answered an unknown app with an empty list.
  .get("/api/app/:id/versions", async (c) => c.json(await api.appVersions(c.env.DB, await identifier(c.env.DB, c.req.param("id")))))
  .get("/api/app/:id/heatmap", async (c) => c.json(await api.heatmap(c.env.DB, await identifier(c.env.DB, c.req.param("id")))))
  .route("/", statusRoutes)
  .route("/", docRoutes)
  .route("/", pageRoutes)
  .route("/", publicRoutes)
  .route("/admin", adminRoutes)
  .get("/static/*", async (c) => {
    const file = await c.env.ASSETS.fetch(c.req.raw), res = new Response(file.body, file);
    // The pages ask for files with a stamp that changes whenever any of them does.
    if (file.ok && c.req.query("v") === stamp) res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return res;
  });

routes.notFound((c) => (c.req.path.startsWith("/api/") || c.req.path.startsWith("/static/") ? c.json({ error: "Not found" }, 404) : notFound(c)));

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
      // One address for the front page.
      if (url.pathname === "/" || url.pathname === base) return Response.redirect(`${url.origin}${base}/${url.search}`, 302);
      if (!url.pathname.startsWith(`${base}/`)) return new Response("Not found", { status: 404 });
      url.pathname = url.pathname.slice(base.length);
    }
    if (request.method === "GET" && url.pathname.length > 1 && url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${base}${url.pathname.replace(/\/+$/, "") || "/"}${url.search}`, 301);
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
