#!/usr/bin/env python3
"""Turns the Docker version's databases into SQL for the Worker's database.

    python3 scripts/import-docker.py <folder with the .db files> import/data.sql
    npx wrangler d1 execute mac-app-tracker --remote --file import/data.sql

Run it on copies of the databases, and before the Worker has any data of its own: rows keep their ids. The output holds
subscribers' addresses, so keep it out of git (import/ is ignored) and delete it afterwards. Settings and passwords
aren't included: set those up again on the Worker.

Every unsubscribe link in every email already sent keeps working.
"""
import json
import secrets
import sqlite3
import sys
from pathlib import Path

LIMIT = 90_000  # D1 takes statements up to 100 KB


def quote(value):
    if value is None:
        return "NULL"
    if isinstance(value, (int, float)):
        return str(int(value)) if isinstance(value, bool) else repr(value)
    return "'" + str(value).replace("'", "''") + "'"


def when(value):
    """SQLite's own timestamps have a space where the Worker expects a T, and the two don't sort together."""
    return value.replace(" ", "T", 1) if value else None


def insert(out, table, columns, rows):
    head, batch, size = f"INSERT INTO {table} ({', '.join(columns)}) VALUES\n", [], 0
    for row in rows:
        line = "(" + ", ".join(quote(v) for v in row) + ")"
        length = len(line.encode()) + 2
        if batch and size + length > LIMIT:
            out.write(head + ",\n".join(batch) + ";\n")
            batch, size = [], 0
        batch.append(line)
        size += length
    if batch:
        out.write(head + ",\n".join(batch) + ";\n")
    print(f"{table}: {len(rows)}")


def copy(out, db, source, target, columns, where=""):
    """columns maps each new column to an expression over the old table."""
    query = f"SELECT {', '.join(columns.values())} FROM {source} {where} ORDER BY 1"
    insert(out, target, list(columns), [tuple(r) for r in db.execute(query)])


def open_db(path):
    # Not read-only: SQLite can't open a copy of a database in WAL mode without creating its side files.
    db = sqlite3.connect(f"{path.resolve().as_uri()}?mode=rw", uri=True)
    db.row_factory = sqlite3.Row
    return db


def same(*names):
    return {n: n for n in names}


def main(folder, target):
    apps, people = open_db(folder / "microsoft_apps_versions.db"), open_db(folder / "subscriptions.db")
    with open(target, "w", encoding="utf-8") as out:
        text = lambda *names: {n: f"COALESCE({n}, '')" for n in names}
        copy(out, apps, "tracked_apps", "tracked_apps", {
            **same("id", "app_id", "name", "url", "identifier"), **text("description"), "type": "COALESCE(type, 'single')",
            "url_type": "COALESCE(url_type, 'direct')", "enabled": "COALESCE(enabled, 1)", **text("release_notes_url"), **same("created_at", "updated_at"),
        })
        # Nothing here is announced: these releases were, long ago.
        copy(out, apps, "versions", "versions", {
            "id": "id", "first_detected": "REPLACE(first_detected, ' ', 'T')", **same("download_url", "actual_url", "version", "size_bytes", "checksum_sha256"),
            **text("package_identifier"), **same("app_path", "bundle_id", "num_files", "install_kb", "last_modified", "etag"),
        }, "WHERE package_identifier NOT IN ('__manifest_cache__', '__last_check__')")  # the old version's own notes
        copy(out, apps, "components", "components", same("id", "version_id", "package_identifier", "version", "app_path", "bundle_id", "install_location", "num_files", "install_kb"),
             "WHERE version_id IN (SELECT id FROM versions)")
        copy(out, apps, "app_suggestions", "suggestions", {
            **same("id", "name"), **text("identifier", "download_url", "release_notes_url", "description", "submitter_email"), "status": "status",
            **text("admin_notes"), **same("created_at", "updated_at"), "alerted_at": "created_at",
        })
        copy(out, apps, "app_suggestion_votes", "suggestion_votes", {"suggestion_id": "suggestion_id", "voter": "voter_hash", "created_at": "created_at"},
             "WHERE suggestion_id IN (SELECT id FROM app_suggestions)")
        checked = apps.execute("SELECT REPLACE(MAX(first_detected), ' ', 'T') AS at FROM versions WHERE package_identifier = '__last_check__'").fetchone()
        if checked["at"]:
            insert(out, "meta", ["key", "value"], [("last_check", checked["at"])])
        # The salt keeps votes tied to the same visitors.
        salt = apps.execute("SELECT value FROM app_suggestion_config WHERE key = 'voter_salt'").fetchone()
        if salt:
            insert(out, "meta", ["key", "value"], [("voter_salt", salt["value"])])

        picks, tokens = {}, {"confirm": {}, "unsubscribe": {}}
        for r in people.execute("SELECT subscriber_id, app_id, subscribed FROM app_subscriptions ORDER BY id"):
            picks.setdefault(r["subscriber_id"], []).append(r)
        for r in people.execute("SELECT subscriber_id, token, token_type, expires_at, used, created_at FROM subscription_tokens ORDER BY id"):
            tokens[r["token_type"]].setdefault(r["subscriber_id"], []).append(r)
        subscribers, chosen, confirmations, old_tokens = [], [], [], []
        for s in people.execute("SELECT * FROM subscribers ORDER BY id"):
            who, mine = s["id"], picks.get(s["id"], [])
            wanted = [r["app_id"] for r in mine if r["subscribed"]]
            if mine and not wanted:
                print(f"  Check subscriber {who}: every app they picked is switched off, which would import as every app")
            mine_old = [r["token"] for r in tokens["unsubscribe"].get(who, [])]
            old_tokens += [(t, who) for t in mine_old]
            subscribers.append((
                who, s["email"].strip().lower(), int(bool(s["confirmed"])), int(bool(s["active"])), when(s["created_at"]), when(s["confirmed_at"]),
                when(s["last_notification"]), s["reminder_count"], when(s["last_reminder_at"]), s["bounce_count"], when(s["last_bounce_at"]), s["last_bounce_status"],
                secrets.token_urlsafe(32),
            ))
            # Someone who hasn't confirmed has only asked: their choice waits with the link they were sent.
            if s["confirmed"]:
                chosen += [(who, a) for a in wanted]
            for r in tokens["confirm"].get(who, []):
                # An unused link of someone who has confirmed or left is closed, so an old email can't change anything.
                closed = r["used"] or s["confirmed"] or not s["active"]
                confirmations.append((who, r["token"], json.dumps(wanted), when(r["created_at"]), when(r["expires_at"]), when(r["created_at"]) if closed else None))
        insert(out, "subscribers", ["id", "email", "confirmed", "active", "created_at", "confirmed_at", "last_notification", "reminder_count", "last_reminder_at",
                                    "bounce_count", "last_bounce_at", "last_bounce_status", "unsubscribe_token"], subscribers)
        insert(out, "subscriptions", ["subscriber_id", "app_id"], chosen)
        insert(out, "confirmations", ["subscriber_id", "token", "apps", "created_at", "expires_at", "used_at"], confirmations)
        insert(out, "old_unsubscribe_tokens", ["token", "subscriber_id"], old_tokens)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(Path(sys.argv[1]), Path(sys.argv[2]))
