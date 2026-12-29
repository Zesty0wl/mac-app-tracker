import { now } from "./db";
import { randomToken } from "./limits";
import { enqueue } from "./mail";

export const CONFIRM_DAYS = 56;
const MAILS_PER_HOUR = 3;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const inDays = (days: number): string => new Date(Date.now() + days * 86400_000).toISOString().slice(0, -1);

export function cleanEmail(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

/** Sends the confirmation unless this address has had several in the last hour: anyone can type anyone's address. */
async function sendConfirmation(env: Env, subscriberId: number, email: string, token: string, kind: "confirm" | "reminder" = "confirm"): Promise<void> {
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE recipient = ? AND kind IN ('confirm', 'reminder') AND created_at > ?")
    .bind(email, inDays(-1 / 24)).first<number>("n");
  if ((recent ?? 0) >= MAILS_PER_HOUR) return;
  await enqueue(env, [{ kind, recipient: email, subscriberId, data: { token } }]);
}

/** Records the choice and emails a link. Nothing about an existing subscription changes until the link is used. No apps means all of them. */
export async function subscribe(env: Env, email: string, apps: string[]): Promise<void> {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO subscribers (email, created_at, unsubscribe_token) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING").bind(email, now(), randomToken()).run();
  const id = (await env.DB.prepare("SELECT id FROM subscribers WHERE email = ?").bind(email).first<number>("id"))!;
  await env.DB.prepare("INSERT INTO confirmations (subscriber_id, token, apps, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, token, JSON.stringify(apps), now(), inDays(CONFIRM_DAYS)).run();
  await sendConfirmation(env, id, email, token);
}

/** Sends the newest unused link again. Callers must not reveal whether there was one. */
export async function resendConfirmation(env: Env, email: string, kind: "confirm" | "reminder" = "confirm"): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT c.id, c.token, c.subscriber_id FROM confirmations c JOIN subscribers s ON s.id = c.subscriber_id WHERE s.email = ? AND c.used_at IS NULL ORDER BY c.id DESC LIMIT 1",
  ).bind(email).first<{ id: number; token: string; subscriber_id: number }>();
  if (!row) return false;
  await env.DB.prepare("UPDATE confirmations SET expires_at = ? WHERE id = ?").bind(inDays(CONFIRM_DAYS), row.id).run();
  await sendConfirmation(env, row.subscriber_id, email, row.token, kind);
  return true;
}

export type ConfirmResult = "confirmed" | "invalid" | "expired" | "used";

export async function confirm(db: D1Database, token: string): Promise<ConfirmResult> {
  const row = await db.prepare(
    "SELECT c.subscriber_id, c.expires_at, c.used_at, s.confirmed AND s.active AS live FROM confirmations c JOIN subscribers s ON s.id = c.subscriber_id WHERE c.token = ?",
  ).bind(token).first<{ subscriber_id: number; expires_at: string; used_at: string | null; live: number }>();
  if (!row) return "invalid";
  // Mail scanners often open a link before its reader does, so a second visit has to look like the first.
  if (row.used_at) return row.live ? "confirmed" : "used";
  if (row.expires_at < now()) return "expired";
  const id = row.subscriber_id;
  const newest = "(SELECT apps FROM confirmations WHERE subscriber_id = ?1 AND used_at IS NULL ORDER BY id DESC LIMIT 1)";
  await db.batch([
    db.prepare("DELETE FROM subscriptions WHERE subscriber_id = ?").bind(id),
    db.prepare(`INSERT OR IGNORE INTO subscriptions (subscriber_id, app_id) SELECT ?1, value FROM json_each(${newest})`).bind(id),
    db.prepare("UPDATE subscribers SET confirmed = 1, active = 1, confirmed_at = ?, unsubscribed_at = NULL, bounce_count = 0 WHERE id = ?").bind(now(), id),
    db.prepare("UPDATE confirmations SET used_at = ? WHERE subscriber_id = ? AND used_at IS NULL").bind(now(), id),
  ]);
  return "confirmed";
}

