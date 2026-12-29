# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Default hosting: Render + Neon + Auth0 (`render.yaml`, web and worker). The web image carries `/app/migrate.mjs` and
  `db/migrations`. A GitHub workflow (`.github/workflows/deploy-render.yml`) migrates with them and then calls the
  services' deploy hooks, so the database owner password is never on a running service. Container-tested; not run on
  those services (blocked on accounts). The AWS CDK app remains as an alternative.
- `DB_PASSWORD_ENCODING=plain` for the migration step (Neon refuses SCRAM verifiers; the default stays `scram`),
  `READY_LOCAL_ONLY=true` to answer `/api/ready` only to requests addressed to the instance, and
  `AUTH_ISSUER_CUSTOM_DOMAIN`.
- Migration `0034`: users are keyed by (issuer, subject). Users stored earlier take `AUTH_ISSUER` when the migration
  runs; when there are users and it is not set, the migration fails. The AWS migration task now receives it.
  `system_upsert_user` takes the issuer. For one release only, a three-argument version remains for the previous
  release to use during the deploy (it means the issuer configured at migration time; not created when none was).
  **A later migration removes it.**
- `DB_PASSWORD_ENCODING=plain` sends a password only when a login is created or its password rotated.
- Production accepts an Auth0 issuer. The log rule `cognito_required` is replaced by `loopback_issuer`,
  `issuer_form`, `issuer_not_allowed` and `domain_form`. Sign-out passes `returnTo` to Auth0's `/v2/logout`.
- **Changed for AWS:** the database URLs name a root certificate file only when `DB_CA_PATH` is set; the CDK tasks
  now set it to the bundled RDS authorities.
- Migration `0033`: the audit action prefixes `conversation.`, `suppression.`, `number.` and `messaging.` are
  reserved for database functions, like `contact.`.
- The web and worker task definitions carry `MESSAGING_PROVIDER` (`none`) and `LIVE_SENDING_ENABLED` (`false`);
  the Telnyx secret placeholders are injected only with `-c messagingProvider=telnyx`. Not deployed.
- Messaging log lines use the allowlisted fields (`provider_message_id`, `live_sending_enabled`, `claimed_count`,
  `sent_count`, `failed_count`).
- The landing page says the shared inbox and usage ledger are built and live sending is pending provider approval.
- Messaging core (migrations `0030` to `0032`; `0017` to `0029` are left for other work): agency phone numbers,
  conversations, messages, suppressions, transactional outbox relayed by the worker, usage ledger, all with forced
  row-level security; STOP/START/HELP handling; `/inbox` with live updates and `/numbers`; the messaging API and
  `POST /api/webhooks/telnyx`.
- REVOKE, OPT OUT, OPTOUT, OPT-OUT and STOP ALL opt out; the first STOP from a number the agency had already
  suppressed is confirmed; a START that lifts an opt-out sends a short confirmation (behind the live-send gate).
- A number still `ordering` receives messages (a STOP suppresses); nothing is sent from it.
- A delivery report that matches no message is asked for again only for 10 minutes, then ignored with a warning.
- The worker warns at startup with its `LIVE_SENDING_ENABLED`, which must equal the web app's; the inbox banner says
  held messages are not sent later.
- Fixed: `/inbox` scrolled sideways on a phone; a STOP arriving while a failed send was being requeued could roll
  that call back.
- Live-send gate, off by default: `LIVE_SENDING_ENABLED=true` and the agency's `sending_approved`; otherwise messages
  are stored as `held`.
- Telnyx adapter: implemented, not verified against the live API - blocked on account/API key and 10DLC
  brand/campaign approval. A sandbox provider for tests and development, refused when `TT_ENV=production`.
- The proxy's request body buffer is 320 KiB (was 32 KiB), for the 256 KiB webhook limit; other API routes still
  accept 16 KiB.
- Contact search fixes from review, before release. A query of 7 or more digits now searches name, company and email as
  well as phone numbers; a query of more than five words is accepted (the `too_many_terms` error is gone); runs of white
  space in stored values are one space, as in queries; the longest query is 200 characters instead of 100. A search page
  that is empty but has a next one says "Still searching…". A failed migration or login provisioning logs a fixed
  `failure_reason` (with the file name and `sqlstate` where there is one), and a configuration error logs which rule an
  invalid variable broke, for example `DATABASE_URL: invalid (sslmode)`.
