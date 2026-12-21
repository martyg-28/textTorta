# TextTorta architecture

Status: design of record for the v0.6+ rebuild. Update this file in the same PR as any change that contradicts it.

**Built or planned.** Sections 4 (tenancy), 5 (identity and access) and the parts of 13 that say so are built and
tested; see `DEVELOPMENT_STATUS.md` for the evidence. Sections 6 to 12 and the worker parts of sections 2 and 13
describe the intended design of parts that **do not exist yet**; each heading says
"planned". Read them as a plan, not as a description of the code.

## 1. Scope and non-goals

TextTorta is a multi-tenant business messaging platform for agencies: contacts, screening, campaigns,
a shared two-way inbox, and a ledger of what messaging actually cost.

Not in scope: hiding the nature of a campaign from a carrier or provider, rotating numbers to evade
filtering, or sending while a provider has not approved the registered use case.

## 2. Repository layout

```
apps/web          Next.js (App Router): UI and HTTP API route handlers
apps/worker       Long-running Node process. Today a stub (config, logging, clean SIGTERM); SQS consumers and scheduled jobs are planned
packages/core     Domain logic, data access, migrations runner (no framework imports)
db/migrations     Numbered SQL files: the only way schema changes (forward-only, see 'Migration policy' in section 13)
infra             AWS CDK app (TypeScript), Dockerfiles, deploy scripts. Synthesised and tested, never deployed
legacy            v0.5 Python pilot, reference only, removed once policy tests are ported
docs              Architecture, roadmap, audit reports. Deployment guide and infrastructure cost estimate; telecom costs and runbooks are planned
```

`packages/core` must not import from `apps/*`. Provider adapters (SMS, number lookup, registration) will live in
`packages/providers` when milestone M4 adds them; none exists yet.

## 3. Runtime topology (AWS) (infrastructure implemented and synthesised, not deployed)

The code is in `infra/`, the procedure in `docs/DEPLOYMENT.md`. Items below that depend on application features
(queue consumers, imports, sending) are still planned.

- ALB (HTTPS only, HTTP redirects) with WAF -> ECS Fargate service `web` (Next.js standalone build).
- ECS Fargate service `worker`. Built: one SQS `jobs` queue with a DLQ. Planned: consumers, and separate
  `import`, `send` and `webhook` queues when they exist.
- RDS PostgreSQL 16 in isolated subnets, `rds.force_ssl=1`, `sslmode=verify-full`. Both services connect directly.
- Cognito user pool (public client with PKCE). S3 bucket for imports, private and encrypted. Planned: an
  `evidence` bucket (consent artefacts).
- Secrets Manager for database passwords, the session secret and a provider-key placeholder. CloudWatch logs and
  alarms.

Lambda is not used: CSV imports can exceed 15 minutes and Lambda-to-RDS needs a proxy; one worker
service with one pool is simpler and satisfies the "Lambda or ECS" requirement.

## 4. Tenancy and data isolation

- Every tenant table has `agency_id uuid not null` and `FORCE ROW LEVEL SECURITY`. A row is visible to
  `tt_app` only when `agency_id` equals `app.agency_id` **and** `app.user_id` is an active member of that
  agency (or the explicit system-actor marker is set, read-only); see "Actor-verified policies" below.
- Three database roles:
  - `tt_owner`: owns tables, runs migrations. Never used by the application at runtime.
  - `tt_app`: runtime role for tenant-scoped work. No BYPASSRLS. All access goes through
    `withTenant(agencyId, userId, fn)`, which opens a transaction, sets `app.agency_id`, `app.user_id` and
    `app.actor_kind` with `set_config(..., true)`, and verifies the user is an active member. With no
    context set, policies match no rows.
  - `tt_system`: runtime role for the enumerated cross-tenant operations only (resolve inbound number to
    agency, claim outbox rows, DNC snapshot loads, membership lookup at login). Access is granted through
    `SECURITY DEFINER` functions, not table access.
