import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ago, cadence, day, iso, minutesAgo, size } from "../src/format";
import { scanApp } from "../src/jobs";
import { isSigned, rank, releases, type AppInfo } from "../src/releases";
import type { VersionRow } from "../src/db";

const get = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`https://t.example/app-tracker${path}`, { redirect: "manual", ...init }));
const text = async (path: string) => (await get(path)).text();
const NOW = Date.parse("2026-06-10T12:00:00Z"), hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000).toISOString().slice(0, -1);

async function app(id: string, name: string, identifier: string, versions: Array<[version: string, at: string, url: string]>) {
  await env.DB.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, created_at, updated_at) VALUES (?, ?, ?, ?, '', '')").bind(id, name, `https://vendor.example/${id}`, identifier).run();
  for (const [version, at, url] of versions)
    await env.DB.prepare("INSERT INTO versions (first_detected, download_url, actual_url, version, size_bytes, checksum_sha256, package_identifier, etag) VALUES (?, ?, ?, ?, 5000000, ?, ?, ?)").bind(at, `https://vendor.example/${id}`, url, version, `sha-${id}-${version}`, identifier, `"${id}-${version}"`).run();
}
beforeAll(async () => {
  await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
  await app("Paint", "Paint", "com.example.paint", [["1.0", hoursAgo(900), "https://cdn.example/paint.pkg"], ["1.1", hoursAgo(30), "https://cdn.example/paint.pkg"]]);
  await app("write", "Write & Co", "com.example.write", [["9", hoursAgo(500), "https://cdn.example/write-9.pkg"]]);
  await app("agent", "Intune Agent", "com.microsoft.intuneMDMAgent", [["3", hoursAgo(700), "https://secret.example/agent.pkg"]]);
});

describe("dates and sizes", () => {
  it("treats stored times as UTC", () => {
    expect(iso("2026-06-01T23:30:00.123")).toBe("2026-06-01T23:30:00Z");
    expect(day("2026-06-01T23:30:00.123")).toBe("1 Jun 2026");
  });
  it("counts calendar days, so the words agree with the date", () => {
    expect(ago("2026-06-10T00:10:00", NOW)).toBe("today");
    expect(ago("2026-06-09T23:50:00", NOW)).toBe("yesterday");
    expect(ago("2026-06-01T10:00:00", NOW)).toBe("9 days ago");
    expect(ago("2026-04-20T10:00:00", NOW)).toBe("7 weeks ago");
    expect(minutesAgo("2026-06-10T11:59:50", NOW)).toBe("just now");
    expect(minutesAgo("2026-06-10T10:00:00", NOW)).toBe("2 hours ago");
  });
  it("gives sizes as Finder does", () => expect([size(2_960_000_000), size(450_000_000), size(14_300_000), size(900)]).toEqual(["2.96 GB", "450 MB", "14.3 MB", "900 bytes"]));
  it("only describes a rhythm when there's enough to go on", () => {
    const weekly = Array.from({ length: 8 }, (_, i) => new Date(NOW - i * 7 * 86400_000).toISOString());
    expect(cadence(weekly, NOW)).toBe(7);
    expect(cadence(weekly.slice(0, 3), NOW)).toBeNull();
  });
});

