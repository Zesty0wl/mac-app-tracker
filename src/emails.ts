import { isLower } from "./format";
import { appName, HIDDEN, lastPart } from "./api";
import type { ComponentRow, VersionRow } from "./db";
import { esc, site, type Site } from "./site";

// What each email says. Plain on purpose: a logo, short text, one button, and a layout Outlook can draw.

export interface Email { subject: string; html: string; text: string; unsubscribeUrl?: string }
export interface MailData {
  confirm: { token: string };
  reminder: { token: string };
  /** Version ids, and the version each one replaced. */
  digest: { releases: Array<{ id: number; from: string }> };
  suggestions: { ids: number[] };
  test: Record<string, never>;
}
export type MailKind = keyof MailData;

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const BLUE = "#1d4ed8", GREY = "#6b7280";
const p = (html: string, style = ""): string => `<p style="margin:0 0 16px;${style}">${html}</p>`;
const small = (html: string): string => p(html, `font-size:13px;color:${GREY};`);
const link = (url: string, label = url, color = BLUE): string => `<a href="${esc(url)}" style="color:${color};${label === url ? "word-break:break-all;" : ""}">${esc(label)}</a>`;
const button = (url: string, label: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;"><tr><td align="center" bgcolor="${BLUE}" style="border-radius:8px;"><a href="${esc(url)}" style="display:inline-block;padding:12px 28px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(label)}</a></td></tr></table>`;

function shell(s: Site, inner: string, footer = ""): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"></head>
<body style="margin:0;padding:0;background:#f4f5f7;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f5f7;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #e6e8eb;border-radius:12px;">
<tr><td style="padding:20px 32px;border-bottom:1px solid #eef0f2;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding-right:10px;line-height:0;"><img src="${esc(s.url)}/static/img/logo.png" width="28" height="28" alt=""></td><td style="font-family:${FONT};font-size:16px;font-weight:600;color:#111827;">${esc(s.name)}</td></tr></table></td></tr>
<tr><td style="padding:28px 32px 12px;font-family:${FONT};font-size:15px;line-height:1.6;color:#374151;">${inner}</td></tr>
<tr><td style="padding:16px 32px;border-top:1px solid #eef0f2;font-family:${FONT};font-size:12px;line-height:1.6;color:${GREY};">${footer}Sent by ${link(`${s.url}/`, s.name, GREY)}.</td></tr>
</table></td></tr></table></body></html>`;
}

function confirmation(s: Site, token: string, unsubscribeUrl: string | undefined, reminder: boolean): Email {
  const url = `${s.url}/confirm-subscription?token=${token}`;
  const intro = reminder
    ? `You signed up for release emails from ${s.name}, but haven't confirmed your address yet, so nothing is being sent to you.`
    : `You asked for an email when new macOS app releases appear on ${s.name}. Confirm your address to start getting them.`;
  const remove = unsubscribeUrl ? ` You can also ${link(unsubscribeUrl, "remove your address", GREY)}.` : "";
  return {
    subject: reminder ? `Reminder: confirm your ${s.name} emails` : `Confirm your ${s.name} emails`,
    html: shell(s, p(esc(intro)) + button(url, "Confirm my address") + small(`The link works for 8 weeks. If the button doesn't, open this address:<br>${link(url)}`) + small(`Didn't sign up? Ignore this email and nothing will be sent.${remove}`)),
    text: `${intro}\n\nConfirm your address:\n${url}\n\nThe link works for 8 weeks. Didn't sign up? Ignore this email and nothing will be sent.${unsubscribeUrl ? `\nRemove your address: ${unsubscribeUrl}` : ""}\n`,
    unsubscribeUrl,
  };
}