- The application also filters by agency in every query. RLS is the backstop, not the only control.
- Implementation notes (M1a):
  - The agency half of every policy is `agency_id = nullif(current_setting('app.agency_id', true), '')::uuid`.
    After a transaction-local `set_config` ends, the setting reads as `''`, not NULL; the `nullif` makes
    that match no rows instead of raising a cast error. `agencies` is keyed on `id`.
  - **Actor-verified policies.** The agency id alone is not an identity: a removed member with a live
    session, or a member of agency B, could set agency A's id and read it. Each tenant table therefore has
    two policies for `tt_app` (migration 0003), both calling the helper `internal_actor_access()`:
    `tenant_isolation FOR ALL` passes only when the helper returns `'member'` (`app.user_id` is an
    **active** member of `app.agency_id`), for `USING` and `WITH CHECK`; `tenant_system_read FOR SELECT`
    passes when it returns `'system'`. Permissive policies OR together, so SELECT admits a member or the
    system actor, and INSERT, UPDATE and DELETE admit a member only: the system actor can write nothing,
    even if a careless grant ever gave `tt_app` a write privilege. `users` follows the same split on top of
    its active-membership subquery. The helper is `STABLE SECURITY DEFINER` with a pinned `search_path`,
    takes no arguments (it reads only the caller's own settings), and does one primary-key lookup on
    `memberships (agency_id, user_id)`; being definer-owned it reads `memberships` under `owner_access`, so
    the lookup is not itself subject to the `memberships` policy (no recursion). Policies call it as an
    uncorrelated sub-select (`(SELECT internal_actor_access())`), which PostgreSQL runs once per query as
    an InitPlan, not once per row. `tt_app` needs `EXECUTE` on it because policies run with the querying
    role's privileges; it returns only the answer for the caller's own settings.
  - **The explicit system actor.** `withTenantNoActor` sets `app.user_id = ''` and
    `app.actor_kind = 'system'`. The marker, not the empty user id, is what grants read access: an empty or
    missing user id **without** the marker (a bug that loses the user id) sees nothing. The `app_*`
    functions refuse the system actor (and any empty user), so it cannot write through them either.
    Nothing uses it on behalf of a person.
  - **Verified in `withTenant`.** Inside the transaction `withTenant` reads the user's membership (through
    the policies, so it only returns a row for an active member) and throws `DomainError('forbidden')`
    otherwise, without running the callback. The resolved role is passed as `client.role`, so services do
    not re-derive it; it is the first line of defence only, because the `app_*` functions re-check the
    actor under the agency lock on every write.
  - **Writes go through functions, not grants.** `tt_app` has `SELECT` only on the tenancy tables (never
    `invites.token_hash`, never `users.auth_subject`). Invites, role changes, removals, agency rename and
    audit appends are `app_*` `SECURITY DEFINER` functions (migration 0005) that take the agency and the
    actor from `app.agency_id` / `app.user_id`, never from arguments; lock the agency row (`FOR NO KEY
    UPDATE`, see "Agency lock" below, then bump `agencies.change_seq`) so every membership and invite change in one agency is serialised and
    a REPEATABLE READ / SERIALIZABLE transaction on a stale snapshot fails with `40001` instead of
    deciding wrongly; re-read the actor as an active member after the lock; enforce the rules in SQL (only
    owner/admin invite, change roles or remove; an admin cannot create owner invites, promote anyone to
    owner, change or remove an owner, or change their own role; nobody acts on a member of another agency;
    removed members can do nothing); and write their own audit row. `app_audit_append` does the same for
    other actions and reserves the `member.`, `invite.`, `agency.`, `system.` and `auth.` prefixes. The
    TypeScript `can()` check stays in front as the first line of defence. Residual risk: the two settings
    are session variables set by trusted server code, so code that can run arbitrary SQL as `tt_app` could
    also call `set_config`; the application must never expose raw SQL to users.
  - **Agency lock.** `internal_lock_agency` takes `FOR NO KEY UPDATE` on the agency row, not `FOR UPDATE`.
    Every insert into a table with a foreign key to `agencies` takes `FOR KEY SHARE` on that row, and `FOR
    UPDATE` conflicts with it: an uncommitted membership change would block, and could deadlock with, every
    such insert for the agency, for example a 200,000-row contact import. `FOR NO KEY UPDATE` conflicts
    with itself, `FOR SHARE` and `FOR UPDATE` but not with `FOR KEY SHARE`, so managers stay strictly
    serialised while foreign-key inserts flow. The `change_seq` bump updates a column in no unique index,
    which PostgreSQL also takes as `NO KEY UPDATE`; never update `agencies.id` or `slug` (columns of unique
    indexes) in these paths. The shared form used by `app_audit_append` is `FOR SHARE` (it must still wait
    for managers, which `FOR KEY SHARE` no longer would; `FOR SHARE` is compatible with `FOR KEY SHARE`, so
    it does not block foreign-key inserts either). A per-agency advisory lock was the alternative; the row
    lock was kept because its update also yields the `40001` that protects REPEATABLE READ and SERIALIZABLE.
    Proven by "F2: the agency lock does not block foreign-key inserts" and the last-owner tests at all
    three isolation levels.
  - **Transaction semantics.** `withTenant` runs `BEGIN ISOLATION LEVEL READ COMMITTED` and sets, with
    transaction-local `set_config`, `lock_timeout` (default 5 s), `idle_in_transaction_session_timeout`
    (30 s) and `statement_timeout` (30 s). All three can be set per pool (`createDatabase` options) and
    overridden per call for long jobs (`0` disables one); the idle timeout means a callback that waits
    longer than it on non-database work loses its connection. `COMMIT` is checked: PostgreSQL answers
    `COMMIT` of an aborted transaction with the tag `ROLLBACK` and no error (a callback that swallowed a
    failed statement, or an un-awaited query that failed), so `withTenant` rejects with
    `TenantTransactionError` unless the tag is `COMMIT`. A callback that wants to swallow an error must use
    a savepoint.
  - **Retry.** SQLSTATE `40001`, `40P01` and `55P03` become `RetryableError` (a `DomainError` with code
    `serialization_failure`, `deadlock_detected` or `lock_timeout`). `withTenantRetry` runs the whole
    callback again in a new transaction on a `RetryableError`, at most `maxAttempts` (default 3) times, with
    full-jitter exponential backoff (`baseDelayMs` 25, `maxDelayMs` 500), and rethrows the last error;
    nothing else is retried. Callbacks must be safe to run more than once (their effects live in the
    transaction). The services use it.
  - **Dropped connections.** pg-pool removes its `error` listener while a client is checked out, so
    `withTenant` attaches its own for the checkout, remembers the failure, skips `ROLLBACK` on a dead
    connection, rejects instead of committing, removes the listener and releases the client with the error
    so the pool discards it.
  - `agencies` is readable by `tt_app` column by column (`GRANT SELECT (id, name, slug,
    live_sending_enabled, change_seq, created_at)`), so a column added later (a credential, a provider
    key) is unreadable until someone grants it. Agency names are trimmed of all `[[:space:]]` characters by
    `normalize_name()`, the one function behind the table `CHECK`, `system_create_agency` and
    `app_rename_agency`; a name of only whitespace is `invalid_input`. It also strips the Unicode bidirectional
    control characters U+202A to U+202E and U+2066 to U+2069 (migration `0011`); the API rejects them with 400 before
    that. A duplicate invite token hash is the
    domain error `token_taken`.
  - A `TenantClient` is valid only until its `withTenant` callback settles (later queries reject with
    `TenantContextError`), and `withTenant` cannot be nested on one pool.
  - **The `owner_access` policy trade-off.** `FORCE ROW LEVEL SECURITY` also binds the table owner, and the
    `SECURITY DEFINER` functions run as the owner, so every tenancy table has an `owner_access` policy
    (`TO CURRENT_USER`, always true). A definer function running as the table owner is therefore a full RLS
    bypass for whatever it contains, and relies on each function deriving and checking its tenant itself.
    What contains this today: the owner is never a runtime role, enforced by the pool posture check (below),
    not by name; the functions pin `search_path = pg_catalog, public, pg_temp`; PUBLIC has no EXECUTE and no
    TEMPORARY privilege; the catalog audit `findRlsProblems` fails on any table the runtime roles can reach
    that is not exactly protected. Planned hardening: a dedicated NOLOGIN definer role that owns the
    functions and has narrow, per-table policies instead of `true`, so a mistake in one function cannot read
    or write every table.
  - **Pool posture check.** `createDatabase` is async and, in every `TT_ENV`, asks the database through each
    pool: `current_user` is not a superuser, has no BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION, owns no
    relation, function, schema or database, is a member of exactly the expected group role (`tt_app` for the
    app pool, `tt_system` for the system pool) and no other role, directly or through another role, equals
    `session_user`, and the two pools use different users. Failure closes both pools and throws
    `PostureError`. The same query also requires that `app.agency_id`, `app.user_id` and `app.actor_kind`
    are unset on a fresh connection (a startup setting from `options` or the `PGOPTIONS` environment
    variable would give every raw query a default tenant), and that membership of the group role is
    usable, `pg_has_role(current_user, 'tt_app', 'USAGE')`, not merely `MEMBER` (a grant `WITH INHERIT
    FALSE` is refused). Runtime URLs with an empty user or any query parameter outside the allowlist
    `sslmode`, `sslrootcert`, `application_name`, `connect_timeout` are rejected by config and by
    `createDatabase`: node-postgres forwards every other parameter (`options`, `statement_timeout`, `user`,
    `host`, ...) to the server or the connection.
  - `users` is global (no `agency_id`) but still has forced RLS: `tt_app` may read only `id`, `email`, `email_verified`
    and `created_at` of users who have an **active** membership in the current agency (removed members are not
    visible), and nothing else. `users.email_verified` records the identity provider's assertion;
    `system_upsert_user(subject, email, email_verified)` writes the two together, and accepting an invite
    needs a verified email (`email_not_verified`). Addresses are normalised in exactly one place,
    `normalize_email()` in the database (trim, ASCII lower-case, non-ASCII refused with `email_not_ascii`).
  - `tt_system` has no table privileges. The seven enumerated functions: `system_upsert_user`,
    `system_get_user`, `system_list_memberships`, `system_create_agency` (validates its arguments, raises domain
    codes; replays an identical request within a window, see below), `system_lookup_invite`,
    `system_accept_invite` and `system_revoke_sessions`. The system pool serves `GET /api/me`,
    `POST /api/agencies`, `POST /api/invites/accept` and `POST /api/auth/logout`; agency-scoped routes use
    `withTenant`.
  - Sign-out cut-off (migration `0016`): `system_revoke_sessions(user, session_issued_at_ms)` sets
    `users.sessions_valid_after` to `greatest(old cut-off, clock_timestamp(), least(presented issue time,
    clock_timestamp() + 10 minutes))`. A presented value that is NULL, NaN, infinite, not positive or beyond the
    year 2096 is treated as absent. So a validly sealed cookie issued up to 10 minutes ahead of the database clock
    (a web clock ahead, a database clock stepped back or failed over, a legacy cookie) dies at its own sign-out,
    and no hostile value can push the cut-off more than 10 minutes ahead. New sessions are issued at
    `system_session_issue_time_ms(user)`: the database clock, or one millisecond past the user's cut-off when that
    is later, so a sign-in right after a sign-out is never behind the cut-off (no sign-in loop). Remaining caveat:
    the web app accepts a session issue time up to 10 minutes ahead of its own clock
    (`SESSION_ISSUE_SKEW_SECONDS`), so a cut-off that was pushed ahead (by a presented time ahead of the database)
    plus web-versus-database skew must stay under 10 minutes for the session issued right after to be accepted; if
    it does not, that person's sign-ins are rejected for at most the time until the cut-off passes (never more than
    10 minutes). `/api/ready` flags skew from 9 minutes (see Readiness). A cookie issued more than 10 minutes ahead
    of the database clock that the web app accepts (web clock more than 10 minutes ahead) survives sign-out until its
    own expiry; the skew gate exists to keep that case from arising.
  - `system_create_agency` takes a dedupe window (migration `0014`): after locking the user's row it returns the
    agency the same user created with the same name within the window instead of creating another, so a double
    submit does not make two agencies. The route passes 10 seconds when the client chose no slug.
  - An agency keeps at least one active owner at any isolation level: the trigger on `memberships` takes the
    agency lock (a write, not only a lock) before counting. When a member is removed or demoted below admin,
    their pending invites are revoked by trigger in the same transaction (an owner demoted to admin loses
    their pending owner invites). An admin cannot revoke or replace an owner invite; re-inviting an address
    revokes older pending invites only if the actor could have issued them.
  - Login roles are not created by migrations. `npm run db:provision-logins` creates them from
    `DATABASE_URL` / `DATABASE_URL_SYSTEM` and adds them to `tt_app` / `tt_system`. It refuses to adopt an
    existing role that has any other membership, owns any object, has an elevated attribute, or is the admin
    connection's own role.
  - Known limits, recorded deliberately:
    - **Agencies cannot be deleted.** No foreign key cascades and no role has `DELETE`; offboarding an
      agency (export, retention, erasure) is a later, explicit feature with its own audited function.
    - **Bulk import cannot `COPY` into an RLS table**: `COPY FROM` is refused on a table with row-level
      security, and runtime roles have no write privilege on tenant tables anyway. Imports will `COPY` into a
      per-job staging table that holds no tenant data beyond the job's own rows and is not readable by other
      jobs, and then `INSERT ... SELECT` into the tenant table inside `withTenant`, so the tenant policy
      applies to every inserted row.
    - **Plaintext passwords in `CREATE ROLE` / `ALTER ROLE` can be captured by statement logging**
      (`log_statement`, `log_min_duration_statement`, `pg_stat_statements` on some setups). `db:provision-logins`
      is for local development and CI only. Production logins are created by the migration task in `infra/docker/`
      from generated Secrets Manager secrets, sending only SCRAM verifiers, never with this command.

