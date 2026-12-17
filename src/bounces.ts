import { log, now } from "./db";
import { getSettings } from "./settings";

// What Cloudflare says happened to an email after it was sent, through an event subscription on the sending domain.

export interface MailEvent {
  type: string;
  payload: { recipient: string; delivery?: { smtpEnhancedStatusCode?: string } };
  metadata: { eventTimestamp: string };
}

/** Counts bounces, and stops emailing people whose address doesn't exist, keeps bouncing, or who reported an email as spam. */
export async function handleMailEvent(env: Env, { type, payload, metadata }: MailEvent): Promise<void> {
  const db = env.DB, email = payload.recipient.toLowerCase();
  const stop = async (id: number, why: string) => {
    await db.batch([
      db.prepare("UPDATE subscribers SET active = 0, unsubscribed_at = ? WHERE id = ? AND active = 1").bind(now(), id),
      db.prepare("UPDATE confirmations SET used_at = ? WHERE subscriber_id = ? AND used_at IS NULL").bind(now(), id),
    ]);
    await log(db, "INFO", "email", `Subscriber ${id} won't be emailed again: ${why}`);
  };
  if (type.endsWith(".message.complained")) {
    const id = await db.prepare("SELECT id FROM subscribers WHERE email = ? AND active = 1").bind(email).first<number>("id");
    if (id !== null) await stop(id, "they reported an email as spam");
  } else if (type.endsWith(".message.bounced")) {
    const status = payload.delivery?.smtpEnhancedStatusCode ?? null, at = metadata.eventTimestamp.replace(/Z$/, "");
    // A queue can deliver an event twice. The time of the last bounce keeps it from being counted twice.
    const known = await db.prepare("UPDATE subscribers SET bounce_count = bounce_count + 1, last_bounce_at = ?1, last_bounce_status = ?2 WHERE email = ?3 AND last_bounce_at IS NOT ?1 RETURNING id, bounce_count, active")
      .bind(at, status, email).first<{ id: number; bounce_count: number; active: number }>();
    if (!known?.active) return;
    // 5.1.1 is no such mailbox, 5.1.2 no such domain, 5.1.10 no such recipient at Microsoft 365.
    if (["5.1.1", "5.1.2", "5.1.10"].includes(status ?? "")) await stop(known.id, `the address doesn't exist (${status})`);
    else if (known.bounce_count >= (await getSettings(db)).bounce_threshold) await stop(known.id, `${known.bounce_count} emails bounced (${status ?? "no code"})`);
  }
}