- Two fixes to the contact search before release. A database connection that had read contacts (a listing) before its
  first search ran every search without its indexes (8 to 9 seconds at 200,000 contacts), because `tt_app` could not
  execute the functions the index expressions are written with; migration `0021` now grants that. On a table without
  planner statistics the substring probe used another index and read every agency's contacts; the substring index now has
  a predicate of its own (`contact_search_live`) and the probe cannot fall back to another plan. Also: the refusal of
  control and zero-width characters applies to contact requests only, so invite addresses and tokens are answered as
  before.
- Contacts (issue #8, M2a). Migrations `0017` and `0018`: the `contacts` table with forced row-level security and
  the `app_contact_create`, `app_contact_update` and `app_contact_delete` functions (owner and admin only, audited).
  The new `contact.write` permission. A US phone is normalised to E.164 in `packages/core/src/phone`. API:
  `GET` (listing: `cursor`, `limit`) and `POST /api/agencies/:agencyId/contacts`, `POST .../contacts/search` and `GET`, `PATCH`, `DELETE`
  `/contacts/:contactId`. The `/contacts` page searches, pages and, for owners and admins, adds, edits and deletes; the
  navigation links Team and Contacts. A contact has no consent and cannot be messaged. Search (migrations `0019` to `0023`) is the
  `SECURITY DEFINER` function `app_contact_search`: phone, name, company and email matches that START with the query are
  complete and served by btree indexes led by the agency; matches inside a word are best effort under a fixed budget of
  2,000 candidates from a per-agency key index, and the answer says `partial` when that was not everything. Case and
  accent folding in SQL, a keyset cursor, `query_too_short` under 2 characters. It is `POST .../contacts/search`, so what
  was typed never appears in a URL; `GET .../contacts` refuses `q`. Both answer `{ items, next_cursor, partial }`. Tested
  on 200,000 rows (worst query p95 about 45 ms locally, 200 ms asserted). `app_contact_create` takes a `source` from an allowlist. Phone numbers
  that cannot be recipients (N11, 555, premium, toll-free, non-geographic) are refused from one rules file shared by
  TypeScript and SQL; contact text refuses control, zero-width and noncharacter code points; `tt_app` cannot read a
  soft-deleted contact (see `docs/ARCHITECTURE.md` section 6).
- `texttorta/safe-log-calls`, a local ESLint rule (`tools/eslint`), and `npm run test:lint-rules`, run by the CI lint job.
- Infrastructure as code, implemented and synthesised, **not deployed** (blocked on an AWS account): AWS CDK
  stacks for staging and production (VPC, RDS PostgreSQL 16 with forced TLS, ECS Fargate, ALB with HTTPS, WAF,
  Cognito, Secrets Manager, S3, SQS with a dead-letter queue, IAM, logs, alarms), web and worker Dockerfiles, a
  one-off migration task, a manual deploy workflow using GitHub OIDC, `docs/DEPLOYMENT.md` and
  `docs/costs/infrastructure.md` (unverified estimates). A CI job runs the infrastructure tests, synthesis and
  image builds.
- Infrastructure review fixes (still not deployed): the migration roles have fixed names and `iam:PassRole` lists
  exactly them; web keep-alive (65 s) outlasts the load balancer's idle timeout; the deploy job may run 120
  minutes and fails, instead of skipping, for production from a branch other than `main`; the database KMS key is
  always retained; staging secrets have generated names and its import bucket is emptied on removal; auto scaling
  alone sets the web task count; in staging the AWS common WAF rules only count; the RDS certificate bundle is
  checked against a pinned SHA-256; the CI non-root check fails when the container does not run.
- Deferred (not done in the audit hardening round): hard shutdown deadline for stalled request bodies and queued
  connection waiters; refusing percent-encoded control characters in production database URLs; deploy-order text
  naming every migration (always run `npm run db:migrate` before deploying the code that ships with it).
- The 405 log lines go through the structured logger (same JSON shape, redaction and `LOG_LEVEL` handling as other
  lines) instead of `console.warn`, using a standalone `@texttorta/core/logger` entry point that imports neither
  the application nor the database layer.
- Log redaction no longer treats `/` as a phone separator, so slash dates with times, CIDR blocks and numeric paths
  are not masked; a dotted IPv4 address (with or without a `/prefix`) is left alone too. Phone numbers written with
  dashes, dots, spaces, brackets and the Unicode dash characters are still masked.
- The command line tools (`db:migrate`, `db:create`, `db:provision-logins`) refuse a database host that is not
  loopback while `TT_ENV` is unset, unless the URL passes the production TLS rule or `TT_ENV` is set explicitly to
  `development` or `test`.
- Request body limits are a per-path-prefix map (`apps/web/lib/body-limit.ts`, longest prefix wins, 16 KiB default
  for JSON API routes) read by both the proxy and `readJson`; no behaviour change for existing routes.
- The stale-build fingerprint hashes the files `git ls-files -co --exclude-standard` lists (tracked, and untracked but
  not ignored) under the hashed directories, so a new source file counts before `git add`; if git fails, one line
  says the fallback walk is in use.
- Clock-skew gate: `/api/ready` logs a warning (at most once a minute) from 30 s of difference between the database
  and web clocks and answers 503 only past 9 minutes, close to the 10-minute session allowance.
- Server-rendered pages are counted as in flight for their data access (`getViewer`, the team page reads, the
  invite lookup), so a SIGTERM during a render does not close the database pools between its queries.
- Readiness probes have a bound of their own: the probe's queries carry a client-side `query_timeout` equal to the
  readiness timeout and a probe flight older than twice that is abandoned, so a `select 1` on a black-holed
  connection no longer pins `/api/ready` at 503 for up to about 15 minutes. Both pools also get a client-side
  `query_timeout` (statement timeout + 10 s) and TCP keepalive.
- Sign-out kills a validly sealed cookie whose issue time is ahead of the database clock, without a sign-in loop
  (migration `0016`, forward-only): the cut-off is the later of the old cut-off, the database clock and the
  presented issue time capped at the database clock plus 10 minutes (NULL, NaN, infinite, negative or huge values
  are ignored), and new sessions are issued at the database clock or one millisecond past the cut-off
  (`system_session_issue_time_ms`). Caveat in `docs/ARCHITECTURE.md`.
- Release audit hardening (audit IDs in brackets). `GET /api/ready` checks both database pools and the role
  posture and answers 503 with `Retry-After` when the database is not usable (QA-04, P1-17). `DB_POOL_MAX` and
  `DB_POOL_MAX_SYSTEM` size the two pools (ARC-02). Every API route answers other methods with a JSON 405 and an
  `Allow` header, and `OPTIONS` with 204 (P1-11). Migrations `0013` and `0014` (forward-only). Dependabot for npm
  and GitHub Actions (QA-07). A build stamp makes `npm run e2e` refuse a stale build (P2-005).

- Release audit report (`docs/audits/2026-12-16-release-audit.md`) and 310 audit tests: property-based, API
  contract, concurrency and security attack tests, plus coverage and mutation tooling. No production code changed.
- New look for the signed-out landing page: flat yellow, a logo component, a drawn phone with a sample message and
  four steps. Fonts (Archivo, Silkscreen) are self-hosted through `next/font/local`; no third-party requests. The
  page says plainly that the features it describes are in development: a status line under the headline, a
  "How it will work - in development" label and a "Planned - in development" label on the costs section. Contact
  upload, screening, sending, the shared inbox and the usage ledger are not built; live messaging is off, and no
  price is stated ("Pricing is not set."). No other page is restyled.

- Quotas (migration `0008`): 50 pending invites per agency, 20 invites per user per hour, 5 agencies per user, as
  HTTP 429 (`quota_exceeded` at the time; since review round 4 `invite_pending_quota`, `invite_rate_quota` and
  `agency_quota`).
- Sign-out revokes the user's sessions everywhere (`users.sessions_valid_after`, migration `0010`); `AUTH_LOGOUT_URL`
  for the Cognito hosted-UI logout; `SESSION_SECRET_PREVIOUS` for rotation; `DB_CONNECTION_TIMEOUT_MS` and lock and
  statement timeouts on system calls (503 with `Retry-After`); the members API and team page show whether an email
  is verified (migration `0009` also keeps a verified email from being replaced by an unverified one); NUL bytes and
  lone surrogates in input give 400; `favicon.ico`.

- M1b: OIDC sign-in (authorization code, PKCE, state, nonce), sealed session cookies, CSRF Origin checks and
  security headers; JSON API for me, agencies, members, invites and role enforcement; pages `/`, `/onboarding`,
  `/team` and `/invite/[token]` with an agency switcher, sign-out and a live-messaging-disabled banner;
  test-only OIDC provider and Playwright e2e suite
  (`npm run e2e`) with a CI job. Invite email delivery is not implemented; the invite link is shown once.
- Agency names made only of invisible characters are rejected (migration `0006`), plus `system_get_user`
  (migration `0007`).

- M1a tenancy (database half): migrations `0002_roles` (NOLOGIN `tt_app` and `tt_system`, NOBYPASSRLS,
  race-safe across databases on one cluster), `0003_tenancy_tables` (`agencies`, `users`, `memberships`,
  `invites`, `audit_log` with ENABLE and FORCE row-level security, minimal grants, last-owner trigger) and
  `0004_system_functions` (SECURITY DEFINER functions for `tt_system`).
- `npm run db:provision-logins` and `DATABASE_URL_SYSTEM`.
- `packages/core`: app and system pools, `withTenant(agencyId, fn)` (transaction-local tenant context),
  typed `system` functions, tenant-scoped repositories, the RBAC permission matrix `can(role, action)` and
  the services `registerAgency`, `inviteMember`, `acceptInvite`, `changeRole`, `removeMember`.
- Integration tests that connect as real `tt_app` and `tt_system` logins; a catalog check that fails when a
  tenant table lacks forced RLS or a USING plus WITH CHECK policy.
- CI provisions the logins with non-superuser roles; `postgres` is used only to create `tt_owner`.

### Changed

- Logging (K2). A run-time allowlist now applies to every log line: unknown keys are dropped, invalid values become
  `"[dropped]"`, `dropped_fields` counts them, messages are scrubbed, cut at 7 digits or `@` and capped at 200 characters.
  `error_message` and `error_stack` are no longer log fields and `error_class` is a fixed set, never message text; `logError`
  adds the scrubbed message and stack only when `NODE_ENV` is not `production` and `TT_ENV` is development or test. The
  worker and migration entrypoints write only fixed messages and the error class (`logFailure`). New lint rules:
  `no-console`, `texttorta/no-raw-output`, and a `safe-log-calls` that also refuses aliases, destructuring, held loggers,
  bracket access, `.call`/`.apply`/`.bind` and fields that are not an object literal or `logFields(...)`. `errorFieldsFor`,
  `messageClass` and `redactValue` are removed.

- Logging (breaking for callers). `logger.info('message', { field })`: a literal message and allowlisted `LogFields`
  (`packages/core/src/logger/fields.ts`); `maskPhone` and `maskEmail` return branded types; `logError(logger, message,
error)` replaces passing an `Error`. The old pino argument order, printf formatting and free-form objects no longer
  compile. Every existing call was migrated, including the console lines of the edge proxy and the start-up check. The
  request log line now carries `error_name` and `error_kind` (`domain`, `database`, ...) instead of the error's class name
  in `error_kind`.

- Review round 6 fixes. Shutdown no longer closes the database pools at the signal: `/api/ready` goes 503, no new
  pools are built, and the pools close when the last in-flight request ends or after 10 s, so requests that need
  several queries finish. Sessions are skew-safe: the web app accepts an issue time up to 10 minutes ahead of its
  own clock (it was 60 s, so a database clock a minute ahead caused a sign-in loop) and migration `0015` makes the
  sign-out cut-off exactly the database clock (never in its future). `/api/ready` also reports 503 with a warning
  when the database and web clocks differ by more than 30 s, is single flight with a 1 s cache, and `Database.ping`
  shares one probe. Agency names are counted in characters after the database's normalisation (200 emoji are
  accepted, padding is trimmed first). Production requires exactly `sslmode=verify-full` (no `verify-ca`), judged
  with the client library's own parser, no white space or control characters in the URL, and the same for the
  owner, admin and provisioning URLs. Wrong-method 405 answers no longer need the app or the database. The build
  stamp covers `packages/core/package.json` and hashes git-tracked files only. README and ARCHITECTURE state the
  deploy order: migrate before deploying code. Migration `0015` (forward-only).

