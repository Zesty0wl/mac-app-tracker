// Dates are stored in UTC without a time zone, so everything here says so before it does anything else.

const DAY = 86400_000;
export const date = (stored: string): Date => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(stored) ? stored : `${stored}Z`);
export const iso = (stored: string): string => `${date(stored).toISOString().slice(0, 19)}Z`;
export const day = (stored: string): string => date(stored).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const clock = (stored: string): string => `${iso(stored).slice(11, 16)} UTC`;

/** "3 days ago", counted in calendar days so it agrees with the date beside it. */
export function ago(stored: string, now = Date.now()): string {
  const then = date(stored).getTime(), days = Math.floor(now / DAY) - Math.floor(then / DAY);
  const many = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return many(days, "day");
  if (days < 60) return many(Math.floor(days / 7), "week");
  if (days < 730) return many(Math.floor(days / 30.4), "month");
  return many(Math.floor(days / 365), "year");
}
export function minutesAgo(stored: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - date(stored).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"} ago` : ago(stored, now);
}
export const daysSince = (stored: string, now = Date.now()): number => (now - date(stored).getTime()) / DAY;

/** Decimal units, as Finder shows them. */
export function size(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(bytes >= 1e8 ? 0 : 1)} MB`;
  return bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : `${bytes} bytes`;
}

/** The usual number of days between releases, or null when there are too few to say. */
export function cadence(dates: string[], now = Date.now()): number | null {
  const days = [...new Set(dates.filter((d) => daysSince(d, now) <= 365).map((d) => Math.floor(date(d).getTime() / DAY)))].sort((a, b) => a - b);
  if (days.length < 5) return null;
  const gaps = days.slice(1).map((d, i) => d - days[i]!).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)]!;
}

/** Nothing new for far longer than usual. The download may have moved: an old address keeps working and never fails. */
export const isQuiet = (dates: string[]): boolean => !!dates.length && Math.min(...dates.map((d) => daysSince(d))) > Math.max(90, 5 * (cadence(dates) ?? 0));

/** Whether a version number is lower than another. */
export function isLower(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => (v.match(/\d+/g) ?? []).map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}
