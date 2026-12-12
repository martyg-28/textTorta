# TextTorta

Multi-tenant business messaging platform for agencies: contacts, screening, campaigns, a shared two-way
inbox, and a ledger of what messaging actually cost. This repository is the v0.6 rebuild; `legacy/` holds the
v0.5 Python pilot for reference only.

Design of record: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Plan: [`docs/ROADMAP.md`](docs/ROADMAP.md).
Honest per-requirement status: [`DEVELOPMENT_STATUS.md`](DEVELOPMENT_STATUS.md). Current state: milestone M0
(foundations only). No product feature is implemented yet.

## Layout

```
apps/web            Next.js App Router (standalone build); GET /api/health
apps/worker         Long-running Node process (config, logging, clean SIGTERM; no queues yet)
packages/core       Config validation, logger, migration runner, test helpers
db/migrations       Numbered SQL migrations
infra               AWS CDK app (placeholder until M7)
```

## Prerequisites

- Node.js 22 and npm 10
- PostgreSQL 16 reachable locally, with a role that has `CREATEDB` (integration tests create and drop
  throwaway databases). The baseline migration installs `pgcrypto` and `pg_trgm`, which PostgreSQL treats as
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
Tests only need `DATABASE_URL_ADMIN` (for example `DATABASE_URL_ADMIN=postgres://... npm test`).
Migration files are read from `MIGRATIONS_DIR`, else `<cwd>/db/migrations`.

Run the web app from a production build:

```
npm run build
PORT=3000 HOSTNAME=127.0.0.1 node apps/web/.next/standalone/apps/web/server.js
curl http://127.0.0.1:3000/api/health      # {"status":"ok"}
```

Run the worker (needs `TT_ENV`, `DATABASE_URL` and `DATABASE_URL_SYSTEM`):

```
TT_ENV=development DATABASE_URL=postgres://... DATABASE_URL_SYSTEM=postgres://... node apps/worker/dist/main.js
```

## Sign-in configuration

`apps/web` needs `AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_REDIRECT_URI`, `SESSION_SECRET` (at least 32 bytes, no
default) and `APP_BASE_URL`; `AUTH_CLIENT_SECRET`, `AUTH_LOGOUT_URL` (the Cognito hosted-UI logout endpoint),
`SESSION_SECRET_PREVIOUS` (key rotation) and `DB_CONNECTION_TIMEOUT_MS` and `SEARCH_STATEMENT_TIMEOUT_MS` (milliseconds, default 2000) are optional. Generate the session secret
with `openssl rand -base64 48` (at least 32 bytes after decoding, or at least 43 characters; with at least 16
different characters and no short repeated pattern). A production build refuses a non-Cognito issuer unless `TT_ENV=test` and `TT_ALLOW_TEST_ISSUER=1`
(the e2e stack only; it logs a warning at every start). Inviting never creates an account at the identity provider:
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
