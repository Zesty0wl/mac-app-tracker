import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LatestApp } from "../src/api";
import { examine, ChangedError, hashDownload, isKnown } from "../src/jobs";
import { differences } from "../src/parity";
import { analyse, describePackage } from "../src/scan/analyse";
import type { Source } from "../src/scan/source";
import { resolve } from "../src/scan/resolve";
import { packageFacts, parsePackageInfo } from "../src/scan/xar";
import { isLower, isQuiet } from "../src/format";
import installers from "./fixtures/installers.json";

const open = (name: keyof typeof installers): Source & { bytesRead: number } => {
  const b = Buffer.from(installers[name], "base64");
  return { size: b.length, bytesRead: 0, async read(s, e) { this.bytesRead += e - s; return b.subarray(s, e); } };
};
const demo = { identifier: "com.example.demo", type: "single" };

describe("reading installers", () => {
  it("reads a package, and lists the others inside it as components", async () => {
    const a = await analyse(open("product.pkg"), demo, "product.pkg");
    expect(a).toMatchObject({ version: "1.2.3", packageIdentifier: "com.example.demo", appPath: "/Applications/Demo App.app", bundleId: "com.example.demo" });
    expect(a.numFiles).toBeGreaterThan(0);
    expect(a.components).toMatchObject([{ packageIdentifier: "com.example.word.pkg", version: "16.1", appPath: "/Applications/Microsoft Demo.app" }]);
  });
  it.each(["demo.zip", "binary.zip", "zlib.dmg", "bzip2.dmg"] as const)("reads the app in %s", async (name) => {
    expect(await analyse(open(name), demo, name)).toMatchObject({ version: "1.2.3", appPath: "/Applications/Demo App.app", bundleId: "com.example.demo" });
  });
  it("takes a suite's version from its file name", async () => {
    const a = await analyse(open("product.pkg"), { identifier: "com.example.suite", type: "suite" }, "Microsoft_365_and_Office_16.115.26112915_Installer.pkg");
    expect(a.version).toBe("16.115.26112915");
    expect(a.components).toHaveLength(2);
    expect(() => describePackage([], { identifier: "x", type: "suite" }, "Office.pkg")).toThrow(/No suite version/);
  });
  it("reads what a package says about itself, and leaves out what it doesn't", () => {
    const certificate = Buffer.from("\x06\x03Developer ID Installer: Example, Inc. (ABCDE12345)1\x13", "latin1").toString("base64").replace(/(.{20})/g, "$1\n");
    const xml = '<installer-gui-script><options customize="never"/><options require-scripts="false" hostArchitectures="x86_64,arm64"/><allowed-os-versions><os-version min="13.0"/></allowed-os-versions></installer-gui-script>';
    expect(packageFacts(`<X509Certificate>${certificate}</X509Certificate>`, xml)).toEqual({ minOs: "13.0", archs: ["arm64", "x86_64"], signer: "Example, Inc.", team: "ABCDE12345" });
    expect(packageFacts("", "")).toEqual({ minOs: null, archs: [], signer: null, team: null });
    expect(packageFacts("", '<os-version min="<b>"/>').minOs).toBeNull();
  });
  it("says what kind of installer it was", async () => {
    expect((await analyse(open("product.pkg"), demo, "product.pkg")).facts!.kind).toBe("pkg");
    expect((await analyse(open("demo.zip"), demo, "demo.zip")).facts!.kind).toBe("zip");
    expect((await analyse(open("zlib.dmg"), demo, "zlib.dmg")).facts!.kind).toBe("dmg");
  });
  it("gives the type of the file on offer when it had to read another one", async () => {
    const zip = open("demo.zip"), unreadable = { size: 2000, actualUrl: "https://x/demo.dmg", etag: null, lastModified: null, read: async (from: number, to: number) => Buffer.alloc(to - from) };
    vi.stubGlobal("fetch", async (_: string, init: { headers: { Range: string } }) => {
      const [from, to] = init.headers.Range.match(/\d+/g)!.map(Number) as [number, number];
      return new Response(new Uint8Array(await zip.read(from, Math.min(to + 1, zip.size))), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${zip.size}` } });
    });
    const found = await examine(demo, ["https://x/demo.dmg", "https://x/demo.zip"], unreadable);
    vi.unstubAllGlobals();
    expect(found.facts!.kind).toBe("dmg");
    expect(found.version).toBe((await analyse(open("demo.zip"), demo, "demo.zip")).version);
  });
  it("reads the version the installed app reports, which can differ from the package's", () => {
    const { bundles } = parsePackageInfo('<pkg-info identifier="com.example.demo" version="16.115.26112915"><bundle path="Demo.app" id="com.example.demo" CFBundleShortVersionString="16.115.3" CFBundleVersion="16.115.26112915"/></pkg-info>');
    expect(bundles[0]).toMatchObject({ version: "16.115.3", build: "16.115.26112915" });
  });
  it("follows an update feed to its current release, and refuses one that names none", async () => {
    const feed = (body: unknown) => vi.stubGlobal("fetch", async () => Response.json(body));
    const releases = [{ version: "1.9", updateTo: { url: "https://x/1.9.zip" } }, { version: "2.0", updateTo: { url: "https://x/2.0.zip" } }];
    feed({ currentRelease: "2.0", releases });
    expect((await resolve("https://x/RELEASES.json", "update_feed")).url).toBe("https://x/2.0.zip");
    feed({ currentRelease: "3.0", releases });
    await expect(resolve("https://x/RELEASES.json", "update_feed")).rejects.toThrow("current release");
    vi.unstubAllGlobals();
  });
  it("compares version numbers by value", () => {
    expect(isLower("19.39161.8", "20.3155.1")).toBe(true);
    expect(isLower("7.10", "7.9")).toBe(false);
    expect(isLower("1.0", "1.0.0")).toBe(false);
  });
  it("calls an app quiet only when it's far past its usual gap", () => {
    const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
    expect(isQuiet([ago(100)])).toBe(true);
    expect(isQuiet([ago(80)])).toBe(false);
    expect(isQuiet([100, 130, 160, 190, 220].map(ago))).toBe(false);
    expect(isQuiet([])).toBe(false);
  });
  it("explains what it can't read", async () => {
    await expect(analyse(open("apfs.dmg"), demo, "x.dmg")).rejects.toThrow(/APFS/);
    await expect(analyse(open("demo.zip"), { identifier: "com.other", type: "single" }, "x.zip")).rejects.toThrow(/Expected com.other/);
  });
});

describe("spotting changes", () => {
  const row = { etag: '"a"', last_modified: "Mon", actual_url: "https://x/1.pkg", size_bytes: 10 };
  const file = { etag: '"a"', lastModified: "Mon", actualUrl: "https://x/1.pkg", size: 10 };
  it("recognises a file by etag, date and size, or address and size", () => {
    expect(isKnown(file, [row])).toBe(true);
    expect(isKnown({ ...file, etag: null, actualUrl: "https://y" }, [row])).toBe(true);
    expect(isKnown({ ...file, etag: null, lastModified: "Tue" }, [row])).toBe(true);
  });
  it("sees a new file", () => {
    expect(isKnown({ etag: '"b"', lastModified: "Tue", actualUrl: "https://x/1.pkg", size: 11 }, [row])).toBe(false);
    expect(isKnown({ ...file, etag: null, lastModified: null, actualUrl: "https://y" }, [{ ...row, etag: null, last_modified: null }])).toBe(false);
  });
});

describe("hashing downloads", () => {
  afterEach(() => vi.unstubAllGlobals());
  const file = new Uint8Array(3_500_000).map((_, i) => i * 31);
  const serve = (body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => vi.stubGlobal("fetch", async () => new Response(new Blob([body]).stream(), { headers }));
  it("matches a hash of the whole file", async () => {
    serve(file);
    const want = Buffer.from(await crypto.subtle.digest("SHA-256", file)).toString("hex");
    expect(await hashDownload("https://x/a.pkg", file.length)).toBe(want);
  });
  it("rejects a cut-off or replaced file", async () => {
    serve(file.slice(0, 2_000_000));
    await expect(hashDownload("https://x/a.pkg", file.length)).rejects.toThrow(/ended early/);
    serve(file, { "content-length": "5" });
    await expect(hashDownload("https://x/a.pkg", file.length)).rejects.toThrow(ChangedError);
  });
});

describe("comparing trackers", () => {
  const app = (o: Partial<LatestApp>): LatestApp => ({ name: "A", package_identifier: "a", type: "application", version: "1", detected: "", download_url: "", direct_url: "", size_bytes: 1, size_mb: 0, sha256: "s", last_modified: null, etag: null, ...o });
  it("reports only real differences", () => {
    expect(differences([app({})], [app({ detected: "later", direct_url: "elsewhere" })])).toEqual([]);
    expect(differences([app({ version: "2", size_bytes: 5 })], [app({})]).map((d) => d.field)).toEqual(["version"]);
    expect(differences([app({})], [app({ sha256: null })])[0]).toMatchObject({ field: "sha256", ours: "(not ready)" });
    expect(differences([app({})], [app({ package_identifier: "b" })])).toHaveLength(2);
  });
});

describe("the website", () => {
  const get = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`https://t.example${path}`, { redirect: "manual", ...init }));
  beforeAll(async () => {
    await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tracked_apps (app_id, name, url, identifier, created_at, updated_at) VALUES ('demo', 'Demo <App>', 'https://x', 'com.example.demo', '', '')"),
      env.DB.prepare("INSERT INTO versions (id, first_detected, download_url, actual_url, version, size_bytes, package_identifier, app_path) VALUES (1, '2026-01-01T00:00:00', 'https://x', 'https://x/1', '1.0', 1048576, 'com.example.demo', '/Applications/Demo.app'), (2, '2026-02-01T00:00:00', 'https://x', 'https://x/2', '2.0', 2097152, 'com.example.demo', '/Applications/Demo.app')"),
      env.DB.prepare("INSERT INTO components (version_id, package_identifier, version) VALUES (2, 'com.example.helper', '2.0'), (2, 'com.example.scripts', '0')"),
    ]);
  });
  it("serves the latest release of each app", async () => {
    const { apps } = await (await get("/app-tracker/api/latest")).json<{ apps: LatestApp[] }>();
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ name: "Demo <App>", version: "2.0", size_mb: 2, sha256: null, component_count: 1 });
  });
  it("serves every page and endpoint", async () => {
    for (const p of ["/api/stats", "/api/apps", "/api/all-versions", "/api/app/com.example.demo/versions", "/api/app/com.example.demo/heatmap", "/status", "/status.json", "/subscribe", "/suggest", "/api/subscription-stats", "/api/suggestions", "/sitemap.xml", "/static/css/pages.css"])
      expect((await get(`/app-tracker${p}`)).status, p).toBe(200);
    const home = await (await get("/app-tracker/")).text();
    expect(home).toContain(">Demo &lt;App&gt;</a>");
    expect(home).not.toContain("@@");
    expect(home).toContain('href="/app-tracker/subscribe"');
    expect((await get("/app-tracker")).headers.get("location")).toBe("https://t.example/app-tracker/");
    expect((await get("/app-tracker/static/img/logo.png")).status).toBe(200);
  });
  it("only starts scans for the admin token", async () => {
    expect((await get("/app-tracker/admin/run", { method: "POST" })).status).toBe(403);
    expect((await get("/app-tracker/admin/run", { method: "POST", headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await get("/app-tracker/admin/run?app=none", { method: "POST", headers: { Authorization: "Bearer test-token" } })).status).toBe(200);
  });
});
