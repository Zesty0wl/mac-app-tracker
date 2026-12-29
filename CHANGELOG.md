# Changelog

Notable changes to the Mac Apps Version Tracker.

## [Unreleased]

### Changed
- The tracker now runs on Cloudflare Workers. It reads installers without
  downloading them whole, and needs no server. Subscribers get one email per
  check instead of one per app, changes to a subscription wait until they're
  confirmed, and opening an unsubscribe link asks before unsubscribing.

- The release list is new. It arrives complete in the page, loads nothing from
  other sites, and can be searched, sorted and used from a keyboard or a phone.
- Old `?app=` links lead to the app's own page.
- `/status` says whether the checks are working. The log is only on the admin
  pages, and so is the comparison with another tracker.
- `/status.json` has a new shape, without the log.
- Pages only run code from their own site, and from the analytics service if
  one is set.

### Added
- A page for each app at `/app/<id>`, with its current version, checksum,
  links, release history, a calendar of the last year and a script example.
- Atom feeds of all releases (`/feed.xml`) and of each app
  (`/app/<id>/feed.xml`).
- `/api/app/<id>/latest`, and a guide to the API at `/api`. The API accepts an
  app's short ID as well as its identifier, and can be called from other sites.
- What each installer says about itself: its type, the oldest macOS it installs
  on, the kinds of Mac, and who signed it. Run the database migrations before
  deploying this.
- `app_version` and `app_build` in the API: what the installed app calls its
  version, which can differ from the installer's.
- Apps can be followed through the update feed they use themselves
  (`RELEASES.json`).
- App pages warn when nothing new has been found for far longer than usual, and
  emails say when a release has a lower number than the last one.
- The admin overview lists apps that have gone unusually quiet, and each app can
  be checked by itself.
- With analytics set up: searches with how many apps they found, changed alert
  choices, and addresses that don't exist are recorded. No email addresses are.
- Dark mode.
- Release emails link to a page where subscribers can change their apps at once.
- App pages say when the hourly checks of that app keep failing.
- Email can be sent through Cloudflare Email Service, with no keys to set up.
  Bounces and spam complaints switch a subscriber off.
- `scripts/import-docker.py`, which moves the data over from a Docker install.
- A `LICENSE` file (MIT).

### Removed
- The Docker version. 1.4.0 was its last release, and no new images are
  published.

### Fixed
- A subscription is counted in analytics once it's accepted, not when the
  button is pressed.
- Ticking an app on the email form chooses it. Before, the boxes did nothing
  until "every app" was unticked.
- Addresses with an apostrophe can subscribe.
- The API gives suites the type `suite`, and no longer gives them the path of
  one of their apps.
- Times are shown in UTC. They were UTC before too, but shown as local time.
- An old release is no longer offered for download when its address now gives a
  newer version.
- GitHub downloads are recorded with an address that lasts. The signed ones
  stopped working within hours.
- Unsubscribe links in notification emails no longer stop working after 30
  days. Links now stay valid indefinitely, and links in previously sent
  emails are extended on startup.
- An unsubscribe link that was already used (a second click, a mailbox
  provider's one-click unsubscribe, or a link scanner opening it first) now
  confirms the unsubscribe instead of showing "Unsubscribe Failed".
- Each subscriber now reuses one unsubscribe link across notifications
  instead of a new database row being created for every email sent.

## [1.4.0] - 2026-10-09

### Changed
- Analytics now uses Quick Web Analytics instead of Plausible. Replace
  `PLAUSIBLE_DOMAIN` / `PLAUSIBLE_SCRIPT_URL` with `QWA_SITE` /
  `QWA_SCRIPT_URL`; the old variables are no longer read.

### Added
- Custom analytics events: App Selected, Copy (download URL or checksum),
  Subscribe, Subscription Confirmed, Unsubscribed, Resend Confirmation,
  App Suggested and Suggestion Upvote.

## [1.3.1] - 2026-08-11

### Fixed
- The analyzer no longer mistakes AppleDouble sidecar files (`._Foo.app`,
  emitted when a package is built on macOS with extended attributes) for
  real `.app` bundles. Bundle discovery now only considers directories, so
  flat packages whose payload ships alongside AppleDouble artifacts analyze
  correctly instead of failing with "No Info.plist found".

## [1.3.0] - 2026-08-04

### Added
- Prebuilt multi-arch Docker images (linux/amd64 + linux/arm64), published
  to GitHub Container Registry on every push to main as
  `ghcr.io/zesty0wl/mac-app-tracker` with `latest`, `<version>` and
  `sha-<short sha>` tags. README and DEPLOYMENT now document image-based
  deployment as the recommended path — no clone or build required.

### Fixed
- The Dockerfile no longer copies `.env` into the image, so local builds
  cannot bake secrets into a shareable image. Runtime configuration comes
  from docker-compose `env_file` (as before) and a new `.dockerignore`
  keeps secrets, databases and downloads out of the build context.

## [1.2.1] - 2026-08-04

### Changed
- Removed deployment-specific content so the repo stays cleanly reusable:
  the subscribe-success page no longer carries an instance-specific delivery
  notice (use `TEMPLATE_OVERRIDE_DIR` for content like that), a one-off
  operational script was dropped from `tools/`, and the GitHub API
  User-Agent and admin-panel example URL are now generic.
- Added `CLAUDE.md` with contributor guidance on keeping instance-specific
  content out of the repo.

## [1.2.0] - 2026-08-04

### Added
- Email notification to the admin when a new app suggestion is submitted.
  Recipient is the new `suggestion_notify_email` setting (Admin → Email
  Settings); leave blank to disable. Sends in the background so a mail
  failure never affects the public submission.
- Analyzer support for packages whose payload contains only an uninstaller
  `.app` (e.g. Global Secure Access): when no payload bundle carries the
  expected identifier, the PackageInfo package identifier is matched and
  stored instead, keeping identifier-keyed version lookups intact.
- M365 mailbox maintenance: bounce processing and Sent Items cleanup.
- Open Graph / Twitter social cards, favicon link tags and new project logo.

### Changed
- Subscription confirmation links now stay valid for 8 weeks (was 7 days),
  and confirmation/reminder emails include a one-click opt-out that also
  works for not-yet-confirmed recipients.
- The subscribe-success page gives clearer next steps, including checking
  spam/junk folders and marking the confirmation email "Not spam".
- Download-cache detection uses `actual_url` + `Content-Length` as the
  change signal for CDNs that serve no usable ETag/Last-Modified headers
  (Microsoft onecdn, download.msappproxy.net).

### Fixed
- The hourly URL validator no longer marks live downloads as
  `[download removed]` when a host rejects HEAD requests:
  `download.msappproxy.net` (Global Secure Access) answers 404 to HEAD while
  serving GET normally. A one-byte ranged GET now gets the final say before
  a URL is condemned.
- Email deliverability improvements: MIME sends via M365 Graph, one-click
  `List-Unsubscribe` headers, and From-name / Reply-To defaults.

## [1.1.0] - 2026-04-30

- App version shown above the footer (`VERSION` file plus git SHA).
- Earlier history not itemized.
