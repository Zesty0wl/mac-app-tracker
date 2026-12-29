# Mac Apps Version Tracker

Tracks new releases of Mac apps, for people who deploy them. It keeps each app's release history with download links,
sizes, SHA-256 checksums and the macOS version each one needs, emails subscribers when a new version appears, and offers the same data as a
[JSON API](API.md). It can track any app that publishes a PKG, ZIP or DMG.

See it running at [appledevicepolicy.tools/app-tracker](https://appledevicepolicy.tools/app-tracker).

It's a single Cloudflare Worker, with no server to look after. Once an hour it checks each app, reads the version out of
the installer without downloading all of it, and publishes the release. The checksum follows once the whole file has been
hashed. Subscribers get one email per check, covering every app they follow.

It needs the Workers Paid plan (for Queues and longer CPU time) and Node.js 22 or later.

## Set it up

```bash
git clone https://github.com/Zesty0wl/mac-app-tracker.git
cd mac-app-tracker
npm install
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create mac-app-tracker        # put the id it prints in wrangler.jsonc
npx wrangler queues create mac-app-tracker-scans
npx wrangler queues create mac-app-tracker-checksums
npx wrangler queues create mac-app-tracker-mail
```

Set `SITE_URL` in `wrangler.jsonc` to the address the tracker will have. It can include a path. Then:

```bash
npx wrangler d1 migrations apply mac-app-tracker --remote
npm run deploy
npx wrangler secret put ADMIN_TOKEN           # a long random string: openssl rand -hex 32
```

Sign in at `/admin` with that token, and add your first app. For more protection, put Cloudflare Access in front of
`/admin`.

If any app comes from GitHub releases, add a `GITHUB_TOKEN` secret too. A fine-grained token with read-only access to
public repositories is enough. GitHub refuses most requests from Workers without one.

## Email

`EMAIL_PROVIDER` starts as `none`: emails are written to the outbox, where the admin pages show them, and nothing is
sent. To send them, set `MAIL_FROM` and choose a provider:

| `EMAIL_PROVIDER` | Secrets | Notes |
|---|---|---|
| `cloudflare` | None | Uses [Cloudflare Email Service](https://developers.cloudflare.com/email-service/). See below. |
| `m365` | `M365_TENANT_ID`, `M365_CLIENT_ID`, `M365_CLIENT_SECRET` | An app registration with the `Mail.Send` application permission, limited to the sending mailbox. Mailbox maintenance also needs `Mail.ReadWrite`. |
| `resend` | `RESEND_API_KEY` | `MAIL_FROM` must use a domain verified with Resend. |

To send through Cloudflare, the domain in `MAIL_FROM` must use Cloudflare DNS. Uncomment `send_email` and the
`mail-events` queue in `wrangler.jsonc`, then:

```bash
npx wrangler email sending enable example.com
npx wrangler queues create mac-app-tracker-mail-events
npm run deploy
npx wrangler queues subscription create mac-app-tracker-mail-events --source email.sending \
  --events message.bounced,message.complained --domain example.com --zone-id YOUR_ZONE_ID
```

The last command tells the tracker about bounces and spam complaints. It stops emailing an address that doesn't exist,
bounces twice, or reports an email as spam. Cloudflare limits how many emails an account can send in a day. Any over the
limit wait in the outbox and go out later.

Emails have an unsubscribe link and one-click unsubscribe headers. Opening the link asks before it does anything, because
mail scanners open links too.

## Update it

```bash
git pull && npm install
npx wrangler d1 migrations apply mac-app-tracker --remote   # before deploying: new code can need new columns
npm run deploy
```

## Moving from the Docker version

Up to 1.4.0 the tracker was a Docker container. That version is no longer developed.

`scripts/import-docker.py` turns copies of its databases into SQL for the Worker: apps, release history,
suggestions, subscribers and every unsubscribe link already sent. Run it before the Worker has data of its own. The
instructions are at the top of the script.

## How it fits together

| Part | Job |
|---|---|
| Cron, hourly | Queues a scan of every app, and once a day the maintenance jobs |
| `scans` queue | Scans, link checks, announcements and daily maintenance |
| `checksums` queue | Hashes installers, one at a time: several at once can run out of memory |
| `mail` queue | Sends the outbox, one message at a time |
| D1 | Everything that's stored |

`src/scan` reads PKG, ZIP and DMG files over HTTP range requests. DMGs that use APFS can't be read.

## Work on it

```bash
npm test
npm run dev        # put ADMIN_TOKEN=anything in .dev.vars first
```

`POST /admin/run` with `Authorization: Bearer <ADMIN_TOKEN>` starts a scan. Add `?app=<id>` for one app, `?force=1` to
check every file again, or `?notify=1` to send what's due now.

## Licence

[MIT](LICENSE)
