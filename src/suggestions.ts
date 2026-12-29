import { now } from "./db";
import { allowHourAndDay, type Visitor } from "./limits";
import { getSettings } from "./settings";
import { cleanEmail } from "./subscribers";

export interface Suggestion {
  id: number; name: string; identifier: string; download_url: string; release_notes_url: string; description: string;
  status: string; created_at: string; votes: number; has_voted: boolean;
}
export type Result = { ok: true; id?: number; votes?: number } | { ok: false; status: 400 | 404 | 409 | 429; error: string };
const fail = (status: 400 | 404 | 409 | 429, error: string): Result => ({ ok: false, status, error });

/** What visitors see: never who sent a suggestion. */
export async function listSuggestions(db: D1Database, voter: string): Promise<{ approval_threshold: number; suggestions: Suggestion[] }> {
  const { results } = await db.prepare(
    `SELECT s.id, s.name, s.identifier, s.download_url, s.release_notes_url, s.description, s.status, s.created_at, COUNT(v.voter) AS votes, COALESCE(MAX(v.voter = ?), 0) AS voted
     FROM suggestions s LEFT JOIN suggestion_votes v ON v.suggestion_id = s.id WHERE s.status IN ('pending', 'approved') GROUP BY s.id ORDER BY votes DESC, s.created_at, s.id`,
  ).bind(voter).all<Omit<Suggestion, "has_voted"> & { voted: number }>();
  return { approval_threshold: (await getSettings(db)).approval_threshold, suggestions: results.map(({ voted, ...s }) => ({ ...s, has_voted: voted === 1 })) };
}

const LIMITS = { name: 200, identifier: 300, download_url: 1000, release_notes_url: 1000, description: 2000, submitter_email: 320 } as const;

export function isWebAddress(value: string): boolean {
  try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
}

export async function addSuggestion(db: D1Database, input: Record<string, unknown>, who: Visitor): Promise<Result> {
  if (input.website) return { ok: true }; // a hidden field: only bots fill it in, and they get no hint that it failed
  const f = Object.fromEntries(Object.keys(LIMITS).map((k) => [k, typeof input[k] === "string" ? (input[k] as string).trim() : ""])) as Record<keyof typeof LIMITS, string>;
  if (!f.name) return fail(400, "Please give the app a name.");
  for (const [key, max] of Object.entries(LIMITS)) if (f[key as keyof typeof LIMITS].length > max) return fail(400, `${key.replaceAll("_", " ")} is too long (${max} characters at most).`);
  for (const key of ["download_url", "release_notes_url"] as const) if (f[key] && !isWebAddress(f[key])) return fail(400, "Web addresses must start with http:// or https://.");
  if (f.submitter_email && !cleanEmail(f.submitter_email)) return fail(400, "That email address doesn't look right.");
  if (!(await allowHourAndDay(db, `suggest:${who.address}`, 5, 30))) return fail(429, "You've sent several suggestions recently. Please try again later.");
  if (await db.prepare("SELECT 1 FROM tracked_apps WHERE name = ?1 COLLATE NOCASE OR app_id = ?1 COLLATE NOCASE OR (?2 != '' AND identifier = ?2 COLLATE NOCASE)").bind(f.name, f.identifier).first()) return fail(409, "That app is already tracked.");
  if (await db.prepare("SELECT 1 FROM suggestions WHERE status IN ('pending', 'approved') AND (name = ?1 COLLATE NOCASE OR (?2 != '' AND identifier = ?2 COLLATE NOCASE))").bind(f.name, f.identifier).first()) return fail(409, "That app has already been suggested.");
  const id = await db.prepare("INSERT INTO suggestions (name, identifier, download_url, release_notes_url, description, submitter_email, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) RETURNING id")
    .bind(f.name, f.identifier, f.download_url, f.release_notes_url, f.description, f.submitter_email, now()).first<number>("id");
  return { ok: true, id: id! };
}

export async function vote(db: D1Database, id: number, who: Visitor): Promise<Result> {
  const status = await db.prepare("SELECT status FROM suggestions WHERE id = ?").bind(id).first<string>("status");
  if (status === null || status === "rejected") return fail(404, "That suggestion doesn't exist.");
  if (status !== "approved") return fail(409, status === "tracked" ? "That app is already tracked." : "Voting opens once the suggestion has been reviewed.");
  if (!(await allowHourAndDay(db, `vote:${who.address}`, 30, 120))) return fail(429, "You've voted a lot recently. Please try again later.");
  await db.prepare("INSERT OR IGNORE INTO suggestion_votes (suggestion_id, voter, created_at) VALUES (?, ?, ?)").bind(id, who.voter, now()).run();
  return { ok: true, votes: (await db.prepare("SELECT COUNT(*) AS n FROM suggestion_votes WHERE suggestion_id = ?").bind(id).first<number>("n"))! };
}
