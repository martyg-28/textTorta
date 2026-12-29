# TextTorta

Multi-tenant business messaging platform for agencies: contacts, screening, campaigns, a shared two-way
inbox, and a ledger of what messaging actually cost. This repository is the v0.6 rebuild; `legacy/` holds the
v0.5 Python pilot for reference only.

Design of record: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (sections marked "planned" are not built).
Plan: [`docs/ROADMAP.md`](docs/ROADMAP.md). Honest per-requirement status:
[`DEVELOPMENT_STATUS.md`](DEVELOPMENT_STATUS.md).

**Status.** Built: OIDC sign-in, sealed sessions, agency registration, invites and role enforcement on
PostgreSQL with row-level security, a JSON API, contacts (manual add, search) and a messaging core (number
ordering, two-way inbox, opt-out handling, outbox relayed by the worker, usage ledger). The Telnyx adapter is
implemented, not verified against the live API - blocked on account/API key and 10DLC brand/campaign approval. Not
built: contact upload, screening, campaigns, billing, invite email delivery. Hosting is implemented, not deployed: the default (Render + Neon +
Auth0, `render.yaml`) is container-tested but has not run on those services, and the AWS CDK alternative is
synthesised only; both are blocked on accounts (see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)).
Live messaging is off. The repository carries no release-ready product.

## Layout

```
apps/web            Next.js App Router (standalone build): pages, JSON API routes (health, ready, auth, me,
                    agencies, invites, session), proxy (security headers, CSRF origin check), instrumentation
apps/worker         Long-running Node process (outbox relay when a messaging provider is configured; no queues yet)
packages/core       Config validation, OIDC and session handling, database pools and tenancy (withTenant),
                    RBAC, domain services, logger, migration runner, test helpers
db/migrations       Numbered, forward-only SQL migrations
e2e                 Playwright tests, the test-only OIDC provider and the e2e stack
infra               Dockerfiles, AWS CDK app and deploy scripts (docs/DEPLOYMENT.md); not deployed
render.yaml         Render Blueprint for the default hosting (deployed by .github/workflows/deploy-render.yml)
legacy              v0.5 Python pilot, reference only
```

## Prerequisites

- Node.js 22 and npm 10
- PostgreSQL 16 reachable locally, with a role that has `CREATEDB` (integration tests create and drop
  throwaway databases) and `CREATEROLE` (the migrations create the `tt_app` and `tt_system` group roles and
  `db:provision-logins` creates their logins). The baseline migration installs `pgcrypto` and `pg_trgm`, which PostgreSQL treats as
  trusted extensions, so no superuser is needed.

## Local setup

Database URLs and their jobs:

| Variable              | Purpose                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL_ADMIN`  | Maintenance database (`/postgres`) on a role with `CREATEDB` and `CREATEROLE`. Used by `npm run db:create`, `npm run db:provision-logins` and by the integration tests, which create and drop throwaway `tt_test_*` databases. |
| `DATABASE_URL_OWNER`  | The application database (`/texttorta`), as its owner. The target of `npm run db:migrate`.                                                                                                                                     |
| `DATABASE_URL`        | Runtime connection for tenant-scoped work: a login that is a member of the `tt_app` group role (row-level security applies). Never the owner or `postgres`.                                                                    |
| `DATABASE_URL_SYSTEM` | Runtime connection for the enumerated cross-tenant functions: a login that is a member of `tt_system`. Never the owner or `postgres`.                                                                                          |

```
npm ci
cp .env.example .env     # defaults match the local dev role tt_owner/tt_owner on 127.0.0.1:5432
npm run db:create        # creates the database named in DATABASE_URL_OWNER (texttorta) if missing
npm run db:migrate       # applies db/migrations to it (also creates the NOLOGIN roles tt_app and tt_system)
npm run db:provision-logins   # creates/updates the login roles named in DATABASE_URL and DATABASE_URL_SYSTEM
```

`db:provision-logins` takes each login's name and password from those two URLs, makes the first a member of
`tt_app` and the second of `tt_system`, and is safe to re-run (it also rotates a changed password). The roles
are cluster-wide; the group roles are created by the migrations, the logins by this command. It refuses to
adopt an existing role that has other memberships, owns objects, has elevated attributes or is the admin
connection's own role. It sends passwords in `CREATE ROLE` / `ALTER ROLE`, which statement logging can capture:
use it for local development and CI only, never to create production logins. In every `TT_ENV`, creating the
database pools checks with the database that each login is an unprivileged member of exactly its group role
and owns nothing; a runtime URL with an empty user or a `user`, `password` or `host` query parameter is
rejected.

`db:create` and `db:migrate` read `.env` if present; variables already set in the environment win.
These command line tools refuse a database host that is not this machine (localhost, 127.0.0.0/8, ::1) while `TT_ENV` is unset,
unless the URL carries `sslmode=verify-full`; set `TT_ENV=development` or `test` explicitly for a remote development database.
Tests only need `DATABASE_URL_ADMIN` (for example `DATABASE_URL_ADMIN=postgres://... npm test`).
Migration files are read from `MIGRATIONS_DIR`, else `<cwd>/db/migrations`.

Run the web app. It needs the database variables, the sign-in variables (see below) and `TT_ENV`; the
variables in `.env` are loaded by `npm start` only.

