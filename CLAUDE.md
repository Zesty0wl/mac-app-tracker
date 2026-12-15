# CLAUDE.md

Guidance for AI assistants (and human contributors) working on this repo.

## What this repo is

A white-label, self-hostable tracker for macOS app versions, as one Cloudflare
Worker (TypeScript, Hono, D1 and Queues). It is published for reuse: anyone should be able to
clone it, set env vars, and run their own tracker. It is **not** a record of
any one deployment.

## Keep instance-specific content out

Never commit content that only makes sense for a particular deployment:

- Real domains, email addresses, tenant/subscription IDs, or credentials —
  including in examples, comments, and User-Agent strings. Use
  `example.com`-style placeholders.
- Incident- or time-specific copy in templates or emails (outage apologies,
  "we're currently being filtered as spam", etc.).
- One-off operational scripts ("resend the notification we missed last
  Tuesday"). `scripts/` is for generic, reusable tools only.
- Changelog entries describing instance state (which apps a deployment
  tracks, moderation decisions). The changelog records product changes.

## Where instance-specific things live instead

- **Runtime data** (tracked apps, releases, suggestions, subscribers): the D1
  database. Apps are managed on the admin pages, not in code.
- **Settings and branding**: `wrangler.jsonc` (gitignored). Document every new
  setting in `wrangler.example.jsonc`.
- **Secrets**: Worker secrets, and `.dev.vars` (gitignored) for local work.
- **Imported data**: `import/` (gitignored). It can hold subscribers' addresses.

## Conventions

- The version lives in `package.json` (semver); user-visible changes go in
  `CHANGELOG.md` under Added/Changed/Fixed/Removed.
- Emails must be restrained in design and HTML-escape user input. They go
  through the outbox and the mail queue, so a mail failure never breaks a
  user-facing request. One email per subscriber per check.
- Checksums run one at a time: several at once can run out of memory.
- Run `npm run typecheck` and `npm test` before committing.
