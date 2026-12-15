import { log, now, setMeta } from "./db";
import { insertMail, queueMail, type NewMail } from "./mail";
import { getSettings } from "./settings";

interface Pending { id: number; app_id: string; announce_from: string; version: string }

/**
 * Sends each subscriber one email covering every new release they follow, however many there are. Runs a while after
 * a scan, so checksums are normally ready; a release still waiting after two hours goes out without one.
 */
export async function announceReleases(env: Env): Promise<number> {
  const db = env.DB, cutoff = new Date(Date.now() - 2 * 3600_000).toISOString().slice(0, -1);
  const { results } = await db.prepare(
    `SELECT v.id, t.app_id, v.announce_from, v.version FROM versions v JOIN tracked_apps t ON t.identifier = v.package_identifier
     WHERE v.announce_from IS NOT NULL AND v.announced_at IS NULL AND t.enabled = 1 AND (v.checksum_sha256 IS NOT NULL OR v.first_detected < ?)
     ORDER BY v.first_detected, v.id`,
  ).bind(cutoff).all<Pending>();
  if (!results.length) return 0;

  // Two releases of one app since the last run: announce the newest, from the version people last heard about.
  const perApp = new Map<string, { id: number; from: string; to: string }>();
  for (const r of results) perApp.set(r.app_id, { id: r.id, from: perApp.get(r.app_id)?.from ?? r.announce_from, to: r.version });
  for (const [app, r] of perApp) if (r.from === r.to) perApp.delete(app);

  const { results: people } = await db.prepare(
    `SELECT s.id, s.email, (SELECT json_group_array(app_id) FROM subscriptions p WHERE p.subscriber_id = s.id) AS apps FROM subscribers s WHERE s.confirmed = 1 AND s.active = 1`,
  ).all<{ id: number; email: string; apps: string }>();
  const mails: NewMail[] = [];
  for (const person of people) {
    const apps = JSON.parse(person.apps) as string[];
    const releases = [...perApp].filter(([app]) => !apps.length || apps.includes(app)).map(([, r]) => ({ id: r.id, from: r.from }));
    if (releases.length) mails.push({ kind: "digest", recipient: person.email, subscriberId: person.id, data: { releases } });
  }
  // One transaction: either the emails exist and the releases are marked as announced, or neither.
  const [inserted] = await db.batch<{ id: number }>([
    insertMail(db, mails),
    db.prepare("UPDATE versions SET announced_at = ? WHERE announced_at IS NULL AND id IN (SELECT value FROM json_each(?))").bind(now(), JSON.stringify(results.map((r) => r.id))),
  ]);
  await queueMail(env, inserted!.results.map((r) => r.id));
  await log(db, "INFO", "email", `${perApp.size} release(s) announced to ${mails.length} subscriber(s)`);
  return mails.length;
}

/** One email for all the suggestions made since the last run. */
export async function alertSuggestions(env: Env): Promise<void> {
  const to = (await getSettings(env.DB)).suggestion_notify_email;
  if (!to) return;
  const { results } = await env.DB.prepare("SELECT id FROM suggestions WHERE status = 'pending' AND alerted_at IS NULL").all<{ id: number }>();
  if (!results.length) return;
  const ids = results.map((r) => r.id);
  const [inserted] = await env.DB.batch<{ id: number }>([
    insertMail(env.DB, [{ kind: "suggestions", recipient: to, subscriberId: null, data: { ids } }]),
    env.DB.prepare("UPDATE suggestions SET alerted_at = ? WHERE id IN (SELECT value FROM json_each(?))").bind(now(), JSON.stringify(ids)),
  ]);
  await queueMail(env, inserted!.results.map((r) => r.id));
}

/** Only one run at a time: two overlapping ones would both see the same unannounced releases. */
export async function notify(env: Env): Promise<void> {
  const claimed = await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('notify_running', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE CAST(value AS INTEGER) < ?2 RETURNING key",
  ).bind(String(Date.now()), Date.now() - 10 * 60_000).first();
  if (!claimed) return;
  try {
    await announceReleases(env);
    await alertSuggestions(env);
  } finally {
    await setMeta(env.DB, "notify_running", "0");
  }
}