```
npm run dev --workspace @texttorta/web      # development server (next dev)
# or a production build:
npm run build
npm start --workspace @texttorta/web        # reads ../../.env, PORT and HOSTNAME as usual
curl http://127.0.0.1:3000/api/health       # {"status":"ok"}
curl http://127.0.0.1:3000/api/ready        # 200 {"status":"ready"} once both pools and the role posture check pass
```

With `TT_ENV=production` every database URL must carry exactly one `sslmode=verify-full` and no white space or
control characters (add `sslrootcert` when the server certificate is not signed by a system CA; `verify-ca` is not
accepted), the issuer must be an Auth0 tenant, an Amazon Cognito user pool or on the host named in
`AUTH_ISSUER_CUSTOM_DOMAIN`, and the process refuses to start otherwise, listing every
problem it found.

`/api/health` is liveness: the container or orchestrator uses it to decide whether to restart the process; it has no
dependencies. `/api/ready` is readiness: the load balancer polls it to decide whether to send traffic (it answers 503
while the database is unusable and as soon as a shutdown drain begins), and the deployment gate uses it too. It is
unauthenticated and queries the database, so do not route it on the public listener.

**Deploy order.** Run `npm run db:migrate` BEFORE deploying new code. New code calls `system_revoke_sessions($1,$2)`
and `system_create_agency($1..$4)`, which only exist after migrations `0013` and `0014`; the previous release keeps
working on the new schema, so migrating first is always safe and deploying first is not.

### Trying sign-in locally

Sign-in needs an OIDC provider. Without a Cognito user pool, the only supported path is the test stack that the
end-to-end tests use: it starts a throwaway database, a **test-only** OIDC provider with seeded identities
(`e2e/support/users.ts`) and the production build, with `TT_ENV=test` and `TT_ALLOW_TEST_ISSUER=1`:

```
npm run build
set -a; . ./.env; set +a
E2E_WEB_PORT=3100 E2E_OIDC_PORT=4101 node --import tsx e2e/support/run-stack.ts   # then open http://127.0.0.1:3100
```

Warning: the test issuer accepts anyone who reaches it. It is for loopback use on a development machine only.
The application refuses the exemption for a non-loopback issuer and in `TT_ENV=production`; never set
`TT_ALLOW_TEST_ISSUER` on a real deployment. Press Ctrl+C to stop the stack and drop the throwaway database.

Run the worker (needs `TT_ENV`, `DATABASE_URL` and `DATABASE_URL_SYSTEM`):

```
TT_ENV=development DATABASE_URL=postgres://... DATABASE_URL_SYSTEM=postgres://... node apps/worker/dist/main.js
```

## Sign-in configuration

`apps/web` needs `AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_REDIRECT_URI`, `SESSION_SECRET` (at least 32 bytes, no
default) and `APP_BASE_URL`; `AUTH_CLIENT_SECRET`, `AUTH_LOGOUT_URL` (the provider's logout endpoint: Cognito's `/logout` or Auth0's `/v2/logout`),
`AUTH_ISSUER_CUSTOM_DOMAIN`,
`SESSION_SECRET_PREVIOUS` (key rotation) and `DB_CONNECTION_TIMEOUT_MS`, `DB_POOL_MAX`, `DB_POOL_MAX_SYSTEM` and `SEARCH_STATEMENT_TIMEOUT_MS` (milliseconds, default 2000) are optional. Generate the session secret
with `openssl rand -base64 48` (at least 32 bytes after decoding, or at least 43 characters; with at least 16
different characters and no short repeated pattern). A production build refuses any other issuer unless `TT_ENV=test`, `TT_ALLOW_TEST_ISSUER=1` and a
loopback issuer (the e2e stack only; it logs a warning at every start). Inviting never creates an account at the identity provider:
the invitee signs up with the pool's own email verification and then opens the invite link. See `.env.example`. The server reads real environment variables; `npm start` in `apps/web` also loads `../../.env` if
present. Invite emails are not sent: the invite link is shown once to the inviter. `npm run e2e` needs a prior
`npm run build` and the database variables; it starts its own throwaway database and test OIDC provider.

## Scripts

| Script                        | What it does                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `npm run format:check`        | Prettier check (`npm run format` rewrites)                                                                               |
| `npm run lint`                | ESLint flat config with typescript-eslint                                                                                |
| `npm run typecheck`           | `tsc` strict across all workspaces                                                                                       |
| `npm test`                    | Vitest unit and integration tests; integration needs `DATABASE_URL_ADMIN` and fails loudly without it                    |
| `npm run test:unit`           | Unit tests only                                                                                                          |
| `npm run test:integration`    | Integration tests only (real PostgreSQL)                                                                                 |
| `npm run test:build`          | Guard on the production build output (run after `npm run build`; fails when there is no build)                           |
| `npm run e2e`                 | Playwright end-to-end tests: real browser, production build, test OIDC provider (needs a built app and the DB variables) |
| `npm run build`               | Builds the web standalone output and the worker bundle                                                                   |
| `npm run db:create`           | Creates the database named in `DATABASE_URL_OWNER` if missing (via `DATABASE_URL_ADMIN`)                                 |
| `npm run db:migrate`          | Applies pending migrations to `DATABASE_URL_OWNER`                                                                       |
| `npm run db:provision-logins` | Creates or updates the `tt_app` / `tt_system` login roles from `DATABASE_URL` and `DATABASE_URL_SYSTEM`                  |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).