const size = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
const list = (names: string[]): string => (names.length < 4 ? new Intl.ListFormat("en-GB").format(names) : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`);

async function digest(db: D1Database, s: Site, releases: MailData["digest"]["releases"], unsubscribeUrl: string | undefined): Promise<Email | null> {
  const ids = JSON.stringify(releases.map((r) => r.id));
  const [v, c] = await db.batch([
    db.prepare("SELECT v.*, t.app_id, t.name, t.release_notes_url FROM versions v JOIN tracked_apps t ON t.identifier = v.package_identifier WHERE v.id IN (SELECT value FROM json_each(?)) ORDER BY t.name COLLATE NOCASE").bind(ids),
    db.prepare("SELECT * FROM components WHERE version != '0' AND version_id IN (SELECT value FROM json_each(?)) ORDER BY package_identifier").bind(ids),
  ]);
  const rows = v!.results as Array<VersionRow & { app_id: string; name: string; release_notes_url: string }>;
  if (!rows.length) return null;
  const parts = c!.results as ComponentRow[];
  const from = new Map(releases.map((r) => [r.id, r.from]));
  const lower = (r: { id: number; version: string }) => isLower(r.version, from.get(r.id) ?? "");
  const html: string[] = [], text: string[] = [];
  for (const r of rows) {
    const hidden = r.package_identifier === HIDDEN, details = `${s.url}/app/${encodeURIComponent(r.app_id.toLowerCase())}`;
    const components = parts.filter((x) => x.version_id === r.id).map((x) => `${appName(x.app_path) ?? lastPart(x.package_identifier)} ${x.version}`);
    const change = `${from.get(r.id)} to ${r.version}`;
    const facts: Array<[string, string]> = [["Found", `${r.first_detected.slice(0, 16).replace("T", " ")} UTC`], ["Size", size(r.size_bytes)]];
    if (!hidden) facts.push(["SHA-256", r.checksum_sha256 ?? "Not ready yet: see the details page"]);
    if (lower(r)) facts.push(["Note", "This number is lower than the last one. The vendor may have withdrawn that release, or changed how it numbers them."]);
    if (components.length) facts.push(["Contains", components.join(", ")]);
    const links: Array<[string, string]> = [["Details", details]];
    if (r.release_notes_url) links.push(["Release notes", r.release_notes_url]);
    if (!hidden) links.push(["Download", r.download_url]);
    html.push(`<div style="margin:0 0 20px;padding:0 0 18px;border-bottom:1px solid #eef0f2;"><div style="font-size:17px;font-weight:600;color:#111827;">${esc(r.name)}</div><div style="margin:0 0 8px;">${esc(change)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="font-size:13px;line-height:1.5;color:${GREY};">${facts.map(([k, x]) => `<tr><td valign="top" style="padding:2px 14px 2px 0;white-space:nowrap;">${k}</td><td style="padding:2px 0;color:#374151;word-break:break-all;">${esc(x)}</td></tr>`).join("")}</table>
<div style="margin-top:8px;font-size:14px;">${links.map(([k, url]) => link(url, k)).join(" &nbsp; ")}</div></div>`);
    text.push(`${r.name}: ${change}\n${facts.map(([k, x]) => `${k}: ${x}`).join("\n")}\n${links.map(([k, url]) => `${k}: ${url}`).join("\n")}`);
  }
  const names = rows.map((r) => r.name);
  const manage = unsubscribeUrl?.replace("/unsubscribe?", "/manage-subscriptions?");
  const change = unsubscribeUrl ? `You get these emails because you subscribed. ${link(manage!, "Change your apps", GREY)} or ${link(unsubscribeUrl, "unsubscribe", GREY)}.<br>` : "";
  return {
    subject: rows.length === 1 ? `${rows[0]!.name} ${rows[0]!.version} ${lower(rows[0]!) ? "is now the current version" : "has been released"}` : `${rows.length} new releases: ${list(names)}`,
    html: shell(s, html.join("\n"), change),
    text: `${text.join("\n\n")}\n\n--\nChange your apps: ${manage ?? `${s.url}/subscribe`}${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ""}\n`,
    unsubscribeUrl,
  };
}

async function suggestions(db: D1Database, s: Site, ids: number[]): Promise<Email | null> {
  const { results } = await db.prepare("SELECT name, identifier, download_url, description, submitter_email FROM suggestions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id").bind(JSON.stringify(ids)).all<Record<string, string>>();
  if (!results.length) return null;
  const url = `${s.url}/admin/suggestions`;
  const lines = results.map((r) => [r.name, r.identifier, r.download_url, r.description, r.submitter_email && `From ${r.submitter_email}`].filter(Boolean) as string[]);
  return {
    subject: results.length === 1 ? `New app suggestion: ${results[0]!.name}` : `${results.length} new app suggestions`,
    html: shell(s, lines.map(([name, ...rest]) => p(`<strong>${esc(name)}</strong><br>${rest.map(esc).join("<br>")}`)).join("") + button(url, "Review suggestions")),
    text: `${lines.map((l) => l.join("\n")).join("\n\n")}\n\nReview suggestions: ${url}\n`,
  };
}

/** Returns null when there's nothing left to say, because an app or suggestion has been deleted since. */
export async function render(env: Env, kind: MailKind, data: unknown, unsubscribeToken: string | null): Promise<Email | null> {
  const s = site(env), unsubscribeUrl = unsubscribeToken ? `${s.url}/unsubscribe?token=${unsubscribeToken}` : undefined;
  switch (kind) {
    case "confirm": case "reminder": return confirmation(s, (data as MailData["confirm"]).token, unsubscribeUrl, kind === "reminder");
    case "digest": return digest(env.DB, s, (data as MailData["digest"]).releases, unsubscribeUrl);
    case "suggestions": return suggestions(env.DB, s, (data as MailData["suggestions"]).ids);
    case "test": return { subject: `Test email from ${s.name}`, html: shell(s, p("Email is working.")), text: "Email is working.\n" };
  }
}