## 5. Identity and access

- Sign-in is the OIDC authorization-code flow with PKCE, state and nonce, using `jose`. The issuer is configuration
  (`AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, `AUTH_REDIRECT_URI`, `SESSION_SECRET`, `APP_BASE_URL`); the
  endpoints and signing keys come from discovery (`/.well-known/openid-configuration` and the advertised `jwks_uri`,
  cached), so there is no `AUTH_JWKS_URL`. ID tokens must be RS256 or ES256 and pass iss, aud, exp and nonce checks;
  when `aud` has several values `azp` must equal the client id, and a present `azp` must always equal it.
- Issuer rule: the process refuses to start (`apps/web/instrumentation.ts`) unless the issuer is
  `https://cognito-idp.<region>.amazonaws.com/<pool-id>` when `TT_ENV=production` OR `NODE_ENV=production` (every
  `next build` / `npm start`). The only exemption is a production build with `TT_ENV=test` AND
  `TT_ALLOW_TEST_ISSUER=1`, which the e2e stack uses; it logs a loud warning at every boot. `TT_ENV=production`
  never allows it.
- The token only proves who the user is (`sub`, email, `email_verified`). The browser holds a sealed (AES-256-GCM)
  httpOnly SameSite=Lax session cookie with the user id and the issue and expiry times only (8 hours). Agency
  membership and role are read from `memberships` through `withTenant` on every request. Roles: `owner`, `admin`,
  `agent`. `SESSION_SECRET` must be at least 32 bytes after base64 or hex decoding (with at least 16 different byte values),
  or at least 43 characters; either way at least 16 different characters (10 for pure hex) and not a repetition of a
  unit of up to 16 characters (`openssl rand -base64 48`). For rotation set the new value in `SESSION_SECRET` and the old
  one in `SESSION_SECRET_PREVIOUS`: it verifies only, and can be removed after 8 hours.
