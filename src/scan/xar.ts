import { Buffer } from "node:buffer";
import { bunzip, inflate } from "./compress";
import { decodeXml } from "./plist";
import { UnsupportedError, type Source } from "./source";

// A .pkg is a xar archive: a short header, a compressed XML index, then the files. Reading the index and the few
// hundred bytes of each PackageInfo is enough to describe a package of any size.

export interface Bundle { id: string; path: string }
export interface PackageInfo {
  identifier: string;
  version: string;
  installLocation: string;
  numFiles: number | null;
  installKb: number | null;
  bundles: Bundle[];
}

interface Entry { name?: string; offset?: number; length?: number; encoding?: string }

const attr = (tag: string, name: string): string | undefined => {
  const v = tag.match(new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`));
  return v ? decodeXml(v[1] ?? v[2] ?? "") : undefined;
};
const int = (s: string | undefined): number | null => (s && /^\d+$/.test(s) ? Number(s) : null);

function entries(toc: string): Entry[] {
  const all: Entry[] = [];
  const open: Entry[] = [];
  for (const m of toc.matchAll(/<file\b[^>]*>|<\/file>|<name\b[^>]*>([^<]*)<\/name>|<data>([\s\S]*?)<\/data>/g)) {
    const current = open.at(-1);
    if (m[0].startsWith("<file")) { const e: Entry = {}; open.push(e); all.push(e); }
    else if (m[0] === "</file>") open.pop();
    else if (!current) continue;
    else if (m[1] !== undefined) current.name ??= decodeXml(m[1]);
    else if (m[2] !== undefined) {
      const num = (tag: string) => Number(m[2]!.match(new RegExp(`<${tag}>(\\d+)</${tag}>`))?.[1] ?? NaN);
      current.offset = num("offset");
      current.length = num("length");
      current.encoding = m[2].match(/<encoding style="([^"]+)"/)?.[1] ?? "";
    }
  }
  return all;
}

export function parsePackageInfo(xml: string): PackageInfo {
  const root = xml.match(/<pkg-info\b[^>]*>/)?.[0];
  if (!root) throw new UnsupportedError("A PackageInfo file couldn't be read");
  const payload = xml.match(/<payload\b[^>]*>/)?.[0] ?? "";
  return {
    identifier: attr(root, "identifier") ?? "N/A",
    version: attr(root, "version") ?? "N/A",
    installLocation: attr(root, "install-location") ?? "/",
    numFiles: int(attr(payload, "numberOfFiles")),
    installKb: int(attr(payload, "installKBytes")),
    bundles: [...xml.matchAll(/<bundle\b[^>]*>/g)].map((m) => ({ id: attr(m[0], "id") ?? "", path: attr(m[0], "path") ?? "" })),
  };
}

export async function readPackage(src: Source): Promise<PackageInfo[]> {
  const header = await src.read(0, 28);
  const headerSize = header.readUInt16BE(4);
  const heap = headerSize + Number(header.readBigUInt64BE(8));
  const toc = inflate(await src.read(headerSize, heap)).toString("utf8");
  const infos: PackageInfo[] = [];
  for (const e of entries(toc)) {
    if (e.name !== "PackageInfo" || e.offset === undefined || !e.length) continue;
    let body: Buffer = await src.read(heap + e.offset, heap + e.offset + e.length);
    if (e.encoding?.includes("bzip2")) body = bunzip(body);
    else if (/gzip|zlib/.test(e.encoding ?? "")) body = inflate(body);
    else if (e.encoding && !e.encoding.includes("octet-stream")) throw new UnsupportedError(`Unknown compression in package: ${e.encoding}`);
    infos.push(parsePackageInfo(body.toString("utf8")));
  }
  if (!infos.length) throw new UnsupportedError("The package has no PackageInfo file");
  return infos;
}
