# Running the store

## Knowing when something's wrong

- **Owner digest.** Every cron run (30 min) checks for:
  - paid orders not sent to Printful after 2 hours;
  - orders that failed, are on hold, or were cancelled by Printful;
  - Printful drafts older than a day;
  - production over 10 days;
  - webhook errors;
  - agent failures, or no agent run for 36 hours;
  - approvals waiting over 3 days;
  - missing Stripe, Printful or email configuration.

  If anything is wrong, `OWNER_EMAIL` gets one email. It comes again only when the problems change, or daily while they persist. This needs `RESEND_API_KEY`, `EMAIL_FROM` and `OWNER_EMAIL`. Without them it logs to the Worker console, which nobody reads.
- **The same list** is at `GET /api/admin/health` and in `/summary` as `health`, so the agent's daily check sees it too.
- **Uptime.** Point an external monitor (UptimeRobot, Better Stack, Cloudflare health checks) at `https://<store>/healthz`. It returns `{"ok":true}` when the Worker and database answer, and 503 when they don't. Monitor `/` as well, since the storefront can fail on its own.
- **Logs.** `npx wrangler tail` streams live Worker logs. Turn on Workers Logs (observability) in the dashboard to keep them.

## Backups and restore

- **Point-in-time (D1 Time Travel).** D1 keeps 30 days of history (7 on the free plan). To undo a bad change:
  ```bash
  npx wrangler d1 time-travel info shopa                                  # current bookmark
  npx wrangler d1 time-travel restore shopa --timestamp=2026-12-01T03:00:00Z
  ```
  A restore replaces the whole database. Orders paid after that time will be missing, so re-sync them from the Stripe dashboard.
- **Nightly copies.** `.github/workflows/backup.yml` exports D1 to the private R2 bucket `shopa-backups/d1/<date>.sql.gz`. To restore one into a fresh database:
  ```bash
  npx wrangler r2 object get shopa-backups/d1/2026-12-01.sql.gz --file b.sql.gz --remote && gunzip b.sql.gz
  npx wrangler d1 create shopa-restore && npx wrangler d1 execute shopa-restore --remote --file b.sql
  ```
  Check the restored data, then point `database_id` in `wrangler.toml` at it and deploy.
- **Media** (product images, print files) lives in R2 and is re-creatable from the source images. Turn on R2 object versioning if you edit files in place.