- Cookie names: when cookies are Secure (every origin except loopback http outside production) they are
  `__Host-tt_session`, `__Host-tt_agency` and `__Host-tt_oidc_flow`, all Path=/ with no Domain, so a sibling
  subdomain cannot plant them. A request that carries any of our cookie names more than once is refused (401 on
  session routes; the sign-in flow fails closed), because a duplicate means one copy is shadowing the other.
- Sign-out and revocation: `users.sessions_valid_after` (default `-infinity`). Sign-out sets it to now() through
  `system_revoke_sessions`, and `authenticate()` refuses a session issued at or before it, so a copied cookie stops
  working on every device at once. Issue time and cut-off are both the database's clock. The web server's clock only
  matters for expiry (8 hours) and for refusing an issue time more than 10 minutes ahead of it, so a database clock
  that runs ahead or behind by minutes does not log anyone out or lock anyone out; `GET /api/ready` logs a warning with the
  skew in seconds (at most once a minute) when the two clocks are more than 30 seconds apart, and answers 503 only when they
  are more than 9 minutes apart (close to the 10-minute limit where new sessions would be refused). Keep both on NTP. A failed revocation makes sign-out an error rather than a silent
  success. After revoking, the browser is sent to `AUTH_LOGOUT_URL` (the Cognito hosted-UI `/logout`, with `client_id`
  and `logout_uri` = `APP_BASE_URL`, which must be a registered sign-out URL) or else to the discovery document's
  `end_session_endpoint` if it advertises one, or else stays local. Removing a member still takes effect on the next
  request because membership is read on every request.
