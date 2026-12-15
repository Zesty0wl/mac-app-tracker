import { getMeta, log, now, setMeta } from "./db";
import { maintainMailbox } from "./mailbox";
import { getSettings } from "./settings";
import { deleteUnconfirmed, sendReminders } from "./subscribers";

/** Once a day. Each step is on its own, so one failing doesn't stop the others. */
export async function daily(env: Env): Promise<void> {
  const today = now().slice(0, 10), db = env.DB;
  if ((await getMeta(db, "last_daily")) === today) return;
  await setMeta(db, "last_daily", today);
  const settings = await getSettings(db);
  const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString().slice(0, -1);
  const steps: Record<string, () => Promise<unknown>> = {
    reminders: async () => {
      if (!settings.reminders_enabled) return;
      const sent = await sendReminders(env, settings.reminder_days);
      if (sent) await log(db, "INFO", "subscribers", `${sent} reminder(s) sent`);
    },
    cleanup: async () => {
      if (!settings.cleanup_enabled) return;
      const removed = await deleteUnconfirmed(db, settings.cleanup_days);
      if (removed) await log(db, "INFO", "subscribers", `${removed} unconfirmed address(es) removed after ${settings.cleanup_days} days`);
    },
    mailbox: async () => { if (settings.mailbox_enabled) await maintainMailbox(env, settings, false); },
    tidy: () => db.batch([
      db.prepare("DELETE FROM log WHERE at < ?").bind(ago(60)),
      db.prepare("DELETE FROM outbox WHERE created_at < ? AND status NOT IN ('queued', 'sending')").bind(ago(60)),
      db.prepare("DELETE FROM rate_limits WHERE expires_at < ?").bind(Math.floor(Date.now() / 1000)),
    ]),
  };
  for (const [name, step] of Object.entries(steps)) {
    try { await step(); } catch (e) { await log(db, "ERROR", name, e instanceof Error ? e.message : String(e)); }
  }
}
