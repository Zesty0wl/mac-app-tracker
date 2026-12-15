import { log, now } from "./db";
import { connect, type Graph } from "./graph";
import type { Settings } from "./settings";

// Looks after the mailbox that Microsoft 365 email is sent from: counts bounces against subscribers, and clears out
// bounce reports, DMARC reports, automatic replies and (optionally) sent items. Anything a person wrote is left alone.

export interface MailboxMessage {
  id: string;
  subject?: string | null;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  internetMessageHeaders?: Array<{ name: string; value: string }>;
}
export type MessageType = "bounce" | "dmarc" | "auto-reply" | "other";

export function classify(m: MailboxMessage): MessageType {
  const subject = (m.subject ?? "").trim().toLowerCase();
  if (subject.includes("report domain") && subject.includes("submitter")) return "dmarc";
  if (subject.startsWith("undeliverable")) return "bounce";
  const headers = new Map((m.internetMessageHeaders ?? []).map((h) => [h.name.trim().toLowerCase(), h.value.trim().toLowerCase()]));
  const auto = headers.get("auto-submitted"); // RFC 3834. A person's reply doesn't have it, or says "no".
  if ((auto && auto !== "no") || ["yes", "true"].includes(headers.get("x-autoreply") ?? "") || headers.has("x-autorespond")) return "auto-reply";
  return "other";
}

export function readBounce(m: MailboxMessage, mailbox: string): { addresses: string[]; status: string | null } {
  const raw = m.body?.content || m.bodyPreview || "";
  const text = m.body?.contentType?.toLowerCase() === "html" ? raw.replace(/<[^>]+>/g, " ") : raw;
  const system = ["postmaster", "microsoftexchange", "mailer-daemon"];
  const found = (text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []).map((a) => a.toLowerCase());
  return {
    addresses: [...new Set(found)].filter((a) => a !== mailbox.toLowerCase() && !system.some((s) => a.includes(s))),
    status: /\b[45]\.\d{1,3}\.\d{1,3}\b/.exec(text)?.[0] ?? null,
  };
}

async function* messages(graph: Graph, folder: string, fields: string): AsyncGenerator<MailboxMessage> {
  let next: string | undefined = `/mailFolders/${folder}/messages?$top=50&$select=${fields}`;
  while (next) {
    const page: { value: MailboxMessage[]; "@odata.nextLink"?: string } = await (await graph(next, { headers: { Prefer: 'outlook.body-content-type="text"' } })).json();
    yield* page.value;
    next = page["@odata.nextLink"];
  }
}

export interface MailboxSummary { scanned: number; bounces: number; matched: number; removed: number; dmarc: number; autoReplies: number; sentItems: number }

/** With preview, counts what would happen and changes nothing. */
export async function maintainMailbox(env: Env, settings: Settings, preview: boolean): Promise<MailboxSummary> {
  if (env.EMAIL_PROVIDER !== "m365") throw new Error("Mailbox maintenance only works with the Microsoft 365 provider");
  const graph = await connect(env), db = env.DB;
  const total: MailboxSummary = { scanned: 0, bounces: 0, matched: 0, removed: 0, dmarc: 0, autoReplies: 0, sentItems: 0 };
  const remove = async (id: string) => {
    if (preview) return;
    await (settings.permanent_delete ? graph(`/messages/${id}/permanentDelete`, { method: "POST" }) : graph(`/messages/${id}`, { method: "DELETE" }));
  };
  // Everything is listed before anything is deleted: deleting while paging would skip messages.
  const inbox: Array<{ m: MailboxMessage; type: MessageType }> = [];
  for await (const m of messages(graph, "inbox", "id,subject,bodyPreview,body,internetMessageHeaders")) {
    total.scanned++;
    const type = classify(m);
    if (type !== "other") inbox.push({ m: type === "bounce" ? m : { id: m.id }, type });
  }
  for (const { m, type } of inbox) {
    if (type === "dmarc") total.dmarc++;
    if (type === "auto-reply") total.autoReplies++;
    if (type === "bounce") {
      total.bounces++;
      const { addresses, status } = readBounce(m, env.MAIL_FROM);
      // Deleted before it's counted, so a failure partway can miss a bounce but never count one twice.
      await remove(m.id);
      for (const address of addresses) {
        const known = preview
          ? await db.prepare("SELECT id, bounce_count + 1 AS bounce_count FROM subscribers WHERE email = ?").bind(address).first<{ id: number; bounce_count: number }>()
          : await db.prepare("UPDATE subscribers SET bounce_count = bounce_count + 1, last_bounce_at = ?, last_bounce_status = ? WHERE email = ? RETURNING id, bounce_count").bind(now(), status, address).first<{ id: number; bounce_count: number }>();
        if (!known) continue;
        total.matched++;
        if (known.bounce_count < settings.bounce_threshold) continue;
        total.removed++;
        if (!preview) await db.prepare("DELETE FROM subscribers WHERE id = ?").bind(known.id).run();
      }
    } else await remove(m.id);
  }
  if (settings.clear_sent) {
    const sent: string[] = [];
    for await (const m of messages(graph, "sentitems", "id")) sent.push(m.id);
    for (const id of sent) await remove(id);
    total.sentItems = sent.length;
  }
  if (!preview) await log(db, "INFO", "mailbox", `Read ${total.scanned} message(s): ${total.bounces} bounce(s), ${total.removed} subscriber(s) removed, ${total.dmarc} DMARC report(s), ${total.autoReplies} automatic reply(ies), ${total.sentItems} sent item(s) cleared`);
  return total;
}
