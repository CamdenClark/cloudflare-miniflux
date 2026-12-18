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

## Follow a webpage

Try **Feeds → Add feed** with `https://typesafe.ai/blog`. If native discovery finds no feed on a public HTML page, choose **Preview with Workers AI**. Review up to five examples, then subscribe to import the selected articles. Only the latest preview per user works, for 15 minutes. The reader allows 10 previews per user per UTC day and 10 webpage subscriptions per user. It disables this option for credentials, cookies and deployments allowing private networks.

The existing RefreshWorkflow checks each subscribed page about every six hours. Manual refreshes respect the same interval. One check reads up to 1 MiB of static HTML and sends up to 40 same-origin link titles and paths (4,096 bytes plus a fixed prompt) to [Granite 4.0 H Micro](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/). The model can select only numbered links. It cannot supply URLs, markup or code. The reader uses the first-seen time and hashes normalized URLs, so title edits don't reset reading state. AI can miss posts, and JavaScript-only pages and off-site articles won't work.

Cloudflare's [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) includes 10,000 Neurons per account per day, shared with other Workers AI traffic, resetting at midnight UTC. At 1,542 and 10,158 Neurons per million input and output tokens, four checks of 1,500 input and 160 output tokens each cost about 16 Neurons per page per day. Input tokens vary by text; output is capped at 160. Previews cost one additional inference each. Live calls, including through a remote development binding, consume quota. Tests mock the model.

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

Every five minutes the scheduler queues up to 100 due, enabled feeds. Normal polling uses HTTP validators and a 1–24 hour interval. After consecutive failures, feeds retry after 1, 2, 4, 8 and 16 hours, then daily. Webpage feeds keep their six-hour interval. The reader flags enabled feeds as stale after three failures and clears the warning on success, including HTTP 304. A single manual refresh runs inline; bulk refreshes and OPML imports queue Workflows. Verify account CPU, subrequest, Workflow and D1 limits for large feeds before relying on the deployment.

Web and Google Reader logins share a limit of 10 attempts per minute per IP at each Cloudflare location. Basic authentication has a separate limit of 120 requests per minute. Sessions and API keys don't consume those limits.

**Retention:** At 03:17 UTC the Worker removes expired sessions, orphaned icons and up to 10,000 entries per status older than 60 days (read) or 180 days (unread), measured from ingestion. Starred and shared entries stay. The Worker saves removed hashes so refreshes cannot bring them back. Set `CLEANUP_ARCHIVE_READ_DAYS` or `CLEANUP_ARCHIVE_UNREAD_DAYS` to `"-1"` to keep that status indefinitely.

## Compatibility boundaries

- Eight upstream query tests require PostgreSQL and internal Go handlers. D1 tests exercise ownership, filters, ordering and pagination separately. Search uses substring matching, without PostgreSQL stemming and ranking.
- Local passwords use salted PBKDF2-SHA256. OAuth, auth proxy, WebAuthn, media proxying and upstream server administration flags are not implemented. Some localization, validation errors and redirects differ.
- The parser, sanitizer, article extraction and filter/rewrite rules are ports, not the entire Go reader. Site-specific rewrites, RSS-Bridge, transport overrides, adaptive frequency scheduling and exact malformed-feed handling differ. Literal private hosts and IPs are checked on redirects; DNS-level protection depends on the runtime.
- Save integrations support a webhook. Other third-party services and automatic new-entry notifications are not included. The upstream HTTP suite does not establish UI, parser or production-scale parity.

## Source and license

Apache-2.0, see [LICENSE](LICENSE). Portions copyright The Miniflux Authors. The Worker adapts the upstream schema, handlers, reader logic and tests. `src/web/vendor.mjs` packages the upstream templates, translations, JavaScript, stylesheets and icons with Worker-specific changes. To regenerate them, check out `miniflux/v2` at `a5ff7e7430ac37b1586fc1497ce640cf74ac258c` and run `node src/web/vendor.mjs /path/to/miniflux-v2`. The `/v1/version` release metadata describes that source revision; the runtime fields identify the port.