- Release audit hardening: agency name, slug and email limits and the email normaliser live in one module
  (`@texttorta/core/domain`) shared by the API, the services and the form (ARC-03, P1-18); statement timeouts and
  lost connections are 503 (`database_timeout`, `service_unavailable`) instead of 500 (ARC-04); startup reports
  every configuration problem at once (P1-16, P2-006); creating an agency twice within ten seconds without a
  chosen slug returns the first one (P2-007, migration `0014`); ESLint runs typed rules (QA-01); dead code was
  removed and `noUnusedLocals` is on (QA-02, P1-12); the pools close on SIGTERM and SIGINT (QA-06). Package version is
  `0.7.0-dev.0`, the next pre-release after the `v0.6.0` tag.

- Review round 3 (G1-G11). Breaking: inviting no longer creates an identity-provider account; the
  `IdentityProvider` port, the Cognito adapter, `packages/providers`, the AWS SDK dependency, `COGNITO_USER_POOL_ID`
  and `AWS_REGION` are removed, and the invite API no longer returns `identityProvider`. Invitees sign up
  themselves, then accept the link.
- Secure cookies are named `__Host-tt_session`, `__Host-tt_agency` and `__Host-tt_oidc_flow`; a request that
  repeats one of our cookie names is refused. Everyone is signed out once when this ships.
