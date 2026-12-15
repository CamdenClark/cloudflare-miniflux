# Miniflux on Cloudflare Workers

This TypeScript port targets [Miniflux 2.3.6](https://github.com/miniflux/v2/tree/a5ff7e7430ac37b1586fc1497ce640cf74ac258c). One Worker serves the web reader, `/v1/`, Fever and Google Reader. D1 holds accounts, subscriptions, entries, reading state and sessions. Workflows fetch feeds in the background. No PostgreSQL or always-on server is needed.

## Run locally

Use Node 22.19+ and npm. Run `npm ci` and `npm run migrate:local`. Add two lines to an untracked `.dev.vars` using your own username and a strong password:

```dotenv
ADMIN_USERNAME=your-name
ADMIN_PASSWORD=replace-with-a-long-random-password
```

Run `npm run dev` and sign in at the URL Wrangler prints. The first login attempt for the configured username creates the admin and the **All** category in a fresh database. Changing these variables later does not reset a password or recreate a deleted account. Remove the bootstrap values after signing in.

Use **Feeds → Add feed** with an RSS, Atom, RDF, JSON Feed or website URL. You can also import OPML. The web reader uses an HttpOnly session. API clients can send HTTP Basic credentials or `X-Auth-Token` from **Settings → API Keys**. Copy the token when it appears, as only its SHA-256 digest is stored. Enable Fever or Google Reader in **Settings → Integrations** and use separate credentials for each.

## Verify

```sh
npm run check
npm test
npx wrangler deploy --dry-run
```

`npm test` runs with disposable local D1 databases. The Worker test bundles the entry point, logs in, subscribes to a changing HTTP fixture, opens an article, invokes the scheduled handler and verifies that a Workflow imported a new item without resetting the first item's read state.

For all **142 upstream HTTP tests**, follow [the parity instructions](parity/README.md) on a separate, disposable local database. `python3 parity/run` checks the Go module digest and runs 86 REST, 22 Fever and 34 Google Reader tests with their original assertions. The Go toolchain is only needed for that suite. Do not use `ALLOW_PRIVATE_NETWORKS=true` except for isolated local fixtures: it permits fetching private addresses.

## Deploy to your account

`wrangler.jsonc` targets the existing `camdenclark` deployment. Wrangler preserves dashboard variables on redeploy. For an upgrade, confirm the account with `npx wrangler whoami`, apply migrations and deploy without repeating admin setup.

1. For a new deployment, authenticate Wrangler and change `account_id` in `wrangler.jsonc` to your account ID **before running any remote commands**. Run `npx wrangler d1 create miniflux` and replace `database_id` with the returned ID. Keep the binding `DB`.
2. Run `npx wrangler d1 migrations apply miniflux --remote`. Back up any existing database before upgrading. This schema starts a new reader, not a PostgreSQL data migration.
3. Run `npm run deploy`. Wrangler registers `RefreshWorkflow` and both cron triggers. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` using `npx wrangler secret put ADMIN_USERNAME` and `npx wrangler secret put ADMIN_PASSWORD`. No account can sign in to a fresh database until both are set.
4. Check `/healthcheck` and sign in over HTTPS. Delete both bootstrap secrets with `npx wrangler secret delete` after confirming access. Protect login endpoints with rate limits and restrict access to D1: feed credentials and cookies must be retrievable to poll authenticated sources. Don't log URLs containing Fever keys.

Every five minutes the scheduler queues up to 100 due feeds. Disabled feeds and feeds with three consecutive failures require intervention. Normal polling uses HTTP validators and a 1–24 hour interval. A single manual refresh runs inline; bulk refreshes and OPML imports queue Workflows. Verify account CPU, subrequest, Workflow and D1 limits for large feeds before relying on the deployment.

**Retention:** At 03:17 UTC the Worker removes expired sessions, orphaned icons and up to 10,000 entries per status older than 60 days (read) or 180 days (unread), measured from ingestion. Starred and shared entries stay. The Worker saves removed hashes so refreshes cannot bring them back. Set `CLEANUP_ARCHIVE_READ_DAYS` or `CLEANUP_ARCHIVE_UNREAD_DAYS` to `"-1"` to keep that status indefinitely.

## Compatibility boundaries

- Eight upstream query tests require PostgreSQL and internal Go handlers. D1 tests exercise ownership, filters, ordering and pagination separately. Search uses substring matching, without PostgreSQL stemming and ranking.
- Local passwords use salted PBKDF2-SHA256. OAuth, auth proxy, WebAuthn, media proxying and upstream server administration flags are not implemented. Some localization, validation errors and redirects differ.
- The parser, sanitizer, article extraction and filter/rewrite rules are ports, not the entire Go reader. Site-specific rewrites, RSS-Bridge, transport overrides, adaptive frequency scheduling and exact malformed-feed handling differ. Literal private hosts and IPs are checked on redirects; DNS-level protection depends on the runtime.
- Save integrations support a webhook. Other third-party services and automatic new-entry notifications are not included. The upstream HTTP suite does not establish UI, parser or production-scale parity.

## Source and license

Apache-2.0, see [LICENSE](LICENSE). Portions copyright The Miniflux Authors. The Worker adapts the upstream schema, handlers, reader logic and tests. `src/web/vendor.mjs` packages the upstream templates, translations, JavaScript, stylesheets and icons with Worker-specific changes. To regenerate them, check out `miniflux/v2` at `a5ff7e7430ac37b1586fc1497ce640cf74ac258c` and run `node src/web/vendor.mjs /path/to/miniflux-v2`. The `/v1/version` release metadata describes that source revision; the runtime fields identify the port.
