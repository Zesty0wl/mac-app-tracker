import { log, now } from "./db";
import { render, type Email, type MailData, type MailKind } from "./emails";
import { connect, GraphError } from "./graph";
import { site } from "./site";

// Emails are written to the outbox first and sent by a queue, so a mail problem never breaks a web page and nothing
// is lost or sent twice. With EMAIL_PROVIDER "none" they stop at the outbox, where the admin pages can show them.

export interface MailJob { id: number }
export interface NewMail<K extends MailKind = MailKind> { kind: K; recipient: string; subscriberId: number | null; data: MailData[K] }
interface OutboxRow { id: number; kind: MailKind; recipient: string; subscriber_id: number | null; data: string; attempts: number }

export function insertMail(db: D1Database, mails: NewMail[]): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO outbox (created_at, updated_at, kind, recipient, subscriber_id, data)
     SELECT ?1, ?1, value ->> 'kind', value ->> 'recipient', value ->> 'subscriberId', value -> 'data' FROM json_each(?2) RETURNING id`,
  ).bind(now(), JSON.stringify(mails));
}
export async function queueMail(env: Env, ids: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) await env.MAIL.sendBatch(ids.slice(i, i + 100).map((id) => ({ body: { id } satisfies MailJob })));
}
export async function enqueue(env: Env, mails: NewMail[]): Promise<void> {
  const { results } = await insertMail(env.DB, mails).all<{ id: number }>();
  await queueMail(env, results.map((r) => r.id));
}

// ---- Sending ----

const base64 = (text: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const header = (text: string): string => {
  const clean = text.replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  // An encoded word may be 75 characters long at most, and can't split a character.
  const words: string[] = [];
  let chunk = "";
  for (const c of clean) {
    if (new TextEncoder().encode(chunk + c).length > 42) { words.push(chunk); chunk = ""; }
    chunk += c;
  }
  return [...words, chunk].map((w) => `=?UTF-8?B?${base64(w)}?=`).join("\r\n ");
};
const unsubscribeHeaders = (e: Email): Record<string, string> =>
  e.unsubscribeUrl ? { "List-Unsubscribe": `<${e.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {};

/** Graph only accepts List-Unsubscribe headers on a complete MIME message. */
export function mime(from: string, fromName: string, to: string, e: Email): string {
  const boundary = `b-${crypto.randomUUID()}`;
  const part = (type: string, body: string) => `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(body).replace(/(.{76})/g, "$1\r\n")}\r\n`;
  const name = header(fromName);
  const headers = {
    From: `${name.startsWith("=?") ? name : `"${name.replace(/["\\]/g, "")}"`} <${from}>`, To: to, Subject: header(e.subject), "MIME-Version": "1.0", ...unsubscribeHeaders(e),
    "Content-Type": `multipart/alternative; boundary="${boundary}"`,
  };
  return `${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${part("text/plain", e.text)}${part("text/html", e.html)}--${boundary}--\r\n`;
}

type Send = (to: string, email: Email, id: number) => Promise<void>;
/** The mail service refuses this address, and asking again won't change that. */
class Refused extends Error {}
class RetryLater extends Error { constructor(readonly seconds: number) { super("The mail service asked us to slow down"); } }

async function sender(env: Env): Promise<{ send: Send; pause: number } | null> {
  const name = site(env).name, provider = env.EMAIL_PROVIDER;
  if (provider === "none") return null;
  if (!env.MAIL_FROM) throw new Error("MAIL_FROM isn't set");
  if (provider === "cloudflare") {
    const binding = env.EMAIL;
    if (!binding) throw new Error("Cloudflare email isn't set up: add the EMAIL binding in wrangler.jsonc");
    return {
      pause: 0,
      async send(to, email) {
        try {
          await binding.send({ from: { email: env.MAIL_FROM, name }, to, subject: email.subject, html: email.html, text: email.text, headers: unsubscribeHeaders(email) });
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === "E_RATE_LIMIT_EXCEEDED") throw new RetryLater(60);
          if (code === "E_DAILY_LIMIT_EXCEEDED" || code === "E_EMAIL_SENDING_NOT_READY") throw new RetryLater(3600);
          if (code === "E_RECIPIENT_SUPPRESSED") throw new Refused("Cloudflare isn't sending to this address, because of an earlier bounce or spam complaint");
          throw code ? new Error(`${code}: ${(e as Error).message}`) : e;
        }
      },
    };
  }
  if (provider === "m365") {
    const graph = await connect(env);
    return {
      pause: 2000, // Exchange allows 30 messages a minute
      async send(to, email) {
        try {
          await graph("/sendMail", { method: "POST", headers: { "Content-Type": "text/plain" }, body: base64(mime(env.MAIL_FROM, name, to, email)) });
        } catch (e) {
          if (e instanceof GraphError && e.status === 429) throw new RetryLater(e.retryAfter ?? 60);
          throw e;
        }
      },
    };
  }
  if (provider === "resend") {
    return {
      pause: 600,
      async send(to, email, id) {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `outbox-${id}` },
          body: JSON.stringify({ from: `${name} <${env.MAIL_FROM}>`, to: [to], subject: email.subject, html: email.html, text: email.text, headers: unsubscribeHeaders(email) }),
        });
        if (res.status === 429) { await res.body?.cancel(); throw new RetryLater(Number(res.headers.get("retry-after")) || 60); }
        if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
        await res.body?.cancel();
      },
    };
  }
  throw new Error(`Unknown EMAIL_PROVIDER "${provider}": use none, cloudflare, m365 or resend`);
}