describe("download links", () => {
  const row = (o: Partial<VersionRow>): VersionRow => ({ id: 1, first_detected: "2026-01-01T00:00:00", download_url: "https://v/latest", actual_url: "https://v/a.pkg", version: "1", size_bytes: 1, checksum_sha256: "s", package_identifier: "x", app_path: null, bundle_id: null, num_files: null, install_kb: null, last_modified: null, etag: null, ...o });
  it("doesn't offer an old release at an address that now gives a newer one", () => {
    expect(releases([row({ id: 2 }), row({ id: 1 })]).map((r) => r.direct)).toEqual(["https://v/a.pkg", null]);
  });
  it("doesn't offer signed or removed addresses", () => {
    expect(isSigned("https://release-assets.githubusercontent.com/x?sp=r&sig=abc")).toBe(true);
    expect(isSigned("https://v/design=1?a=b")).toBe(false);
    expect(releases([row({ actual_url: "https://g/x?se=1&sig=abc" }), row({ actual_url: "[download removed]" })]).map((r) => r.direct)).toEqual([null, null]);
  });
  it("mends a release that was stored with a signed address, without calling it new", async () => {
    await env.DB.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, url_type, created_at, updated_at) VALUES ('gh', 'Gh', 'https://github.com/a/b/releases/latest', 'com.example.gh', 'github_release', '', '')").run();
    await env.DB.prepare("INSERT INTO versions (first_detected, download_url, actual_url, version, size_bytes, package_identifier, etag) VALUES ('2026-01-01T00:00:00', 'x', '[download removed]', '1', 10, 'com.example.gh', '\"e\"')").run();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.startsWith("https://api.github.com")) return Response.json({ assets: [{ name: "b.dmg", browser_download_url: "https://github.com/a/b/releases/download/v1/b.dmg" }] });
      const res = new Response(new Uint8Array(32), { status: 206, headers: { "content-range": "bytes 0-31/10", etag: '"e"' } });
      Object.defineProperty(res, "url", { value: "https://assets.example/b.dmg?sig=abc" });
      return res;
    });
    try { expect(await scanApp(env, "gh", false)).toBe("unchanged"); } finally { vi.unstubAllGlobals(); }
    expect(await env.DB.prepare("SELECT actual_url FROM versions WHERE package_identifier = 'com.example.gh'").first("actual_url")).toBe("https://github.com/a/b/releases/download/v1/b.dmg");
    await env.DB.prepare("DELETE FROM tracked_apps WHERE app_id = 'gh'").run();
  });
});

describe("the release list", () => {
  it("has every app in the HTML, newest first", async () => {
    const page = await text("/");
    expect([...page.matchAll(/class="app" href="([^"]+)"/g)].map((m) => m[1])).toEqual(["/app-tracker/app/paint", "/app-tracker/app/write", "/app-tracker/app/agent"]);
    expect(page).toContain("Write &amp; Co");
    expect(page).not.toContain("secret.example");
    expect(page).toContain('<link rel="canonical" href="https://t.example/app-tracker/">');
  });
  it("searches and sorts without JavaScript, and keeps those views out of search engines", async () => {
    const found = await text("/?q=WRITE+example");
    expect(found.match(/<tr hidden/g)).toHaveLength(2);
    expect(found.match(/class="app"[^>]*>([^<]+)/)![1]).toBe("Write &amp; Co");
    expect(found).toContain('content="noindex"');
    expect((await text("/?sort=name")).match(/class="app"[^>]*>([^<]+)/)![1]).toBe("Intune Agent");
    for (const odd of ["__proto__", "toString", "nonsense"]) expect((await get(`/?sort=${odd}`)).status, odd).toBe(200);
    expect(await text("/?q=%22%3E%3Cscript%3E")).not.toContain('"><script>');
  });
});

describe("ranking a search", () => {
  const make = (name: string, id: string, description = ""): AppInfo => ({ slug: id, app_id: id, name, identifier: `com.example.${id}`, description, release_notes_url: "", type: "single", tracked: true });
  const word = make("Microsoft Word", "word"), suite = make("Office 365", "office", "Word, Excel and Outlook"), code = make("Visual Studio Code", "vscode");
  it("puts an app's own name before a suite that mentions it", () => expect(rank(word, "Word")!).toBeLessThan(rank(suite, "word")!));
  it("matches several words in any order, and only when all of them fit", () => {
    expect(rank(code, "code  visual")).not.toBeNull();
    expect(rank(code, "code excel")).toBeNull();
  });
});

describe("app pages", () => {
  it("doesn't raise an alarm over an app that is rarely updated", async () => {
    const at = (days: number) => env.DB.prepare("UPDATE versions SET first_detected = ? WHERE id = (SELECT id FROM versions WHERE package_identifier = 'com.example.rare')").bind(hoursAgo(days * 24)).run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, created_at, updated_at) VALUES ('rare', 'Rare', 'https://x/get', 'com.example.rare', '', '')"),
      env.DB.prepare("INSERT INTO versions (first_detected, download_url, version, size_bytes, package_identifier) VALUES (?, 'https://x/get', '1.0', 1, 'com.example.rare')").bind(hoursAgo(1)),
    ]);
    await at(120);
    expect(await text("/app/rare")).not.toContain("Nothing new has been found");
    await at(200);
    const page = await text("/app/rare");
    expect(page).toContain("updated often");
    expect(page).not.toContain("note wait");
    await env.DB.batch([env.DB.prepare("DELETE FROM versions WHERE package_identifier = 'com.example.rare'"), env.DB.prepare("DELETE FROM tracked_apps WHERE app_id = 'rare'")]);
  });
  it("warns when an app's checks keep failing, but not after a single failure", async () => {
    const failures = (n: number) => env.DB.prepare("INSERT OR REPLACE INTO app_scans (app_id, checked_at, status, detail, failures) VALUES ('Paint', ?, 'failed', 'private-detail', ?)").bind(hoursAgo(0.5), n).run();
    await failures(1);
    expect(await text("/app/paint")).not.toContain("checks of this app failed");
    await failures(4);
    expect(await text("/app/paint")).toContain("The last 4 hourly checks of this app failed");
    expect(await text("/")).toContain("Checks failing");
    expect(await text("/app/paint")).not.toContain("private-detail");
    await env.DB.prepare("DELETE FROM app_scans").run();
  });
  it("shows the release, its history and links that work", async () => {
    const page = await text("/app/paint");
    expect(page).toContain("<title>Paint for Mac: version 1.1, download and checksum |");
    expect(page).toContain("sha-Paint-1.1");
    expect(page).toContain("/subscribe?app=Paint");
    expect(page.match(/>Gone</g)).toHaveLength(1);
  });
  it("answers old addresses, short names and any case with one address", async () => {
    for (const p of ["/?app=com.example.paint", "/?app=paint", "/app/Paint", "/app/com.example.paint"]) {
      const res = await get(p);
      expect([res.status, res.headers.get("location")], p).toEqual([301, "/app-tracker/app/paint"]);
    }
    expect((await get("/?app=intune")).headers.get("location")).toBe("/app-tracker/app/agent");
    expect((await get("/app/none")).status).toBe(404);
  });
  it("keeps the history of an app that's no longer tracked", async () => {
    await env.DB.prepare("INSERT INTO versions (first_detected, download_url, version, size_bytes, package_identifier) VALUES ('2026-01-01T00:00:00', 'https://x', '4', 1, 'com.example.Gone_App')").run();
    expect(await text("/app/com.example.gone_app")).toContain("no longer checked");
  });
  it("never shows the address or checksum of an unpublished download", async () => {
    expect(await text("/app/agent")).not.toMatch(/secret\.example|sha-agent/);
  });
});

