# API

A running tracker describes its own API at `/api`, with examples that use its address and one of its apps.
In short:

| Address | What it gives |
|---|---|
| `/api/latest` | The newest release of every app |
| `/api/app/{id}/latest` | The newest release of one app |
| `/api/app/{id}/versions` | Every release of one app, newest first |
| `/api/app/{id}/heatmap` | Releases per day for one app |
| `/api/apps` | The apps being tracked |
| `/api/all-versions` | Every release of every app |
| `/api/stats` | Totals |
| `/api/suggestions` | Suggested apps and their votes |
| `/status.json` | Whether the checks are running |
| `/feed.xml`, `/app/{id}/feed.xml` | New releases as an Atom feed |

`{id}` is the short ID in the app's page address, or its package identifier. Letter case doesn't matter.
There are no keys, and browsers on other sites can read these addresses. Dates are ISO 8601 in UTC.

```bash
curl -fsS https://tracker.example.com/api/app/edge/latest | plutil -extract version raw -
```

`minimum_os`, `architectures`, `signed_by` and `team_id` are what the installer says about itself. They are empty when it
doesn't say. The signature isn't verified, so check it on the Mac with `pkgutil --check-signature`.
