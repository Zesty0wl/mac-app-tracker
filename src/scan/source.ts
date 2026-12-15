import { Buffer } from "node:buffer";

// Some vendors' CDNs refuse unknown clients, so requests look like a Mac browser.
export const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const MAX_READ = 32 * 1024 * 1024;

/** The installer is something we can't read (unlike a network failure, retrying won't help). */
export class UnsupportedError extends Error {}

/** Random access to an installer, wherever it is. */
export interface Source {
  size: number;
  /** Bytes from start up to, but not including, end. */
  read(start: number, end: number): Promise<Buffer>;
}

export interface RemoteFile extends Source {
  /** Address after redirects. */
  actualUrl: string;
  etag: string | null;
  lastModified: string | null;
}

async function fetchRange(url: string, start: number, end: number): Promise<Response> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Range: `bytes=${start}-${end - 1}`, "Accept-Encoding": "identity" },
    cache: "no-store",
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status === 206) return res;
  await res.body?.cancel();
  if (res.status === 200) throw new UnsupportedError(`${new URL(res.url).host} doesn't support range requests`);
  throw new Error(`HTTP ${res.status} from ${new URL(res.url || url).host}`);
}

/** Opens a download without fetching it: one small range request gives the size, headers and final address. */
export async function openRemote(url: string): Promise<RemoteFile> {
  const res = await fetchRange(url, 0, 32);
  await res.arrayBuffer();
  const size = Number(res.headers.get("content-range")?.split("/")[1]);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("The server didn't report the file size");
  const actualUrl = res.url || url;
  return {
    size,
    actualUrl,
    etag: res.headers.get("etag"),
    lastModified: res.headers.get("last-modified"),
    async read(start, end) {
      end = Math.min(end, size);
      if (start < 0 || end <= start) throw new UnsupportedError("The installer's index points outside the file");
      if (end - start > MAX_READ) throw new UnsupportedError(`The installer needs a ${Math.round((end - start) / 1e6)} MB read`);
      const body = Buffer.from(await (await fetchRange(actualUrl, start, end)).arrayBuffer());
      if (body.length !== end - start) throw new Error("The server returned a short read");
      return body;
    },
  };
}