describe("feeds, the API and other pages", () => {
  it("serves feeds for everything and for one app", async () => {
    const res = await get("/feed.xml");
    expect(res.headers.get("content-type")).toContain("application/atom+xml");
    const all = await res.text();
    expect(all.match(/<entry>/g)).toHaveLength(4);
    expect(all).toContain("Write &#38; Co 9");
    expect(all).not.toContain("secret.example");
    expect((await text("/app/paint/feed.xml")).match(/<entry>/g)).toHaveLength(2);
  });
  it("gives one app's newest release by either ID, open to other sites", async () => {
    for (const id of ["paint", "com.example.paint"]) {
      const res = await get(`/api/app/${id}/latest`);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toMatchObject({ name: "Paint", version: "1.1" });
    }
    expect((await get("/api/app/none/latest")).status).toBe(404);
    expect(await (await get("/api/app/none/versions")).json()).toEqual([]);
  });
  it("keeps the log and subscribers off the status page", async () => {
    await env.DB.prepare("INSERT INTO log (at, level, source, message) VALUES ('', 'WARN', 'admin', 'private-note')").run();
    expect(await text("/status")).not.toContain("private-note");
    expect(await text("/status.json")).not.toContain("private-note");
  });
  it("says when checks have stopped", async () => {
    const check = (h: number) => env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_check', ?)").bind(hoursAgo(h)).run();
    await check(5);
    expect(await (await get("/status.json")).json()).toMatchObject({ state: "late" });
    await check(0.5);
    expect(await (await get("/status.json")).json()).toMatchObject({ state: "ok" });
  });
  it("answers unknown addresses in kind, and allows no code from elsewhere", async () => {
    const page = await get("/nothing");
    expect([page.status, page.headers.get("content-type")]).toEqual([404, "text/html; charset=UTF-8"]);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self';");
    expect((await get("/api/nothing")).headers.get("content-type")).toContain("json");
  });
});