- A production build (`NODE_ENV=production`) refuses a non-Cognito issuer unless `TT_ENV=test` and
  `TT_ALLOW_TEST_ISSUER=1`, with a warning at every start.
- `SESSION_SECRET` must be at least 32 bytes decoded or 43 characters with 16 distinct ones; sessions that were
  sealed with a weaker secret stop working once it is replaced.
- ID tokens with several audiences need `azp` equal to the client id.
- `npm test` no longer includes the build-output guard; `npm run test:build` runs it after `npm run build` and fails
  when there is no build.

- `DATABASE_URL_SYSTEM` is now a required runtime variable (web and worker).
- Tenancy migrations 0002-0004 were revised in place (they have never been released; a database migrated
  from an earlier state of this branch must be recreated) and `0005_app_functions` was added.
- `withTenant(agencyId, fn)` is now `withTenant(agencyId, userId, fn)`; `withTenantNoActor(agencyId, fn)`
  is for read-only background work. `createDatabase` is async. `system.upsertUser` takes the provider's
  `emailVerified`. `findUnprotectedTenantTables` is replaced by `findRlsProblems`. The services no longer
  normalise email addresses: the database does.
- `changeRole` refuses a member changing their own role (`forbidden`).
- `withTenant` runs `BEGIN ISOLATION LEVEL READ COMMITTED` with lock (5 s), idle-in-transaction (30 s) and
  statement (30 s) timeouts, configurable per pool and per call. Serialization failures, deadlocks and lock
  timeouts are `RetryableError`; `withTenantRetry` retries the whole callback a bounded number of times with
  jittered backoff, and the services use it. `TenantClient` has a `role`.
