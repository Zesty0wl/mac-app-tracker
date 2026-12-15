import { getMeta } from "./db";

const HOUR = 3600, DAY = 86400;

/** Counts one use of key, and says whether it's still within the limit for the current window. */
export async function allow(db: D1Database, key: string, limit: number, seconds: number): Promise<boolean> {
  const window = Math.floor(Date.now() / 1000 / seconds);
  const count = await db.prepare("INSERT INTO rate_limits (key, count, expires_at) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count")
    .bind(`${key}:${seconds}:${window}`, (window + 1) * seconds).first<number>("count");
  return (count ?? 1) <= limit;
}
export const allowHourAndDay = async (db: D1Database, key: string, hour: number, day: number): Promise<boolean> =>
  (await allow(db, key, hour, HOUR)) && (await allow(db, key, day, DAY));

export async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const randomToken = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

export interface Visitor { voter: string; address: string }

/** Visitors are only ever stored as salted hashes. voter tells browsers on one network apart; address doesn't, so limits can't be dodged by changing browser. */
export async function visitor(db: D1Database, request: Request): Promise<Visitor> {
  await db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('voter_salt', ?)").bind(randomToken()).run();
  const salt = await getMeta(db, "voter_salt");
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  return { voter: await sha256(`${salt}|${ip}|${request.headers.get("user-agent") ?? ""}`), address: await sha256(`${salt}|${ip}`) };
}