- A user may belong to several agencies; the active agency is a hint cookie that is re-validated on every request.
- CSRF: state-changing requests need an Origin or Referer matching `APP_BASE_URL`; this runs before authentication.
- Invites: an `invites` row (hashed token, role, expiry). Inviting makes NO call to the identity provider and
  creates no account there (an `AdminCreateUser` account is unusable until the invitee resets a password, and it
  would let any admin create accounts at will). The invitee signs up themselves through the pool, verifies their
  email, signs in, and then opens the invite link: acceptance needs the signed-in user's verified email to equal the
  invited one. The raw token is returned once as a link and never stored or logged. Email delivery is not
  implemented. Quotas, enforced in `app_invite_member` / `system_create_agency` with the limits held in
  `internal_quota()`: at most 50 pending invites per agency, 20 invites created per user per rolling hour, 5
  agencies created per user. Beyond them the API answers 429 with the code of the limit that was hit:
  `invite_pending_quota`, `invite_rate_quota` (with `Retry-After`, the seconds until the oldest counted invite leaves
  the hour window, computed in the database function and carried in the error detail) or `agency_quota`.
- Unverified emails: `system_upsert_user` never replaces a stored verified email with an unverified one. The members
  API returns `emailVerified` and the team page marks unverified addresses.
- Database waits are bounded: `DB_CONNECTION_TIMEOUT_MS` (default 5 s) on both pools, and every system-pool call runs
  in a transaction with `lock_timeout`, `idle_in_transaction_session_timeout` and `statement_timeout` set locally.
  Lock timeouts, serialization failures and deadlocks (55P03, 40001, 40P01) are the retryable error, shown as 503
  with `Retry-After`.
- Input: every string field rejects NUL bytes and lone surrogates with 400 `invalid_input` (a shared zod refinement,
  with the SQL functions as a second line of defence).
- Test issuer: `e2e/support/oidc-provider.ts` is used only by the e2e stack and its own tests. A guard test
  (`e2e/guard.test.ts`, in `npm test`) fails if `apps/` or the src of `packages/core` imports it or an AWS SDK;
  `e2e/build-guard.build.test.ts` (`npm run test:build`, after `npm run build`, in the CI e2e job) fails if there is
  no build or the build contains the provider.