const MAX_ATTEMPTS = 4;

export async function handleMail(env: Env, batch: readonly Message<MailJob>[]): Promise<void> {
  const setStatus = (id: number, status: string, error: string | null = null) =>
    env.DB.prepare("UPDATE outbox SET status = ?, error = ?, updated_at = ? WHERE id = ?").bind(status, error, now(), id).run();
  let service: Awaited<ReturnType<typeof sender>>;
  try {
    service = await sender(env);
  } catch (e) {
    // Nothing has been claimed, so every email stays queued and requeueStuck offers it again later.
    await log(env.DB, "ERROR", "email", e instanceof Error ? e.message : String(e));
    for (const m of batch) m.ack();
    return;
  }
  for (const [i, message] of batch.entries()) {
    // Claimed in one step, so a message the queue delivers twice is still only sent once.
    const row = await env.DB.prepare("UPDATE outbox SET status = 'sending', attempts = attempts + 1, updated_at = ?1 WHERE id = ?2 AND status = 'queued' RETURNING id, kind, recipient, subscriber_id, data, attempts")
      .bind(now(), message.body.id).first<OutboxRow>();
    if (!row) { message.ack(); continue; }
    try {
      const person = row.subscriber_id === null ? null
        : await env.DB.prepare("SELECT unsubscribe_token, confirmed AND active AS live FROM subscribers WHERE id = ?").bind(row.subscriber_id).first<{ unsubscribe_token: string; live: number }>();
      const email = row.kind === "digest" && !person?.live ? null : await render(env, row.kind, JSON.parse(row.data), person?.unsubscribe_token ?? null);
      if (!email) await setStatus(row.id, "skipped");
      else if (!service) await setStatus(row.id, "recorded");
      else {
        if (i > 0) await new Promise((done) => setTimeout(done, service.pause));
        await service.send(row.recipient, email, row.id);
        await setStatus(row.id, "sent");
        if (row.kind === "digest") await env.DB.prepare("UPDATE subscribers SET last_notification = ? WHERE id = ?").bind(now(), row.subscriber_id).run();
      }
      message.ack();
    } catch (e) {
      const detail = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      if (e instanceof RetryLater) {
        await env.DB.prepare("UPDATE outbox SET status = 'queued', attempts = attempts - 1, updated_at = ? WHERE id = ?").bind(now(), row.id).run();
        message.retry({ delaySeconds: Math.min(e.seconds, 3600) });
      } else if (e instanceof Refused) {
        await setStatus(row.id, "failed", detail);
        message.ack();
      } else if (row.attempts >= MAX_ATTEMPTS) {
        await setStatus(row.id, "failed", detail);
        await log(env.DB, "ERROR", "email", `Email ${row.id} (${row.kind}) failed: ${detail}`);
        message.ack();
      } else {
        await setStatus(row.id, "queued", detail);
        message.retry({ delaySeconds: 60 * row.attempts });
      }
    }
  }
}

/** Queues emails again if their job got lost. One that stopped halfway may have been sent, so it's only reported. */
export async function requeueStuck(env: Env): Promise<void> {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, -1);
  const { results: lost } = await env.DB.prepare("UPDATE outbox SET updated_at = ?1 WHERE status = 'queued' AND updated_at < ?2 RETURNING id").bind(now(), ago(90)).all<{ id: number }>();
  await queueMail(env, lost.map((r) => r.id));
  const { results: unsure } = await env.DB.prepare("UPDATE outbox SET status = 'failed', error = 'Stopped while sending, so it may have been sent' WHERE status = 'sending' AND updated_at < ? RETURNING id").bind(ago(60)).all();
  if (unsure.length) await log(env.DB, "ERROR", "email", `${unsure.length} email(s) stopped while sending, and may or may not have been sent`);
}
