import { setMeta } from "./db";

// Changed on the admin pages. Anything secret is a Worker secret instead.
const DEFAULTS = {
  approval_threshold: 10,
  suggestion_notify_email: "",
  cleanup_enabled: false,
  cleanup_days: 30,
  reminders_enabled: false,
  reminder_days: 3,
  mailbox_enabled: false,
  bounce_threshold: 2,
  clear_sent: false,
  permanent_delete: false,
};
export type Settings = typeof DEFAULTS;

export async function getSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare("SELECT key, value FROM meta WHERE key LIKE 'setting:%'").all<{ key: string; value: string }>();
  const stored = new Map(results.map((r) => [r.key.slice(8), r.value]));
  return Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => {
    const value = stored.get(key);
    if (value === undefined) return [key, fallback];
    return [key, typeof fallback === "number" ? Number(value) : typeof fallback === "boolean" ? value === "1" : value];
  })) as Settings;
}

/** Saves the named settings from a submitted form. A box that isn't ticked is missing from the form, which means off. */
export async function saveSettings(db: D1Database, names: Array<keyof Settings>, form: Record<string, unknown>): Promise<void> {
  for (const name of names) {
    const kind = typeof DEFAULTS[name], raw = String(form[name] ?? "").trim();
    const value = kind === "boolean" ? (raw ? "1" : "0") : kind === "number" ? String(Math.min(365, Math.max(1, Math.round(Number(raw)) || 1))) : raw;
    await setMeta(db, `setting:${name}`, value);
  }
}
