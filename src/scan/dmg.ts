import { Buffer } from "node:buffer";
import { bunzip, inflate } from "./compress";
import { UnsupportedError, type Source } from "./source";
import type { AppBundle } from "./zip";

// A disk image is a volume cut into chunks that are compressed separately, with a map at the end of the file. This
// reads the map, then only the chunks that hold the HFS+ catalogue and the app's Info.plist.

interface Chunk { type: number; start: number; length: number; offset: number; packed: number }
interface Fork { size: number; extents: Array<[start: number, blocks: number]> }
interface CatalogRecord { parent: number; name: string; data: Buffer }

const FOLDER = 1, FILE = 2, ROOT = 2;

async function volumeReader(src: Source): Promise<(start: number, length: number) => Promise<Buffer>> {
  const trailer = await src.read(src.size - 512, src.size);
  if (trailer.toString("latin1", 0, 4) !== "koly") throw new UnsupportedError("Not a disk image");
  const u64 = (b: Buffer, at: number) => Number(b.readBigUInt64BE(at));
  const dataFork = u64(trailer, 24), mapAt = u64(trailer, 216);
  const map = (await src.read(mapAt, mapAt + u64(trailer, 224))).toString("utf8");
  let chunks: Chunk[] | undefined;
  for (const d of map.matchAll(/<dict>([\s\S]*?)<\/dict>/g)) {
    const name = d[1]!.match(/<key>(?:CF)?Name<\/key>\s*<string>([^<]*)/)?.[1] ?? "";
    const data = d[1]!.match(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/)?.[1];
    if (name.includes("Apple_APFS")) throw new UnsupportedError("APFS disk images aren't supported");
    if (!data || !name.includes("Apple_HFS")) continue;
    const b = Buffer.from(data, "base64");
    chunks = Array.from({ length: b.readUInt32BE(200) }, (_, i) => {
      const at = 204 + i * 40;
      return { type: b.readUInt32BE(at), start: u64(b, at + 8) * 512, length: u64(b, at + 16) * 512, offset: u64(b, at + 24), packed: u64(b, at + 32) };
    }).filter((c) => c.length > 0 && c.type !== 0x7ffffffe && c.type !== 0xffffffff);
    break;
  }
  if (!chunks) throw new UnsupportedError("The disk image has no HFS+ volume");

  const cache = new Map<Chunk, Buffer>();
  const load = async (c: Chunk): Promise<Buffer> => {
    const hit = cache.get(c);
    if (hit) return hit;
    let body: Buffer;
    if (c.type === 0 || c.type === 2) {
      if (c.length > 64 * 1024 * 1024) throw new UnsupportedError("The disk image points into empty space");
      body = Buffer.alloc(c.length);
    } else {
      body = await src.read(dataFork + c.offset, dataFork + c.offset + c.packed);
      if (c.type === 0x80000005) body = inflate(body);
      else if (c.type === 0x80000006) body = bunzip(body);
      else if (c.type !== 1) throw new UnsupportedError(`Disk image compression 0x${c.type.toString(16)} isn't supported`);
    }
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    cache.set(c, body);
    return body;
  };
  return async (start, length) => {
    const parts: Buffer[] = [];
    while (length > 0) {
      const c = chunks.find((x) => start >= x.start && start < x.start + x.length);
      if (!c) throw new UnsupportedError("The disk image is missing part of its volume");
      const part = (await load(c)).subarray(start - c.start, start - c.start + length);
      if (!part.length) throw new UnsupportedError("The disk image has a short chunk");
      parts.push(part);
      start += part.length;
      length -= part.length;
    }
    return Buffer.concat(parts);
  };
}

const readFork = (b: Buffer, at: number): Fork => ({
  size: Number(b.readBigUInt64BE(at)),
  extents: Array.from({ length: 8 }, (_, i) => [b.readUInt32BE(at + 16 + i * 8), b.readUInt32BE(at + 20 + i * 8)]),
});

export async function readDmg(src: Source): Promise<AppBundle> {
  const volume = await volumeReader(src);
  const header = await volume(1024, 512);
  if (!["H+", "HX"].includes(header.toString("latin1", 0, 2))) throw new UnsupportedError("The disk image isn't HFS+");
  const blockSize = header.readUInt32BE(40);

  const read = async (fork: Fork, start: number, length: number): Promise<Buffer> => {
    const parts: Buffer[] = [];
    let at = 0;
    for (const [first, blocks] of fork.extents) {
      const size = blocks * blockSize;
      if (length > 0 && start >= at && start < at + size) {
        const n = Math.min(length, at + size - start);
        parts.push(await volume(first * blockSize + start - at, n));
        start += n;
        length -= n;
      }
      at += size;
    }
    if (length > 0) throw new UnsupportedError("The disk image is too fragmented to read");
    return Buffer.concat(parts);
  };

  const catalog = readFork(header, 272);
  const tree = await read(catalog, 0, 64);
  const root = tree.readUInt32BE(16), nodeSize = tree.readUInt16BE(32);
  const node = async (index: number) => {
    const b = await read(catalog, index * nodeSize, nodeSize);
    const records = Array.from({ length: b.readUInt16BE(10) }, (_, i): CatalogRecord => {
      const at = b.readUInt16BE(nodeSize - 2 * (i + 1));
      const nameEnd = at + 8 + b.readUInt16BE(at + 6) * 2;
      return {
        parent: b.readUInt32BE(at + 2),
        name: Buffer.from(b.subarray(at + 8, nameEnd)).swap16().toString("utf16le"),
        data: b.subarray(at + 2 + b.readUInt16BE(at)),
      };
    });
    return { isIndex: b.readInt8(8) === 0, next: b.readUInt32BE(0), records };
  };
  const list = async (folder: number): Promise<CatalogRecord[]> => {
    let n = await node(root);
    for (let depth = 0; n.isIndex; depth++) {
      if (depth > 16) throw new UnsupportedError("The disk image's catalogue is damaged");
      const before = n.records.filter((r) => r.parent < folder).at(-1) ?? n.records[0];
      if (!before) throw new UnsupportedError("The disk image's catalogue is damaged");
      n = await node(before.data.readUInt32BE(0));
    }
    const found: CatalogRecord[] = [];
    for (let i = 0; i < 2000; i++) {
      for (const r of n.records) {
        if (r.parent > folder) return found;
        if (r.parent === folder) found.push(r);
      }
      if (!n.next) break;
      n = await node(n.next);
    }
    return found;
  };
  const kind = (r: CatalogRecord) => r.data.readInt16BE(0);
  const folderId = (r: CatalogRecord) => r.data.readUInt32BE(8);

  const app = (await list(ROOT)).find((r) => kind(r) === FOLDER && r.name.endsWith(".app"));
  if (!app) throw new UnsupportedError("No app found in the disk image");
  const contents = (await list(folderId(app))).find((r) => kind(r) === FOLDER && r.name === "Contents");
  const plist = contents && (await list(folderId(contents))).find((r) => kind(r) === FILE && r.name === "Info.plist");
  if (!plist) throw new UnsupportedError("The app has no Info.plist");
  const fork = readFork(plist.data, 88);
  if (!fork.size || fork.size > 4 * 1024 * 1024) throw new UnsupportedError("The app's Info.plist can't be read");
  return { name: app.name, plist: await read(fork, 0, fork.size) };
}
