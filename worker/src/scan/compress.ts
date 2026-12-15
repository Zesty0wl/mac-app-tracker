import { Buffer } from "node:buffer";
import { inflateRawSync, inflateSync } from "node:zlib";
import bzip from "seek-bzip";

const maxOutputLength = 64 * 1024 * 1024;
export const inflate = (b: Buffer): Buffer => inflateSync(b, { maxOutputLength });
export const inflateRaw = (b: Buffer): Buffer => inflateRawSync(b, { maxOutputLength });
export const bunzip = (b: Buffer): Buffer => Buffer.from(bzip.decode(b));
