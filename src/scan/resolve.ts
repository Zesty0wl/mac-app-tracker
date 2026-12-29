import { Buffer } from "node:buffer";
import { decodeXml } from "./plist";
import { USER_AGENT } from "./source";

export interface Resolved {
  url: string;
  /** Other builds of the same release, to read the version from if the first can't be read. */
  alternates: string[];
}

const ASSET_ORDER = [".dmg", ".pkg", ".zip"];

async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, ...headers }, signal: AbortSignal.timeout(30_000) });
  if (res.ok) return res;
  await res.body?.cancel();
  throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
}

async function fromGitHub(url: string, token: string | undefined): Promise<Resolved> {
  const m = url.match(/^https:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)(?:\/releases\/tag\/([^/?#]+))?/);
  if (!m) throw new Error("Not a GitHub repository address");
  const api = `https://api.github.com/repos/${m[1]}/${m[2]}/releases/${m[3] ? `tags/${m[3]}` : "latest"}`;
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "mac-app-tracker" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const release = await (await get(api, headers)).json<{ assets?: Array<{ name: string; browser_download_url: string }> }>();
  const found = ASSET_ORDER.flatMap((ext) => (release.assets ?? []).filter((a) => a.name.toLowerCase().endsWith(ext)).slice(0, 1));
  if (!found.length) throw new Error("The latest GitHub release has no .dmg, .pkg or .zip");
  return { url: found[0]!.browser_download_url, alternates: found.slice(1).map((a) => a.browser_download_url) };
}

/** Microsoft's agent metadata: JSON that names a manifest, which names the package. */
async function fromMetadata(url: string): Promise<Resolved> {
  const raw = Buffer.from(await (await get(url)).arrayBuffer());
  const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString("utf16le") : raw.toString("utf8");
  const { ManifestUrl } = JSON.parse(text.replace(/^﻿/, "")) as { ManifestUrl?: string };
  if (!ManifestUrl) throw new Error("The metadata has no ManifestUrl");
  const pkg = (await (await get(ManifestUrl)).text()).match(/<key>url<\/key>\s*<string>([^<]*\.pkg[^<]*)<\/string>/)?.[1];
  if (!pkg) throw new Error("The manifest has no package address");
  return { url: decodeXml(pkg), alternates: [] };
}

/** The feed that apps using Squirrel update themselves from. */
async function fromUpdateFeed(url: string): Promise<Resolved> {
  const feed = await (await get(url)).json<{ currentRelease?: string; releases?: Array<{ version: string; updateTo?: { url?: string } }> }>();
  const file = feed.releases?.find((r) => r.version === feed.currentRelease)?.updateTo?.url;
  if (!file?.startsWith("https://")) throw new Error("The update feed doesn't say where its current release is");
  return { url: file, alternates: [] };
}

export async function resolve(url: string, urlType: string, githubToken?: string): Promise<Resolved> {
  if (urlType === "github_release") return fromGitHub(url, githubToken);
  if (urlType === "update_feed") return fromUpdateFeed(url);
  if (urlType === "metadata_json") return fromMetadata(url);
  return { url, alternates: [] };
}
