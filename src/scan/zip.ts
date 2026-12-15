import { inflateRaw } from "./compress";
import { UnsupportedError, type Source } from "./source";
import { Buffer } from "node:buffer";

export interface AppBundle { name: string; plist: Buffer }

/** Finds the top-level .app in a zip from its central directory, and reads its Info.plist. */
export async function readZip(src: Source): Promise<AppBundle> {
  const tail = await src.read(Math.max(0, src.size - 66_000), src.size);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new UnsupportedError("The zip file has no directory");
  const size = tail.readUInt32LE(end + 12), start = tail.readUInt32LE(end + 16);
  if (start === 0xffffffff || size === 0xffffffff) throw new UnsupportedError("ZIP64 archives aren't supported");
  const dir = await src.read(start, start + size);
  for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50;) {
    const method = dir.readUInt16LE(p + 10), packed = dir.readUInt32LE(p + 20);
    const nameLen = dir.readUInt16LE(p + 28), skip = dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    const name = dir.toString("utf8", p + 46, p + 46 + nameLen);
    const app = name.match(/^(?:[^/]+\/)?([^/]+\.app)\/Contents\/Info\.plist$/);
    if (app && !name.startsWith("__MACOSX/")) {
      const at = dir.readUInt32LE(p + 42);
      const local = await src.read(at, at + 30);
      const data = at + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      const raw = await src.read(data, data + packed);
      if (method !== 0 && method !== 8) throw new UnsupportedError(`Unknown zip compression ${method}`);
      return { name: app[1]!, plist: method === 8 ? inflateRaw(raw) : raw };
    }
    p += 46 + nameLen + skip;
  }
  throw new UnsupportedError("No app found in the zip file");
}