- Service functions turn malformed ids into `DomainError('invalid_input')`; `revokeInvite` was added.

### Security

- Release audit hardening: the Next.js image optimizer is off (SEC-01); production refuses database URLs
  without `sslmode=verify-full` or `verify-ca` (P1-06, SEC-08); the test issuer exemption needs a loopback issuer
  (P1-05, SEC-05); sign-out cuts off sessions using the database clock, so a skewed web clock cannot keep a session
  alive (SEC-03, migration `0013`); the proxy matcher covers every path except `/_next/static` and `favicon.ico`
  (SEC-04); request bodies are cut off at 16 KiB while streaming (SEC-02, P2-001); phone redaction normalises
  Unicode (NFKC) first (P2-003); GitHub Actions and the CI `postgres` image are pinned by digest (QA-07, SEC-07).
  Known limit: a `TRACE` request is answered 500 by the Next.js runtime before application code runs; drop `TRACE`
  at the reverse proxy.
- Row-level security now verifies the actor: tenant policies pass only when `app.user_id` is an active
  member of `app.agency_id` (helper `internal_actor_access()`); the no-actor variant is the explicit marker
  `app.actor_kind = 'system'` and is read-only (separate FOR SELECT policies). A removed member, a member of
  another agency or an empty user id reads nothing. `withTenant` also refuses non-members (`forbidden`) and
  passes `client.role`.
