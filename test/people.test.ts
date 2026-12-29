import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as testEnv, exports } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, type MailKind } from "../src/emails";
import { insertVersion, type Candidate } from "../src/jobs";
import { handleMail, mime, requeueStuck, type MailJob } from "../src/mail";
import { handleMailEvent } from "../src/bounces";
import { classify, maintainMailbox, readBounce } from "../src/mailbox";
import { alertSuggestions, announceReleases } from "../src/notify";
import { getSettings, saveSettings } from "../src/settings";
import { confirm, deleteUnconfirmed, resendConfirmation, sendReminders, subscribe } from "../src/subscribers";

// The real queue would send these at a moment the tests don't control, so each test sends its own.
const env = { ...testEnv, MAIL: { sendBatch: async () => {} } } as unknown as Env;
const db = env.DB, ORIGIN = "https://t.example";
const get = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`${ORIGIN}/app-tracker${path}`, { redirect: "manual", ...init }));
const post = (path: string, fields: Record<string, string> | string[][], headers: Record<string, string> = {}) =>
  get(path, { method: "POST", body: new URLSearchParams(fields), headers: { Origin: ORIGIN, ...headers } });

interface Row { id: number; kind: MailKind; recipient: string; data: string; status: string; subscriber_id: number; attempts: number; error: string | null }
const outbox = async () => (await db.prepare("SELECT * FROM outbox ORDER BY id").all<Row>()).results;
const emailFor = async (r: Row) => (await render(env, r.kind, JSON.parse(r.data), await db.prepare("SELECT unsubscribe_token FROM subscribers WHERE id = ?").bind(r.subscriber_id).first<string>("unsubscribe_token")))!;
async function send(e: Env = env) {
  const calls: string[] = [];
  const messages = (await outbox()).filter((r) => r.status === "queued").map((r) => ({ body: { id: r.id }, ack: () => calls.push("ack"), retry: (o?: { delaySeconds: number }) => calls.push(`retry ${o?.delaySeconds}`) }));
  await handleMail(e, messages as unknown as Message<MailJob>[]);
  return calls;
}
const newestToken = () => db.prepare("SELECT token FROM confirmations ORDER BY id DESC LIMIT 1").first<string>("token") as Promise<string>;
async function join(email: string, apps: string[]) { await subscribe(env, email, apps); expect(await confirm(db, await newestToken())).toBe("confirmed"); }
const person = (email: string) => db.prepare("SELECT s.*, (SELECT group_concat(app_id) FROM subscriptions WHERE subscriber_id = s.id) AS apps FROM subscribers s WHERE email = ?").bind(email).first<{ id: number; confirmed: number; active: number; apps: string | null; unsubscribe_token: string; bounce_count: number }>();
let releases = 10;
const release = (app: string, from: string | null, to: string, sha: string | null = "abc", at = "2026-03-01T10:00:00.000") =>
  db.prepare("INSERT INTO versions (id, first_detected, download_url, actual_url, version, size_bytes, checksum_sha256, package_identifier, announce_from) VALUES (?, ?, 'https://x/get', 'https://x/f.pkg', ?, 5000000, ?, ?, ?)").bind(++releases, at, to, sha, `com.example.${app}`, from).run();

beforeAll(() => applyD1Migrations(db, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS));
beforeEach(async () => {
  await db.batch(["subscribers", "outbox", "suggestions", "versions", "tracked_apps", "rate_limits", "meta", "log"].map((t) => db.prepare(`DELETE FROM ${t}`)));
  for (const [id, name] of [["word", "Word"], ["edge", "Edge <Beta>"], ["teams", "Teams"]])
    await db.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, created_at, updated_at) VALUES (?1, ?2, 'https://x/get', 'com.example.' || ?1, '', '')").bind(id, name).run();
});
afterEach(() => vi.unstubAllGlobals());

