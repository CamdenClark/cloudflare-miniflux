# Miniflux 2.3.6 HTTP parity

Run **142 upstream HTTP tests** (86 REST, 22 Fever and 34 Google Reader) against a disposable local Worker. They create and delete users, feeds and entries. Use an empty local D1 database with the bootstrap admin as its first user. Failed runs can leave data behind. Never use production bindings or credentials.

From the repository root, put these local-only values in `.dev.vars`:

```dotenv
ADMIN_USERNAME=admin
ADMIN_PASSWORD=testpassword
ALLOW_PRIVATE_NETWORKS=true
```

Run `npm ci && npm run migrate:local && npm run dev`. In another terminal on the same machine, with Python 3 and Go 1.26 available:

```sh
python3 parity/run
# Or select tests by Go name regex:
python3 parity/run --run '^(TestHealthcheckEndpoint|TestDiscoverSubscriptionsEndpoint)$'
```

The default target is `http://localhost:8787`; use `--port` to change the port. Exported admin variables override simple `KEY=value` lines in `.dev.vars`, then the defaults above apply. Go 1.21+ with automatic toolchain downloads also works. The first run needs network access to the Go module proxy and checksum database. No PostgreSQL or separate fixture server is required.

The Worker must be able to fetch ephemeral `http://127.0.0.1:<port>` URLs for the upstream HTML, RSS, PNG, article and pagination fixtures. **Never enable private network access in production.** If many tests fail at `CreateUser` or feed creation, check credentials, local migrations and loopback access first. A failed prerequisite leaves later assertions untested.

## What a pass means

The runner verifies the Go module checksum for [miniflux/v2 2.3.6](https://github.com/miniflux/v2/tree/a5ff7e7430ac37b1586fc1497ce640cf74ac258c) and stages a temporary Go module. It copies the REST test bodies, client and fixture code unchanged, extracts the model's unread constant, and replaces in-process server startup and database admin creation with the local URL and credentials. Upstream user creation and cleanup still run through HTTP. Tests run serially without result caching.

For Fever and Google Reader, the harness copies the test bodies and clients unchanged. The setup helpers use the Worker's `/v1/integrations` endpoint instead of the Go store and use the local origin for icon URL checks. Each result names the upstream test. Failures include Go diagnostics and source lines. Counts are top-level tests, not assertions or routes. Failures, skips, empty selections and incomplete unfiltered runs exit nonzero. A filtered run reports how many tests it omitted.

| Outside this suite | Why |
| --- | --- |
| 8 REST tests in `entry_query_integration_test.go` | Seed PostgreSQL directly and invoke internal handlers. HTTP pagination and entry tests still run. |
| UI, scheduled jobs, integrations, storage and unit suites | These HTTP tests do not run the upstream application internals or exercise browser flows. |

Passing this suite does not establish full Miniflux compatibility. For example, the version test checks nonempty metadata, not an exact release match.