- `agencies` is readable by `tt_app` column by column, so new columns are not readable by default.
- Runtime connection strings accept only `sslmode`, `sslrootcert`, `application_name` and `connect_timeout`
  (`options` and every other parameter are refused); the posture check also requires the tenant settings to
  be unset on a fresh connection and the group role to be inherited (`pg_has_role ... 'USAGE'`).
- `tt_app` can no longer escalate from SQL: it has read-only table privileges, and invites, role changes,
  removals, agency rename and audit appends are `app_*` definer functions that derive agency and actor from
  `app.agency_id` / `app.user_id`, serialise on the agency row, re-check the actor and enforce the owner/admin
  rules in SQL, writing their own audit row. Direct writes to `memberships`, `invites`, `agencies` and
  `audit_log` are revoked.
- Pending invites of a removed or demoted member are revoked by trigger; an admin cannot revoke or replace
  an owner invite.
- `users.email_verified` and one database-side `normalize_email()`; accepting an invite needs a verified
  email; non-ASCII addresses are refused.
- `users` is visible to `tt_app` only through an active membership.
- The last-owner check is correct under REPEATABLE READ and SERIALIZABLE.
- A `TenantClient` is unusable after its `withTenant` call returns, and `withTenant` cannot be nested.
- The runtime pools are vetted by asking the database (not by user name) when they are created, in every
  `TT_ENV`; connection strings with `user`/`password`/`host` overrides or no user are rejected.
- `db:provision-logins` refuses to adopt roles with other memberships, owned objects, elevated attributes, or
  the admin connection's own role.
- The RLS catalog check covers every table the runtime roles can reach, requires exact tenant policies and
  no PUBLIC policy or privilege.
- Definer functions pin `pg_temp` last in `search_path`; `TEMPORARY` is revoked from PUBLIC;
  `system_create_agency` validates its arguments with domain error codes.

### Fixed

