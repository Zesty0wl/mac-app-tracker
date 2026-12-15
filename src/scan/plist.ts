import { Buffer } from "node:buffer";
import { UnsupportedError } from "./source";

export const decodeXml = (s: string): string =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_, d, h, n) =>
    n ? { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[n as "amp"]! : String.fromCodePoint(d ? Number(d) : parseInt(h, 16)));

/** The top-level string values of an Info.plist, XML or binary. */
export function plistStrings(b: Buffer): Record<string, string> {
  return b.subarray(0, 8).toString("latin1") === "bplist00" ? binary(b) : xml(b.toString("utf8"));
}

function xml(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  let depth = 0;
  let key: string | null = null;
  for (const m of s.matchAll(/<(dict|array)>|<\/(dict|array)>|<key>([^<]*)<\/key>|<string>([^<]*)<\/string>|<(?:true|false|integer|real|date|data|string)\b[^>]*>/g)) {
    if (m[1]) depth++;
    else if (m[2]) depth--;
    else if (depth !== 1) continue;
    else if (m[3] !== undefined) { key = decodeXml(m[3]); continue; }
    else if (m[4] !== undefined && key !== null) out[key] = decodeXml(m[4]);
    key = null;
  }
  return out;
}

function binary(b: Buffer): Record<string, string> {
  const t = b.length - 32;
  const offSize = b.readUInt8(t + 6), refSize = b.readUInt8(t + 7);
  const top = Number(b.readBigUInt64BE(t + 16)), table = Number(b.readBigUInt64BE(t + 24));
  const at = (ref: number) => b.readUIntBE(table + ref * offSize, offSize);
  const head = (pos: number): { kind: number; n: number; data: number } => {
    const marker = b.readUInt8(pos), low = marker & 15;
    if (low !== 15) return { kind: marker >> 4, n: low, data: pos + 1 };
    const w = 1 << (b.readUInt8(pos + 1) & 15);
    return { kind: marker >> 4, n: b.readUIntBE(pos + 2, w), data: pos + 2 + w };
  };
  const str = (ref: number): string | null => {
    const h = head(at(ref));
    if (h.kind === 5) return b.toString("latin1", h.data, h.data + h.n);
    if (h.kind === 6) return Buffer.from(b.subarray(h.data, h.data + h.n * 2)).swap16().toString("utf16le");
    return null;
  };
  const root = head(at(top));
  if (root.kind !== 13) throw new UnsupportedError("Info.plist isn't a dictionary");
  const out: Record<string, string> = {};
  for (let i = 0; i < root.n; i++) {
    const k = str(b.readUIntBE(root.data + i * refSize, refSize));
    const v = str(b.readUIntBE(root.data + (root.n + i) * refSize, refSize));
    if (k !== null && v !== null) out[k] = v;
  }
  return out;
}