describe("subscribing", () => {
  it("goes from the form to a confirmed subscription", async () => {
    const res = await post("/subscribe", [["email", " Ann@Example.com "], ["apps", "word"], ["apps", "nonsense"]]);
    expect(res.status).toBe(200);
    expect(await person("ann@example.com")).toMatchObject({ confirmed: 0, apps: null });
    const [mail] = await outbox(), email = await emailFor(mail!);
    expect(email.text).toContain(`https://t.example/app-tracker/confirm-subscription?token=${await newestToken()}`);
    const token = await newestToken();
    for (let i = 0; i < 2; i++) expect((await get(`/confirm-subscription?token=${token}`)).status).toBe(200);
    expect(await person("ann@example.com")).toMatchObject({ confirmed: 1, active: 1, apps: "word" });
  });
  it("turns down bad addresses, and no or only unknown apps", async () => {
    for (const body of [[["email", "nope"], ["apps", "all"]], [["email", "a@b.com\r\nBcc: x@y.com"], ["apps", "all"]], [["email", "a@b.com"]], [["email", "a@b.com"], ["apps", "nonsense"]]])
      expect((await post("/subscribe", body)).status).toBe(400);
    expect(await outbox()).toHaveLength(0);
  });
  it("takes ticked apps over the default of every app, and allows an apostrophe in an address", async () => {
    await post("/subscribe", [["email", "o'neill@example.com"], ["scope", "all"], ["apps", "word"]]);
    expect(await env.DB.prepare("SELECT c.apps FROM confirmations c JOIN subscribers s ON s.id = c.subscriber_id WHERE s.email = 'o''neill@example.com'").first("apps")).toBe('["word"]');
    expect((await post("/subscribe", { email: "none@example.com", scope: "some" })).status).toBe(400);
    expect((await get("/subscribe?app=word")).status).toBe(200);
  });
  it("lets someone go back to every app without JavaScript, and tells people who aren't subscribed", async () => {
    await join("kim@example.com", ["word"]);
    const kim = (await person("kim@example.com"))!, token = kim.unsubscribe_token;
    expect(await (await post("/manage-subscriptions", [["token", token], ["was", "some"], ["scope", "all"], ["apps", "word"]])).text()).toContain("alerts for every app");
    expect(await (await post("/manage-subscriptions", [["token", token], ["was", "all"], ["scope", "all"], ["apps", "word"]])).text()).toContain("alerts for 1 app.");
    await db.prepare("UPDATE subscribers SET active = 0 WHERE id = ?").bind(kim.id).run();
    expect(await (await get(`/manage-subscriptions?token=${token}`)).text()).toMatch(/You aren('|&#39;)t subscribed/);
    expect(await (await get(`/unsubscribe?token=${token}`)).text()).not.toContain("change your apps");
  });
  it("says so when a release has a lower number than the one before", async () => {
    await join("lee@example.com", ["word"]);
    await db.prepare("DELETE FROM outbox").run();
    await release("word", "20.1", "19.9");
    await announceReleases(env);
    const mail = await emailFor((await outbox())[0]!);
    expect(mail.subject).toBe("Word 19.9 is now the current version");
    expect(mail.text).toContain("lower than the last one");
  });
  it("lets a subscriber change their apps from an email, at once and only with their own link", async () => {
    await post("/subscribe", { email: "mia@example.com", scope: "all" });
    const mia = (await person("mia@example.com"))!, token = mia.unsubscribe_token as string, page = `/manage-subscriptions?token=${token}`;
    expect(await (await get(page)).text(), "not confirmed yet").toMatch(/You aren('|&#39;)t subscribed/);
    await env.DB.prepare("UPDATE subscribers SET confirmed = 1 WHERE email = 'mia@example.com'").run();
    expect(await (await get(page)).text()).toContain("mia@example.com");
    expect((await post("/manage-subscriptions", { token, scope: "some" })).status).toBe(400);
    expect((await post("/manage-subscriptions", { token, scope: "some", apps: "word" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT group_concat(app_id) AS a FROM subscriptions WHERE subscriber_id = ?").bind(mia.id).first("a")).toBe("word");
    await post("/manage-subscriptions", { token, scope: "all" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE subscriber_id = ?").bind(mia.id).first("n")).toBe(0);
    expect((await post("/manage-subscriptions", { token: "guess", scope: "all" })).status).toBe(400);
    expect((await get("/manage-subscriptions")).headers.get("location")).toBe("/app-tracker/subscribe");
    await env.DB.prepare("DELETE FROM subscribers WHERE email IN ('mia@example.com', 'o''neill@example.com')").run();
  });
  it("changes nothing for an existing subscriber until the new link is used", async () => {
    await join("ann@example.com", ["word"]);
    await subscribe(env, "ann@example.com", []);
    expect((await person("ann@example.com"))!.apps).toBe("word");
    await confirm(db, await newestToken());
    expect((await person("ann@example.com"))!.apps).toBeNull();
  });
  it("lets someone who unsubscribed come back, but not through an old link", async () => {
    await subscribe(env, "ann@example.com", []);
    const first = await newestToken();
    await confirm(db, first);
    await post("/unsubscribe", { token: (await person("ann@example.com"))!.unsubscribe_token });
    expect(await confirm(db, first)).toBe("used");
    expect((await person("ann@example.com"))!.active).toBe(0);
    await join("ann@example.com", ["edge"]);
    expect(await person("ann@example.com")).toMatchObject({ active: 1, apps: "edge" });
  });
  it("sends the same answer for known and unknown addresses, and limits emails to one address", async () => {
    await subscribe(env, "ann@example.com", []);
    const strip = async (r: Response, who: string) => (await r.text()).replaceAll(who, "X");
    const known = await post("/resend-confirmation", { email: "ann@example.com" }), unknown = await post("/resend-confirmation", { email: "bob@example.com" });
    expect(await strip(known, "ann@example.com")).toBe(await strip(unknown, "bob@example.com"));
    for (let i = 0; i < 5; i++) await resendConfirmation(env, "ann@example.com");
    expect(await outbox()).toHaveLength(3);
  });
  it("limits requests from one network", async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await post("/subscribe", { email: `p${i}@example.com`, apps: "all" })).status);
    expect(codes).toEqual([...Array(10).fill(200), 429]);
  });
  it("refuses expired links", async () => {
    await subscribe(env, "ann@example.com", []);
    await db.prepare("UPDATE confirmations SET expires_at = '2020-01-01'").run();
    expect(await confirm(db, await newestToken())).toBe("expired");
    expect(await confirm(db, "made-up")).toBe("invalid");
  });
});

describe("unsubscribing", () => {
  it("asks first when the link is opened, then does it", async () => {
    await join("ann@example.com", []);
    const { unsubscribe_token: token } = (await person("ann@example.com"))!;
    const page = await (await get(`/unsubscribe?token=${token}`)).text();
    expect(page).toContain("<button>Unsubscribe</button>");
    expect((await person("ann@example.com"))!.active).toBe(1);
    expect((await post("/unsubscribe", { token })).status).toBe(200);
    expect((await person("ann@example.com"))!.active).toBe(0);
    expect((await get("/unsubscribe?token=made-up")).status).toBe(400);
  });
  it("accepts one-click requests, including for links from an earlier installation", async () => {
    await join("ann@example.com", []);
    await db.prepare("INSERT INTO old_unsubscribe_tokens VALUES ('old-link', ?)").bind((await person("ann@example.com"))!.id).run();
    for (let i = 0; i < 2; i++) {
      const res = await post("/unsubscribe?token=old-link", { "List-Unsubscribe": "One-Click" }, { Origin: "null" });
      expect([res.status, await res.text()]).toEqual([200, "Unsubscribed"]);
    }
    expect((await person("ann@example.com"))!.active).toBe(0);
  });
});

describe("announcing releases", () => {
  const candidate = (version: string, size: number): Candidate => ({ appId: "word", appName: "Word", downloadUrl: "https://x", sourceUrl: "https://x", actualUrl: "https://x", sizeBytes: size, etag: null, lastModified: null, analysis: { version, packageIdentifier: "com.example.word", appPath: null, bundleId: null, numFiles: 0, installKb: 0, components: [] } as unknown as Candidate["analysis"] });
  it("announces new versions only: not an app's first one, and not a rebuild", async () => {
    const from = async () => (await db.prepare("SELECT announce_from FROM versions ORDER BY id").all<{ announce_from: string | null }>()).results.map((r) => r.announce_from);
    await insertVersion(db, candidate("1.0", 1), null);
    await insertVersion(db, candidate("1.0", 2), null);
    await insertVersion(db, candidate("1.1", 3), null);
    expect(await from()).toEqual([null, null, "1.0"]);
  });
  it("sends each person one email, with only the apps they follow", async () => {
    await join("all@example.com", []); await join("word@example.com", ["word"]); await join("teams@example.com", ["teams"]);
    await subscribe(env, "unconfirmed@example.com", []);
    await release("word", "1.0", "1.1"); await release("edge", "8", "9");
    await db.prepare("DELETE FROM outbox").run();
    expect(await announceReleases(env)).toBe(2);
    expect(await announceReleases(env)).toBe(0);
    const mails = await outbox();
    expect(mails.map((m) => m.recipient)).toEqual(["all@example.com", "word@example.com"]);
    const both = await emailFor(mails[0]!), one = await emailFor(mails[1]!);
    expect(both.subject).toBe("2 new releases: Edge <Beta> and Word");
    expect(both.html).toContain("Edge &#60;Beta&#62;");
    expect(both.html).not.toContain("<Beta>");
    expect(one.subject).toBe("Word 1.1 has been released");
    expect(one.text).toContain("1.0 to 1.1");
    expect(one.unsubscribeUrl).toBe(`https://t.example/app-tracker/unsubscribe?token=${(await person("word@example.com"))!.unsubscribe_token}`);
  });
  it("waits up to two hours for a checksum, and covers two quick releases in one go", async () => {
    await join("ann@example.com", []);
    await db.prepare("DELETE FROM outbox").run();
    await release("word", "1.0", "1.1", null, new Date().toISOString().slice(0, -1));
    expect(await announceReleases(env)).toBe(0);
    await db.prepare("UPDATE versions SET checksum_sha256 = 'x'").run();
    await release("word", "1.1", "1.2", "y", "2099-01-01T00:00:00.000");
    expect(await announceReleases(env)).toBe(1);
    expect((await emailFor((await outbox())[0]!)).text).toContain("1.0 to 1.2");
    await release("edge", "8", "9", null);
    expect(await announceReleases(env)).toBe(1);
  });
  it("keeps emails in the outbox when email is off, and skips people who have since left", async () => {
    await join("ann@example.com", []); await join("bob@example.com", []);
    await db.prepare("DELETE FROM outbox").run();
    await release("word", "1.0", "1.1");
    await announceReleases(env);
    await db.prepare("UPDATE subscribers SET active = 0 WHERE email = 'bob@example.com'").run();
    await send();
    expect((await outbox()).map((m) => m.status)).toEqual(["recorded", "skipped"]);
  });
});

describe("sending through Microsoft 365", () => {
  const m365 = { ...env, EMAIL_PROVIDER: "m365", M365_TENANT_ID: "t", M365_CLIENT_ID: "c", M365_CLIENT_SECRET: "s" } as unknown as Env;
  const serve = (answer: (url: string, init?: RequestInit) => Response) => {
    const seen: Array<{ url: string; method: string; body: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("login.microsoftonline.com")) return Response.json({ access_token: "token" });
      seen.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
      return answer(url, init);
    });
    return seen;
  };
  it("sends a complete message with one-click unsubscribe headers", async () => {
    await subscribe(env, "ann@example.com", []);
    const seen = serve(() => new Response(null, { status: 202 }));
    expect(await send(m365)).toEqual(["ack"]);
    expect(seen[0]!.url).toBe("https://graph.microsoft.com/v1.0/users/tracker%40t.example/sendMail");
    const message = Buffer.from(seen[0]!.body, "base64").toString();
    expect(message).toContain("To: ann@example.com\r\n");
    expect(message).toMatch(/List-Unsubscribe: <https:\/\/t\.example\/app-tracker\/unsubscribe\?token=[\w-]+>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/);
    expect((await outbox())[0]!.status).toBe("sent");
  });
  it("waits when told to slow down, retries other failures, then gives up", async () => {
    await subscribe(env, "ann@example.com", []);
    serve(() => new Response("{}", { status: 429, headers: { "retry-after": "30" } }));
    expect(await send(m365)).toEqual(["retry 30"]);
    expect((await outbox())[0]).toMatchObject({ status: "queued", attempts: 0 });
    serve(() => Response.json({ error: { code: "Broken", message: "No" } }, { status: 500 }));
    expect([...(await send(m365)), ...(await send(m365)), ...(await send(m365)), ...(await send(m365))]).toEqual(["retry 60", "retry 120", "retry 180", "ack"]);
    expect((await outbox())[0]).toMatchObject({ status: "failed", error: "Microsoft Graph 500: Broken No" });
  });
  it("leaves emails queued when it isn't set up, and never resends one that may have gone", async () => {
    await subscribe(env, "ann@example.com", []);
    await send({ ...m365, M365_CLIENT_SECRET: undefined } as unknown as Env);
    expect((await outbox())[0]!.status).toBe("queued");
    await db.prepare("UPDATE outbox SET status = 'sending', updated_at = '2026-01-01'").run();
    await requeueStuck(env);
    expect((await outbox())[0]!.status).toBe("failed");
  });
  it("encodes names and subjects safely", () => {
    const text = mime("a@x.com", 'Café "Tracker"', "b@x.com", { subject: "Très long\r\nBcc: c@x.com ".repeat(5), html: "", text: "" });
    expect(text.split("\r\n\r\n")[0]).not.toMatch(/^Bcc:/m);
    for (const line of text.split("\r\n")) expect(line.length).toBeLessThanOrEqual(200);
  });
  it("counts bounces once, removes repeat offenders, and leaves people's mail alone", async () => {
    await join("gone@example.com", []); await join("ok@example.com", []);
    const inbox = [
      { id: "1", subject: "Undeliverable: hello", body: { contentType: "text", content: "gone@example.com gone@example.com 5.1.1 from tracker@t.example via postmaster@example.com" } },
      { id: "2", subject: "Report Domain: t.example Submitter: big.example" },
      { id: "3", subject: "Away", internetMessageHeaders: [{ name: "Auto-Submitted", value: "auto-generated" }] },
      { id: "4", subject: "Question", internetMessageHeaders: [{ name: "Auto-Submitted", value: "no" }] },
    ];
    expect(inbox.map(classify)).toEqual(["bounce", "dmarc", "auto-reply", "other"]);
    expect(readBounce(inbox[0]!, "tracker@t.example")).toEqual({ addresses: ["gone@example.com"], status: "5.1.1" });
    const seen = serve((url, init) => (init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ value: inbox })));
    const settings = await getSettings(db);
    expect(await maintainMailbox(m365, settings, true)).toMatchObject({ scanned: 4, bounces: 1, matched: 1, removed: 0, dmarc: 1, autoReplies: 1 });
    expect(seen.every((s) => s.method === "GET")).toBe(true);
    await maintainMailbox(m365, settings, false);
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url.split("/").pop())).toEqual(["1", "2", "3"]);
    expect((await person("gone@example.com"))!.bounce_count).toBe(1);
    await maintainMailbox(m365, settings, false);
    expect(await person("gone@example.com")).toBeNull();
    expect(await person("ok@example.com")).not.toBeNull();
  });
});

describe("sending through Cloudflare", () => {
  const using = (send: (m: EmailMessageBuilder) => Promise<EmailSendResult>) => ({ ...env, EMAIL_PROVIDER: "cloudflare", EMAIL: { send } }) as unknown as Env;
  const failing = (code: string) => using(async () => { throw Object.assign(new Error("No"), { code }); });
  const event = (what: string, recipient: string, status?: string, at = "2026-06-01T02:48:57.132Z") =>
    handleMailEvent(env, { type: `cf.email.sending.message.${what}`, payload: { recipient, delivery: { smtpEnhancedStatusCode: status } }, metadata: { eventTimestamp: at } });

  it("sends with one-click unsubscribe headers", async () => {
    await subscribe(env, "ann@example.com", []);
    const sent: EmailMessageBuilder[] = [];
    expect(await send(using(async (m) => { sent.push(m); return { messageId: "1" }; }))).toEqual(["ack"]);
    expect(sent[0]).toMatchObject({ to: "ann@example.com", from: { email: "tracker@t.example", name: "Mac Apps Version Tracker" }, headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
    expect(sent[0]!.headers!["List-Unsubscribe"]).toMatch(/^<https:\/\/t\.example\/app-tracker\/unsubscribe\?token=[\w-]+>$/);
    expect(sent[0]!.text && sent[0]!.html).toBeTruthy();
    expect((await outbox())[0]!.status).toBe("sent");
  });
  it("waits at a limit without losing the email, and doesn't retry an address Cloudflare refuses", async () => {
    await subscribe(env, "ann@example.com", []);
    expect(await send(failing("E_RATE_LIMIT_EXCEEDED"))).toEqual(["retry 60"]);
    expect(await send(failing("E_DAILY_LIMIT_EXCEEDED"))).toEqual(["retry 3600"]);
    expect((await outbox())[0]).toMatchObject({ status: "queued", attempts: 0 });
    expect(await send(failing("E_INTERNAL_SERVER_ERROR"))).toEqual(["retry 60"]);
    expect((await outbox())[0]!.error).toBe("E_INTERNAL_SERVER_ERROR: No");
    expect(await send(failing("E_RECIPIENT_SUPPRESSED"))).toEqual(["ack"]);
    expect((await outbox())[0]!.status).toBe("failed");
  });
  it("leaves emails queued without the binding", async () => {
    await subscribe(env, "ann@example.com", []);
    await send({ ...env, EMAIL_PROVIDER: "cloudflare" } as unknown as Env);
    expect((await outbox())[0]!.status).toBe("queued");
  });
  it("stops emailing addresses that don't exist, keep bouncing or complain", async () => {
    for (const p of ["gone", "full", "cross", "fine"]) await join(`${p}@example.com`, []);
    await event("bounced", "Gone@example.com", "5.1.1");
    await event("bounced", "full@example.com", "4.2.2"); await event("bounced", "full@example.com", "4.2.2");
    expect(await person("full@example.com")).toMatchObject({ active: 1, bounce_count: 1 }); // the same event twice
    await event("bounced", "full@example.com", "4.2.2", "2026-06-02T02:48:57.132Z");
    await event("complained", "cross@example.com"); await event("delivered", "fine@example.com"); await event("bounced", "stranger@example.com", "5.1.1");
    const active = [];
    for (const p of ["gone", "full", "cross", "fine"]) active.push((await person(`${p}@example.com`))!.active);
    expect(active).toEqual([0, 0, 0, 1]);
    await join("gone@example.com", []);
    expect(await person("gone@example.com")).toMatchObject({ active: 1, bounce_count: 0 });
  });
});

describe("unconfirmed addresses", () => {
  it("get two reminders at most, and can be cleared out", async () => {
    await subscribe(env, "ann@example.com", []); await join("bob@example.com", []);
    await db.prepare("UPDATE subscribers SET created_at = '2026-01-01'").run();
    const sent = [];
    for (let i = 0; i < 4; i++) {
      await db.prepare("UPDATE subscribers SET last_reminder_at = '2026-01-01' WHERE last_reminder_at IS NOT NULL AND ? != 1").bind(i).run();
      sent.push(await sendReminders(env, 3));
    }
    expect(sent).toEqual([1, 0, 1, 0]);
    expect(await deleteUnconfirmed(db, 30)).toBe(1);
    expect(await person("bob@example.com")).not.toBeNull();
  });
});

describe("suggestions", () => {
  const suggest = (body: object, headers: Record<string, string> = {}) => get("/api/suggestions", { method: "POST", body: JSON.stringify(body), headers });
  it("takes one, shows it without its sender, and opens voting after approval", async () => {
    const res = await suggest({ name: "<b>Pages</b>", download_url: "https://x/y", submitter_email: "ann@example.com" });
    expect(res.status).toBe(201);
    const { id } = await res.json<{ id: number }>();
    const list = await (await get("/api/suggestions")).text();
    expect(list).not.toContain("ann@example.com");
    const page = await (await get("/suggest")).text();
    expect(page).not.toContain("<b>Pages");
    expect(page).not.toContain('href="https://x/y"');
    expect((await get(`/api/suggestions/${id}/vote`, { method: "POST" })).status).toBe(409);
    await db.prepare("UPDATE suggestions SET status = 'approved'").run();
    for (let i = 0; i < 2; i++) expect(await (await get(`/api/suggestions/${id}/vote`, { method: "POST" })).json()).toEqual({ votes: 1 });
    expect(await (await get(`/api/suggestions/${id}/vote`, { method: "POST", headers: { "user-agent": "other" } })).json()).toEqual({ votes: 2 });
    expect((await get("/api/suggestions/999/vote", { method: "POST" })).status).toBe(404);
  });
  it("turns down duplicates, tracked apps, bad addresses, bots and floods", async () => {
    expect((await suggest({ name: "word" })).status).toBe(409);
    expect((await suggest({ name: "A", download_url: "javascript:alert(1)" })).status).toBe(400);
    expect((await suggest({})).status).toBe(400);
    expect((await suggest({ name: "Spam", website: "x" })).status).toBe(201);
    expect((await suggest({ name: "Pages" })).status).toBe(201);
    expect((await suggest({ name: "PAGES" })).status).toBe(409);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM suggestions").first("n")).toBe(1);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await suggest({ name: `App ${i}` })).status);
    expect(codes).toContain(429);
  });
  it("puts all new ones in a single alert", async () => {
    await suggest({ name: "One" }); await suggest({ name: "Two" });
    await alertSuggestions(env);
    expect(await outbox()).toHaveLength(0);
    await saveSettings(db, ["suggestion_notify_email"], { suggestion_notify_email: "me@example.com" });
    await alertSuggestions(env); await alertSuggestions(env);
    const mails = await outbox();
    expect(mails).toHaveLength(1);
    expect((await emailFor(mails[0]!)).subject).toBe("2 new app suggestions");
  });
});

describe("admin pages", () => {
  const PAGES = ["", "/apps", "/apps/new", "/apps/word", "/suggestions", "/subscribers", "/email", "/log"];
  const signIn = async () => (await post("/admin/sign-in", { token: "test-token" })).headers.get("set-cookie")!;
  it("needs a sign-in for every page and action", async () => {
    for (const p of PAGES) expect((await get(`/admin${p}`)).headers.get("location"), p).toBe("/app-tracker/admin/sign-in");
    for (const p of ["/run", "/scan", "/apps/new", "/apps/word/delete", "/log/clear", "/subscribers/settings", "/email/test"]) expect((await post(`/admin${p}`, {})).status, p).toBe(401);
    for (const cookie of ["tracker_admin=9999999999999.abc", "tracker_admin=1.abc"]) expect((await get("/admin", { headers: { cookie } })).status).toBe(303);
    expect((await post("/admin/sign-in", { token: "wrong" })).status).toBe(401);
  });
  it("shows every page once signed in, and refuses forms from other sites", async () => {
    const set = await signIn(), cookie = set.split(";")[0]!;
    expect(set).toMatch(/HttpOnly/); expect(set).toMatch(/Secure/); expect(set).toMatch(/SameSite=Strict/); expect(set).toContain("Path=/app-tracker/admin");
    for (const p of PAGES) expect((await get(`/admin${p}`, { headers: { cookie } })).status, p).toBe(200);
    expect((await post("/admin/apps/word/delete", {}, { cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM tracked_apps").first("n")).toBe(3);
  });
  it("points out apps that have gone quiet, and won't check one it doesn't track", async () => {
    const cookie = (await signIn()).split(";")[0]!, as = { cookie };
    await env.DB.prepare("INSERT INTO versions (first_detected, download_url, version, size_bytes, package_identifier) VALUES (?, 'x', '0.1', 1, (SELECT identifier FROM tracked_apps WHERE app_id = 'word'))").bind(new Date(Date.now() - 200 * 86400_000).toISOString().slice(0, -1)).run();
    const page = await (await get("/admin", { headers: as })).text();
    expect(page).toContain("Unusually quiet");
    expect(page.split("Unusually quiet")[1]!.split("</section>")[0]).toContain("/admin/apps/word");
    expect((await post("/admin/apps/nonsense/check", {}, as)).status).toBe(404);
    await env.DB.prepare("DELETE FROM versions WHERE version = '0.1'").run();
  });
  it("stops guessing after ten tries", async () => {
    for (let i = 0; i < 10; i++) await post("/admin/sign-in", { token: "wrong" });
    expect((await post("/admin/sign-in", { token: "test-token" })).headers.get("set-cookie")).toBeNull();
  });
  it("turns a suggestion into a tracked app, and edits and deletes", async () => {
    const cookie = (await signIn()).split(";")[0]!, as = { cookie };
    await db.prepare("INSERT INTO suggestions (id, name, identifier, download_url, created_at, updated_at) VALUES (5, 'Pages', 'com.example.pages', 'https://x/p.pkg', '', '')").run();
    expect(await (await get("/admin/apps/new?from=5", { headers: as })).text()).toContain('value="com.example.pages"');
    const app = { app_id: "pages", name: "Pages", url: "https://x/p.pkg", identifier: "com.example.pages", type: "single", url_type: "direct", from: "5" };
    expect((await post("/admin/apps/new", { ...app, url: "javascript:1" }, as)).status).toBe(400);
    expect((await post("/admin/apps/new", { ...app, identifier: "com.example.word" }, as)).status).toBe(400);
    expect((await post("/admin/apps/new", app, as)).status).toBe(303);
    expect(await db.prepare("SELECT status FROM suggestions WHERE id = 5").first("status")).toBe("tracked");
    expect((await post("/admin/apps/pages", { ...app, name: "Pages 2", enabled: "1" }, as)).status).toBe(303);
    expect(await db.prepare("SELECT name, enabled FROM tracked_apps WHERE app_id = 'pages'").first()).toEqual({ name: "Pages 2", enabled: 1 });
    await post("/admin/apps/pages/delete", {}, as);
    await join("ann@example.com", ["word"]);
    const { id } = (await person("ann@example.com"))!;
    expect((await post(`/admin/subscribers/${id}`, [["email", "ann2@example.com"], ["confirmed", "1"], ["active", "1"], ["apps", "edge"], ["apps", "teams"]], as)).status).toBe(303);
    expect((await person("ann2@example.com"))!.apps).toBe("edge,teams");
    expect((await get(`/admin/email/${(await outbox())[0]!.id}`, { headers: as })).status).toBe(200);
    expect((await get("/admin/email/9999", { headers: as })).status).toBe(404);
    await post("/admin/subscribers/settings", { cleanup_days: "0", reminders_enabled: "1", reminder_days: "5" }, as);
    expect(await getSettings(db)).toMatchObject({ cleanup_enabled: false, cleanup_days: 1, reminders_enabled: true, reminder_days: 5 });
  });
});

describe("the sitemap", () => {
  it("lists the pages and each app with releases", async () => {
    await release("word", null, "1.0");
    const xml = await (await get("/sitemap.xml")).text();
    expect(xml.match(/<loc>/g)).toHaveLength(6);
    expect(xml).toContain("<loc>https://t.example/app-tracker/app/word</loc><lastmod>2026-03-01T10:00:00Z</lastmod>");
  });
});

describe("analytics", () => {
  const settings = testEnv as unknown as Record<string, string>;
  beforeEach(() => { settings.QWA_SITE = "t.example"; settings.QWA_SCRIPT_URL = "https://stats.example/t.js"; });
  afterEach(() => { settings.QWA_SITE = ""; settings.QWA_SCRIPT_URL = ""; });
  const recorded = async (r: Response) => {
    const body = (await r.text()).match(/<body[^>]*>/)![0], read = (name: string) => body.match(new RegExp(` ${name}="([^"]*)"`))?.[1]?.replaceAll("&quot;", '"');
    const details = read("data-event-details");
    return [read("data-event"), details && JSON.parse(details)];
  };

  it("counts a subscription only once it's accepted, with no address", async () => {
    expect(await recorded(await post("/subscribe", { email: "nonsense", scope: "all" }))).toEqual([undefined, undefined]);
    expect(await recorded(await post("/subscribe", { email: "a@example.com", scope: "all" }))).toEqual(["Subscribe", { apps: "all" }]);
    expect(await recorded(await post("/subscribe", [["email", "b@example.com"], ["scope", "some"], ["apps", "word"], ["apps", "teams"]]))).toEqual(["Subscribe", { apps: "2" }]);
  });

  it("records changed choices, but not looking at them", async () => {
    await join("a@example.com", ["word"]);
    const token = (await person("a@example.com"))!.unsubscribe_token;
    expect(await recorded(await get(`/manage-subscriptions?token=${token}`))).toEqual([undefined, undefined]);
    expect(await recorded(await post("/manage-subscriptions", { token, scope: "all" }))).toEqual(["Alerts Changed", { apps: "all" }]);
  });

  it("records the address of a missing page, without its query", async () => {
    const missing = await get("/app/gone?token=secret");
    expect(missing.status).toBe(404);
    expect(await recorded(missing)).toEqual(["404", { path: "/app/gone" }]);
  });
});
