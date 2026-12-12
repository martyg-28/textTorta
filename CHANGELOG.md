# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- M0 foundations: npm workspaces monorepo (`apps/web`, `apps/worker`, `packages/core`,
  `packages/providers`, `db/migrations`, `infra` placeholder).
- Tooling: strict TypeScript, ESLint flat config, Prettier, Vitest (unit and integration projects).
- `packages/core`: zod environment validation, JSON-lines logger with phone-number redaction, and a
  checksummed, advisory-locked SQL migration runner (`npm run db:migrate`) with baseline migration
  `0001_baseline.sql` (`pgcrypto`, `pg_trgm`).
- Integration test helper that creates and drops a throwaway PostgreSQL database.
- `apps/web`: Next.js standalone build with a home page and `GET /api/health`.
- `apps/worker`: entrypoint that loads config, logs a start line, and exits cleanly on SIGTERM.
- GitHub Actions CI: format, lint, typecheck, tests with a `postgres:16` service, build,
  `npm audit`, and gitleaks.
- Project documents: README, CONTRIBUTING, DEVELOPMENT_STATUS, docs/ROADMAP.

### Fixed

- Logger redaction now covers Error message, stack and cause, child bindings, numeric values under
  phone keys, printf-style arguments, URL-encoded and prefixed numbers, and body-like keys at any depth;
  ISO timestamps, epoch milliseconds and Dates pass through untouched. Documented as best-effort.
- Database configuration split into `DATABASE_URL_ADMIN` (create/drop databases; tests and
  `npm run db:create`), `DATABASE_URL_OWNER` (migration target, the application database) and
  `DATABASE_URL` (runtime). Added `npm run db:create`.
- `DATABASE_URL` and the other database URLs must include a host and a database name.
- Migration runner: rejects pending migrations numbered below the highest applied version and
  name mismatches on applied ones; a failing ROLLBACK no longer masks the original error; bounded
  advisory-lock wait and per-migration `lock_timeout`; `-- migrate:no-transaction` directive;
  `public.schema_migrations`; migrations directory from an argument, `MIGRATIONS_DIR` or
  `<cwd>/db/migrations`; `.gitattributes` forces LF in `.sql` files.
- Test helper: cleanup continues past a failed drop and reports all failures; stale `tt_test_*`
  databases older than one hour are swept before the integration project runs.
- Worker: `pg`, `pino` and `zod` declared as dependencies; explicit shutdown with a timeout; automated
  process test for SIGTERM and for missing config. Logger writes to stdout synchronously.
- CI: the test job creates a non-superuser `tt_owner` (CREATEDB, CREATEROLE) and runs `db:create` and
  `db:migrate`; timeouts on every job; `cancel-in-progress` only for pull requests; gitleaks job
  permissions.