- Next.js specifics: `proxy.ts` sets a per-request CSP nonce (no `unsafe-eval` in production), sets `Cache-Control:
  no-store` on every `/api` response, and answers 400 itself for a path whose segments cannot be decoded (Next.js
  decodes dynamic parameters after the proxy and answers a bare 500 without the proxy's headers). Next bundles pages and
  route handlers as separate layers, each with its own copy of `@texttorta/core`, so `instanceof` on error classes
  fails across layers; web code uses the duck-typed `isDomainError` and `isAuthError`. The `App` singleton is shared
  through `globalThis`.

## 6. Contacts, import, research (planned, not built)

- `contacts`: phone stored as E.164, unique `(agency_id, phone_e164)`; trigram index on name, `text_pattern_ops`
  index for phone prefix search.
- Import: presigned upload to S3 -> `import_jobs` row + outbox -> worker streams the file, `COPY`s into a
  staging table, then `INSERT ... ON CONFLICT DO NOTHING`. The job records total, inserted, duplicate and invalid counts
  and keeps rejected rows with reasons. Storage is behind a `BlobStore` port (S3 in production, filesystem in tests).
- `research_records` (market discovery output) has no foreign key into contacts or messages. Promotion to a contact is
  an explicit, audited action.

## 7. Eligibility: who may be messaged (planned, not built)

A single SQL function `contact_eligibility(agency_id, contact_id, campaign_id, at)` returns `eligible` or a
reason code. It is used when a campaign is materialised and again inside the send transaction.

Each campaign declares a `basis`:
- `consent`: recipient has an unrevoked consent event with evidence.
- `screened_outreach`: no consent required, but all screening below must pass.

Checks applied to both, in order: not suppressed; number verified as a valid mobile line (provider answer, fresh);
not on federal or state DNC (for `screened_outreach`; snapshot fresh and complete, otherwise `unknown` blocks);
recipient state not in the agency's consent-required state list unless consent exists; inside the recipient-local
send window (default 08:00 to 21:00, stricter per state); under the per-contact frequency cap; under agency daily cap.

Unknown is never treated as pass. Consent events are append-only and carry source, disclosure text, timestamp
and an evidence pointer; bulk consent on import needs per-row source and date plus an uploaded evidence file and a named attestation.

## 8. Opt-out and inbound (planned, not built)

- Exact keywords STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT, and the provider's own opt-out
  flag, create a suppression immediately.
- Free-text revocation ("leave me alone", "do not text me") creates a `pending_review` suppression that blocks all
  outbound, including agent replies, until an agent clears it; clearing is audited.
- START / UNSTOP removes a keyword suppression only; it never creates consent. HELP gets the agency's registered help text.
- Any other reply opens or updates a conversation and changes nothing about eligibility.

## 9. Sending (planned, not built)

1. Launch: in one transaction, insert `campaign_recipients` for eligible contacts, `messages` rows in `queued`,
   and `outbox` rows.
2. Relay (worker loop, `tt_system`): `SELECT ... FOR UPDATE SKIP LOCKED` on `outbox`, publish to SQS, mark published.
   Duplicated publishes are harmless because of step 3.
3. Send consumer: conditional update `queued -> submitting` with a fresh `attempt_token`; commit. If zero rows
   changed, drop the SQS message. Re-check the gate and eligibility. Call the provider with a status-callback URL
   containing the `attempt_token`. Then record `accepted` + provider id, or `uncertain` on timeout/5xx.
4. Reconciliation job: for `submitting`/`uncertain` older than N minutes, look for a status callback carrying the
   token, else query the provider's message list by to/from/time window. Found -> adopt; confirmed absent after the
   window -> `failed_unsent`. Never re-send automatically.

Planned gate (none of it exists; only the `agencies.live_sending_enabled` column, default false, does; no code sends) (all must hold): `TT_LIVE_SENDING=enabled` for the environment, `agencies.live_sending_enabled`,
provider-reported campaign registration `approved`, sender number active. Default for every flag is off.

## 10. Provider integration (planned, not built)

Ports in `packages/core`: `SmsProvider`, `NumberLookup`, `RegistrationProvider`, `NumberProvisioning`.
First adapter: Twilio, one subaccount per agency. A second adapter (Telnyx) can be added without touching core.

Registration (10DLC) is a state machine per agency: `not_started -> profile_submitted -> brand_pending ->
brand_approved -> campaign_pending -> campaign_approved | rejected`, advanced only by provider responses.
The declared use case and sample messages are stored exactly as submitted.

Webhooks: verify the provider signature using the public URL and the owning subaccount's token; store the raw event
with a unique key (`provider`, `message_sid`, `status`) for status and (`provider`, `message_sid`) for inbound; acknowledge;
enqueue for processing. Status moves only forward through a ranked state machine, so late or repeated callbacks are no-ops.

Every row that results from a provider call carries `provider_mode` (`live` or `stub`). The stub adapter exists only under
test configuration, and the UI shows a persistent banner whenever the agency is not live.

## 11. Inbox (planned, not built)

`conversations` (one per agency + contact), `messages`, assignment to a member. Real-time delivery uses
Server-Sent Events: the client sends its last event id; the server replays from `inbox_events` by cursor and then
pushes new rows, with heartbeats every 20 s. Wake-ups come from Postgres `LISTEN/NOTIFY` carrying ids only; a 5 s
poll of the cursor is the fallback, so a lost notification delays an event but cannot drop it.

## 12. Usage ledger (planned, not built)

`usage_ledger` is append-only. Entry types: `sms_outbound`, `sms_inbound`, `lookup`, `number_rental`,
`registration_fee`, `carrier_fee`. Each row has `amount_micros`, `currency`, `cost_status` (`estimated` or
`provider_confirmed`), `provider_mode`, and a reference to the message or number. Confirmation rows supersede
estimates by reference rather than updating them. Analytics read only from the ledger.

Telecom costs and AWS costs are documented separately and never merged. The AWS estimate (unverified) is in
`docs/costs/infrastructure.md`; the telecom document is planned.

## 13. Cross-cutting

- Logging: JSON lines with `ts`, `level`, `msg`, and where known `request_id`, `agency_id`, `user_id`; never message bodies or full phone numbers. Three startup lines (`apps/web/lib/startup.ts`) and the last-resort fallback line for a failure inside the logger itself (`apps/web/lib/http.ts`) are written without `ts`.
- Health and readiness: `GET /api/health` is static (the process is up). `GET /api/ready` pings both pools (`select 1`, 2 s) and re-checks the role posture (at most every 30 s); 200 `{"status":"ready"}` or 503 `{"status":"unavailable"}` with `Retry-After`. Liveness is `/api/health`: for the container or orchestrator's restart decision only (it has no dependencies, so a database outage never restarts the process). Readiness is `/api/ready`: for traffic routing, so the load balancer's health check (target group) polls `/api/ready`, which also goes 503 the moment a drain begins, and so does the deployment gate. `/api/ready` also compares the database clock with the web server's clock (a warning that names the skew in seconds, at most once a minute, when they differ by more than 30 s; 503 only past 9 minutes), answers 503 once a shutdown has begun, and is single flight with a 1 s cache (any number of requests cost the database about one probe per second; `Database.ping` also shares one probe among concurrent callers and does not start another while an earlier one is unsettled). The probe is bounded on its own: each of its queries has a client-side `query_timeout` equal to the readiness timeout, so a `select 1` on a black-holed connection fails (and the pool discards that connection) instead of waiting for the operating system's retransmission timeout, and a probe flight older than twice the timeout is abandoned so the next request probes again on another connection. Readiness therefore recovers within a few seconds once the database is reachable on new connections (`apps/web/test/black-hole.integration.test.ts`, with a TCP proxy that stops forwarding mid-connection). It is unauthenticated and does real work, so it is for the load balancer and the deployment gate only: do not route it on the public listener.
- Database TLS: with `TT_ENV=production`, every database URL (`DATABASE_URL`, `DATABASE_URL_SYSTEM`, and `DATABASE_URL_OWNER`, `DATABASE_URL_ADMIN` for migration and provisioning) must carry exactly one `sslmode=verify-full` and no white space or control characters, and the connection settings the client library derives from it (`pg-connection-string`, the parser `pg` itself uses) must turn TLS on with certificate verification; anything else stops startup. `verify-ca` is not accepted (it does not check the host name). The command line tools (`db:migrate`, `db:create`, `db:provision-logins`) go one step further when `TT_ENV` is unset or unrecognised: a URL whose host is not loopback (`localhost`, 127.0.0.0/8, `::1`) is refused unless it passes the same TLS rule, or `TT_ENV=development` or `test` is set explicitly. Loopback hosts without `TT_ENV` keep working (the README flow, CI).
- Pools: `DB_POOL_MAX` and `DB_POOL_MAX_SYSTEM` (1 to 200, default 10 each) per process; keep processes times pool size below `max_connections`. A statement timeout is a 503 `database_timeout`, a lost or refused connection a 503 `service_unavailable` with `Retry-After`. The server-side `statement_timeout` cannot fire on a statement the server never receives, so every query also has a client-side `query_timeout` of the statement timeout plus 10 s (30 s + 10 s by default; none when the statement timeout is 0; per-call overrides of the statement timeout move it with them), and the pools enable TCP keepalive (first probe after 10 s). A black-holed connection is therefore abandoned within about 40 s instead of about 15 minutes; the client-side limit never pre-empts a healthy statement, because the server's limit fires first. A query abandoned this way is a 503 `service_unavailable`.
- HTTP methods: a method a route does not implement gets a JSON 405 with `Allow` (not Next's empty 405); its log line (`request refused`, status 405) is written by the same JSON-lines logger as every other line, built from `@texttorta/core/logger` alone (no application, no database), so it has the same shape and honours `LOG_LEVEL`; `OPTIONS` gets 204. Known limit: a `TRACE` request is answered 500 by the Next.js runtime before any application code runs, and no proxy matcher can select by method; drop `TRACE` at the reverse proxy. Likewise the load balancer must enforce a request body timeout (see "Request bodies" below).
- Request bodies: the limits live in one module, `apps/web/lib/body-limit.ts`: a map from path prefix to bytes (`BODY_LIMITS`), looked up by `bodyLimitFor(pathname)` (the longest prefix on a path-segment boundary wins; no match gives the 16 KiB default). Today the only entry is `/api`, 16 KiB, so every existing JSON route behaves as before. Upload routes and provider-webhook routes (planned, not built) will register their own limits there and their own raw-body handling: `readJson` is for JSON bodies only, a webhook signature is checked over the raw bytes, and an upload streams. The proxy layer buffers at most 32 KiB (`proxyClientMaxBodySize`), so a limit above that also needs that setting raised for the path. The JSON API reads at most 16 KiB by default and stops reading at the limit (413), and the proxy layer caps buffered bodies at 32 KiB. A body that declares a `Content-Length` over 16 KiB is refused with 413 by `proxy.ts` before it is buffered. Past 32 KiB Next.js hands a route an empty body, not the first 32 KiB, so a chunked body (no length) beyond that reaches `readJson` as an empty chunked body, which it also answers 413 (an empty chunked body is not valid JSON either way). Known limit: a client that sends a body very slowly (a slow trickle, within the size limit) is not cut off by the application. Enforce a request header and body timeout at the load balancer or reverse proxy (as with dropping `TRACE`, this is not solved in application code). The Next.js image optimizer is disabled.
- Shutdown: Next.js stops accepting connections on SIGTERM or SIGINT, keeps serving the requests it holds, and exits 143 or 130 when they are done. `apps/web/lib/shutdown.ts` starts a drain at the signal (`beginShutdown` in `lib/app.ts`): `/api/ready` answers 503 from then on, `getApp()` never builds pools again (a request that needs them gets 503 `service_unavailable`), and both pools are closed when the last in-flight request (`run()` in `lib/http.ts`) has finished, or after a 10 s grace period at the latest. The pools are deliberately NOT closed at the signal: a request already running needs several queries and would fail on the second with "Cannot use a pool after calling end". Server-rendered pages are counted too, for their data access: `getViewer`, the team page's member and invite reads and the invite page's lookup run inside `withInFlight()` (`lib/app.ts`), so the pools are not closed between their queries. The React rendering that follows the data access is not counted; a drain that outlasts the 10 s grace period cuts whatever is still running. Tested by `apps/web/test/shutdown.integration.test.ts` and, with a real SIGTERM against the production build, `e2e/shutdown.build.test.ts`.
- Images and static files: only `/_next/static` and `favicon.ico` bypass the proxy.
- Audit: `audit_log` append-only for security- and compliance-relevant actions.
- Migrations: `db/migrations/NNNN_name.sql`, applied in order inside a transaction, recorded in `schema_migrations` with a checksum.
- Deploy order: run the migrations BEFORE deploying new application code. New code calls `system_revoke_sessions($1, $2)`, `system_create_agency($1..$4)` and `system_session_issue_time_ms($1)`, which only exist after `0013`, `0014` and `0016`; the code of the previous release keeps working against the new schema (the functions' new arguments have defaults), so migrate first, then roll the application out, and never the other way round. Rolling back the application is safe at any point; rolling back the schema is not possible (forward-only).
- Migration policy (forward-only): there are no down migrations, by decision. A change is undone by a new, higher-numbered migration that reverses it; a migration that has been applied anywhere is never edited (the runner aborts on a changed checksum) and a new migration numbered below the highest applied one is refused. Before applying migrations to a database that holds real data, take a backup or snapshot (RDS automated backups plus a manual snapshot taken immediately before the release). Restore procedure: restore the snapshot to a new instance, check the restored `schema_migrations` table against `db/migrations`, run `npm run db:migrate` to apply anything newer, point the application at it, and then re-deploy the application version that matches the restored schema. Migrations are written so the previous application version keeps working against the new schema where practical (add columns and functions first, remove them in a later release); `0013`, `0014`, `0015` and `0016` replace `system_revoke_sessions` and `system_create_agency` with versions that accept an extra defaulted argument for that reason.
- Config: environment variables validated at startup; secrets only from Secrets Manager in AWS. No defaults for secrets.
- Tests: unit (Vitest), integration against real PostgreSQL, end-to-end with Playwright (`npm run e2e`: a real browser, the production build and the test OIDC provider on a
  throwaway database). Integration tests create a throwaway database per run; the web API integration tests call
  route handlers directly with real `Request` objects, and the e2e suite covers real HTTP.