export const findByUnsubscribeToken = (db: D1Database, token: string): Promise<number | null> =>
  db.prepare("SELECT id FROM subscribers WHERE unsubscribe_token = ?1 UNION SELECT subscriber_id FROM old_unsubscribe_tokens WHERE token = ?1").bind(token).first<number>("id");

/** Someone's current choice, from the private link in their emails. null if they aren't subscribed. No apps means all of them. */
export async function choice(db: D1Database, token: string): Promise<{ id: number; email: string; apps: string[] } | null> {
  const id = await findByUnsubscribeToken(db, token);
  const row = id === null ? null : await db.prepare("SELECT email, (SELECT json_group_array(app_id) FROM subscriptions WHERE subscriber_id = s.id) AS apps FROM subscribers s WHERE id = ? AND confirmed AND active").bind(id).first<{ email: string; apps: string }>();
  return row && { id: id!, email: row.email, apps: JSON.parse(row.apps) as string[] };
}
export async function changeChoice(db: D1Database, id: number, apps: string[]): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM subscriptions WHERE subscriber_id = ?").bind(id),
    db.prepare("INSERT OR IGNORE INTO subscriptions (subscriber_id, app_id) SELECT ?1, value FROM json_each(?2)").bind(id, JSON.stringify(apps)),
    // An older confirmation link mustn't undo this.
    db.prepare("UPDATE confirmations SET used_at = ? WHERE subscriber_id = ? AND used_at IS NULL").bind(now(), id),
  ]);
}

/** Also retires unused confirmation links, so an old email can't start things up again. */
export async function unsubscribe(db: D1Database, token: string): Promise<boolean> {
  const id = await findByUnsubscribeToken(db, token);
  if (id === null) return false;
  await db.batch([
    db.prepare("UPDATE subscribers SET active = 0, unsubscribed_at = ? WHERE id = ? AND active = 1").bind(now(), id),
    db.prepare("UPDATE confirmations SET used_at = ? WHERE subscriber_id = ? AND used_at IS NULL").bind(now(), id),
  ]);
  return true;
}

export async function subscriberStats(db: D1Database) {
  const [totals, perApp] = await db.batch([
    db.prepare("SELECT COUNT(*) AS total_subscribers, COALESCE(SUM(confirmed), 0) AS confirmed_subscribers, COALESCE(SUM(confirmed AND active), 0) AS active_subscribers, COALESCE(SUM(NOT confirmed), 0) AS pending_confirmations FROM subscribers"),
    db.prepare("SELECT p.app_id, COUNT(*) AS n FROM subscriptions p JOIN subscribers s ON s.id = p.subscriber_id WHERE s.confirmed AND s.active GROUP BY p.app_id ORDER BY p.app_id"),
  ]);
  return {
    ...(totals!.results[0] as { total_subscribers: number; confirmed_subscribers: number; active_subscribers: number; pending_confirmations: number }),
    app_subscription_counts: Object.fromEntries((perApp!.results as Array<{ app_id: string; n: number }>).map((r) => [r.app_id, r.n])),
  };
}

export async function deleteUnconfirmed(db: D1Database, days: number): Promise<number> {
  const { results } = await db.prepare("DELETE FROM subscribers WHERE confirmed = 0 AND created_at < ? RETURNING id").bind(inDays(-days)).all();
  return results.length;
}

/** At most two reminders each, at least a day apart. */
export async function sendReminders(env: Env, days: number): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT id, email FROM subscribers WHERE confirmed = 0 AND active = 1 AND created_at < ? AND reminder_count < 2 AND (last_reminder_at IS NULL OR last_reminder_at < ?)",
  ).bind(inDays(-days), inDays(-1)).all<{ id: number; email: string }>();
  let sent = 0;
  for (const { id, email } of results) {
    // Counted first: if something fails halfway, nobody gets the same reminder twice.
    await env.DB.prepare("UPDATE subscribers SET reminder_count = reminder_count + 1, last_reminder_at = ? WHERE id = ?").bind(now(), id).run();
    if (await resendConfirmation(env, email, "reminder")) sent++;
  }
  return sent;
}