- Contact search, tiered (migrations `0021` to `0023`). The search of the fix round below missed its budget on skewed
  data and was not bounded (up to 600 ms for a term in 100,000 rows; 50 concurrent broad searches over 6 s). It is
  replaced: exact and prefix matches are complete, substring matches are best effort within 2,000 candidates, and the
  response has `partial` instead of `truncated` (the notice reads "Showing the best matches. Narrow your search to see
  more."). Also: the flags come from the function's own columns, not from the first contact; indexes are built with
  `CREATE INDEX CONCURRENTLY` (the migration runner now runs a no-transaction file one `-- migrate:statement` part at a
  time) and the switch holds `ACCESS EXCLUSIVE` for about 0.1 s on 206,000 contacts, where `0020` rewrote the table for
  about 35 s; the generated search columns, the trigram index and two redundant btrees are dropped; the fold helpers are
  inlinable (no `SET` clause) and every prefix comparison and index is `COLLATE "C"`; `too_many_terms` counts distinct
  words; apostrophes are dropped by the fold, so "obrien" finds "O'Brien"; full-width digits are a phone search;
  `search_timeout` is only for the search statement and has no `Retry-After`; `dropped_fields` of a request line counts
  what `logFields` dropped (it reported 1); a log message is checked for `@` and 7 digits before it is cut to 200
  characters; the contacts routes answer other methods with the JSON 405. Breaking for API clients: `contacts`,
  `hasMore`, `nextCursor`, `truncated` become `items`, `next_cursor`, `partial`.

- Fix round (F1-F8). Migration `0020` (its search design is replaced by the entry above): the text search no longer ranks every match before the cap (the CI timing failure,
  214 ms for a term in every row): tiers are fetched in order and stop at the cap, by a trigram probe or a walk of the new
  recency index chosen from a sample of the newest rows; a new generated `search_key` column carries the trigram index;
  `search_doc` and the query fold NFKC and typographic apostrophes (existing rows are refolded by the migration); a malformed
  `app.user_id` or `app.agency_id` is `forbidden`, not a raw cast error; more than five words is `too_many_terms`. A search
  past its own 2 s statement timeout (`SEARCH_STATEMENT_TIMEOUT_MS`) is HTTP 503 `search_timeout` with `Retry-After`. The
  logger emits one `dropped_fields` per line and replaces a message that holds an `@` or 7 digits with `message_redacted`.
  `texttorta/no-console` and `texttorta/no-raw-output` also catch `globalThis.console`, aliases of `process` and
  `import { stdout } from 'node:process'`. New oracle test comparing the paged search with a brute-force query.
- Audit fix round (D1 to D9). With a database that accepts connections and never answers, `/api/ready` answers 503
  within its 2 s budget even on the first request (the application is built inside the budget), and an API route
  answers 503 `service_unavailable` with `Retry-After` instead of a 500; a failed start is not kept. The
  `readiness check failed` and `sign-in failed` log lines carry `request_id`. `DB_POOL_MAX`, `DB_POOL_MAX_SYSTEM`
  and `DB_CONNECTION_TIMEOUT_MS` accept plain decimal integers only (an empty, blank, padded, exponent or hex value
  is refused when the variable is set), and a whitespace-only required variable is reported as missing. Action pin
  comments in `.github/workflows/ci.yml` name the exact version (`# v4.4.0`). `system_revoke_sessions` is tested with
  NaN, infinite, huge and NULL arguments (migration `0015` already ignores the argument). A body over 16 KiB (a
  declared `Content-Length`, or a chunked body past Next.js's 32 KiB buffer) is a 413 `payload_too_large`, not a
  400; the slow-trickle limit is documented as a load balancer duty. Phone redaction also reads Arabic-Indic and
  Devanagari (any Unicode decimal) digits, U+2010 to U+2015, U+2212 and `/` as separators, and ignores zero-width
  characters.
- Landing page `?error=` handling: only the four known sign-in error codes produce a message. `__proto__`,
  `constructor`, `toString`, `hasOwnProperty` and repeated `?error=a&error=b` no longer return a 500 or an empty alert
  (own-property lookup instead of the prototype chain).
- Landing page layout: the two-column hero switches on a container width measured in `em`, so enlarged text falls
  back to the stacked layout instead of overlapping; the headline stays within its column; the phone's header line no
  longer wraps at 320 px.
- Review round 4 (H1-H6). A request path that cannot be percent-decoded (`/api/agencies/%zz`, `%ED%A0%80`,
  `/invite/%zz`, user and invite ids) is answered 400 by the proxy, with the security headers, instead of Next.js's
  bare 500; JSON body under `/api`, a plain page elsewhere, one structured log line.
- `SESSION_SECRET` and `SESSION_SECRET_PREVIOUS`: the entropy rules now apply to every encoding (16 different
  characters, 16 different byte values when it decodes to 32 bytes or more, no repetition of a unit of up to 16
  characters). Secrets such as `p` x 63 + `q`, `Passw0rd` x 6 or `0102` x 16 are refused.
- The test suite no longer alters the cluster-wide `tt_app` and `tt_system` roles or the shared test logins (a rare
  failure of `npm test` came from that); a failed harness start drops its throwaway database.
- The quotas have their own errors and messages: HTTP 429 `invite_pending_quota`, `invite_rate_quota` (with
  `Retry-After`) and `agency_quota` (migration `0012`) replace `quota_exceeded`.
- `package-lock.json` no longer lists `packages/providers` or `@aws-sdk`.
- The "test identity provider exemption" warning appears only for a non-Cognito issuer; every `/api` response, the
  health check included, is `Cache-Control: no-store`, and an unknown `/api` path is a JSON 404; agency names refuse
  (API) and lose (migration `0011`, `normalize_name()`) Unicode bidirectional control characters.

- `withTenant` no longer resolves after the database rolled the transaction back (COMMIT answered with
  ROLLBACK): it rejects with `TenantTransactionError`.
- The agency lock is `FOR NO KEY UPDATE` (and `FOR SHARE` for the shared form), so foreign-key inserts
  referencing an agency are not blocked by an uncommitted membership change.
- A dropped connection while a `withTenant` callback awaits non-database work no longer raises an uncaught
  exception; the client is discarded and the pool recovers.
- Whitespace-only agency names (tabs, newlines) are rejected and all whitespace is trimmed; a duplicate
  invite token hash is the domain error `token_taken`.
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

## [0.6.0] - 2026-12-12

Tag `v0.6.0` (M0 foundations, commit `af84d29`).

### Added

- M0 foundations: npm workspaces monorepo (`apps/web`, `apps/worker`, `packages/core`,
  `db/migrations`, `infra` placeholder).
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
