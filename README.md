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
packages/providers  Provider adapters (empty until M4)
db/migrations       Numbered SQL migrations
infra               AWS CDK app (placeholder until M7)
```

## Prerequisites

- Node.js 22 and npm 10
- PostgreSQL 16 reachable locally, with a role that has `CREATEDB` (integration tests create and drop
  throwaway databases). The baseline migration installs `pgcrypto` and `pg_trgm`, which PostgreSQL treats as
  trusted extensions, so no superuser is needed.

## Local setup

```
npm ci
cp .env.example .env        # adjust values; .env is git-ignored
export DATABASE_URL_OWNER=postgres://tt_owner:tt_owner@127.0.0.1:5432/postgres
npm run db:migrate          # applies db/migrations to the database named in DATABASE_URL_OWNER
```

`npm run db:migrate` reads `DATABASE_URL_OWNER` from the process environment (it does not load `.env`
itself; export it or use `node --env-file=.env`). Point it at the database you want to migrate.

Run the web app from a production build:

```
npm run build
PORT=3000 HOSTNAME=127.0.0.1 node apps/web/.next/standalone/apps/web/server.js
curl http://127.0.0.1:3000/api/health      # {"status":"ok"}
```

Run the worker (needs `TT_ENV` and `DATABASE_URL`):

```
TT_ENV=development DATABASE_URL=postgres://... node apps/worker/dist/main.js
```

## Scripts

| Script                     | What it does                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `npm run format:check`     | Prettier check (`npm run format` rewrites)                                                            |
| `npm run lint`             | ESLint flat config with typescript-eslint                                                             |
| `npm run typecheck`        | `tsc` strict across all workspaces                                                                    |
| `npm test`                 | Vitest unit and integration tests; integration needs `DATABASE_URL_OWNER` and fails loudly without it |
| `npm run test:unit`        | Unit tests only                                                                                       |
| `npm run test:integration` | Integration tests only (real PostgreSQL)                                                              |
| `npm run build`            | Builds the web standalone output and the worker bundle                                                |
| `npm run db:migrate`       | Applies pending migrations using `DATABASE_URL_OWNER`                                                 |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).
