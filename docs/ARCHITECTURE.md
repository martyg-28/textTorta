# TextTorta architecture

Status: design of record for the v0.6+ rebuild. Update this file in the same PR as any change that contradicts it.

## 1. Scope and non-goals

TextTorta is a multi-tenant business messaging platform for agencies: contacts, screening, campaigns,
a shared two-way inbox, and a ledger of what messaging actually cost.

Not in scope: hiding the nature of a campaign from a carrier or provider, rotating numbers to evade
filtering, or sending while a provider has not approved the registered use case.

## 2. Repository layout

```
apps/web          Next.js (App Router): UI and HTTP API route handlers
apps/worker       Long-running Node process: SQS consumers and scheduled jobs
packages/core     Domain logic, data access, migrations runner (no framework imports)
packages/providers  Ports and adapters for SMS, number lookup, registration
db/migrations     Numbered SQL files: the only way schema changes
infra             AWS CDK app (TypeScript)
legacy            v0.5 Python pilot, reference only, removed once policy tests are ported
docs              Architecture, roadmap, cost documents, runbooks
```

`packages/core` must not import from `apps/*`. Adapters in `packages/providers` implement interfaces
declared in `packages/core`.

## 3. Runtime topology (AWS)

- ALB -> ECS Fargate service `web` (Next.js standalone build).
- ECS Fargate service `worker` consuming SQS queues: `import`, `send`, `webhook`, each with a DLQ.
- RDS PostgreSQL 16 in private subnets. Both services connect directly with small pools.
- Cognito user pool for identity. S3 buckets: `imports`, `evidence` (consent artefacts); both private and encrypted.
- Secrets Manager for provider credentials and database passwords. CloudWatch logs and alarms.

Lambda is not used: CSV imports can exceed 15 minutes and Lambda-to-RDS needs a proxy; one worker
service with one pool is simpler and satisfies the "Lambda or ECS" requirement.

## 4. Tenancy and data isolation

- Every tenant table has `agency_id uuid not null` and `FORCE ROW LEVEL SECURITY` with a policy
  `agency_id = current_setting('app.agency_id', true)::uuid` for `USING` and `WITH CHECK`.
- Three database roles:
  - `tt_owner`: owns tables, runs migrations. Never used by the application at runtime.
  - `tt_app`: runtime role for tenant-scoped work. No BYPASSRLS. All access goes through
    `withTenant(agencyId, userId, fn)`, which opens a transaction and sets both `app.agency_id` and
    `app.user_id` with `set_config(..., true)`. With no context set, policies match no rows.
  - `tt_system`: runtime role for the enumerated cross-tenant operations only (resolve inbound number to
    agency, claim outbox rows, DNC snapshot loads, membership lookup at login). Access is granted through
    `SECURITY DEFINER` functions, not table access.
- The application also filters by agency in every query. RLS is the backstop, not the only control.
- Implementation notes (M1a):
  - The policy expression is `agency_id = nullif(current_setting('app.agency_id', true), '')::uuid`. After a
    transaction-local `set_config` ends, the setting reads as `''`, not NULL; the `nullif` makes that
    match no rows instead of raising a cast error. `agencies` is keyed on `id`.
  - **Writes go through functions, not grants.** `tt_app` has `SELECT` only on the tenancy tables (never
    `invites.token_hash`, never `users.auth_subject`). Invites, role changes, removals, agency rename and
    audit appends are `app_*` `SECURITY DEFINER` functions (migration 0005) that take the agency and the
    actor from `app.agency_id` / `app.user_id`, never from arguments; lock the agency row (`FOR UPDATE`,
    then bump `agencies.change_seq`) so every membership and invite change in one agency is serialised and
    a REPEATABLE READ / SERIALIZABLE transaction on a stale snapshot fails with `40001` instead of
    deciding wrongly; re-read the actor as an active member after the lock; enforce the rules in SQL (only
    owner/admin invite, change roles or remove; an admin cannot create owner invites, promote anyone to
    owner, change or remove an owner, or change their own role; nobody acts on a member of another agency;
    removed members can do nothing); and write their own audit row. `app_audit_append` does the same for
    other actions and reserves the `member.`, `invite.`, `agency.`, `system.` and `auth.` prefixes. The
    TypeScript `can()` check stays in front as the first line of defence. Residual risk: the two settings
    are session variables set by trusted server code, so code that can run arbitrary SQL as `tt_app` could
    also call `set_config`; the application must never expose raw SQL to users.
  - `withTenantNoActor(agencyId, fn)` sets an empty `app.user_id`. It exists for background work that only
    reads one agency's data (a worker preparing a job): every `app_*` function refuses it. Nothing uses it
    on behalf of a person.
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
    `PostureError`. Runtime URLs with an empty user or a `user`, `password`, `host`, `hostaddr`, `port`,
    `dbname`, `service` or `passfile` query parameter are rejected by config and by `createDatabase`.
  - `users` is global (no `agency_id`) but still has forced RLS: `tt_app` may read only `id`, `email` and
    `created_at` of users who have an **active** membership in the current agency (removed members are not
    visible), and nothing else. `users.email_verified` records the identity provider's assertion;
    `system_upsert_user(subject, email, email_verified)` writes the two together, and accepting an invite
    needs a verified email (`email_not_verified`). Addresses are normalised in exactly one place,
    `normalize_email()` in the database (trim, ASCII lower-case, non-ASCII refused with `email_not_ascii`).
  - `tt_system` has no table privileges. The enumerated functions so far: `system_upsert_user`,
    `system_list_memberships`, `system_create_agency` (validates its arguments, raises domain codes),
    `system_lookup_invite`, `system_accept_invite`.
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
      is for local development and CI only. Production logins come from infrastructure code (Secrets Manager
      with IAM or generated-secret rotation), never from this command.

## 5. Identity and access

- Production: Cognito-issued JWTs verified against the pool JWKS (issuer and audience checked).
- The token only proves who the user is (`sub`, email). Agency membership and role are read from
  `memberships` on every request. Roles: `owner`, `admin`, `agent`.
- A user may belong to several agencies; the active agency is chosen explicitly and re-validated server-side.
- Invites: `invites` row (hashed token, role, expiry) plus Cognito `AdminCreateUser` through an `IdentityProvider` port.
  The identity provider's `email_verified` claim is stored with the email (`system_upsert_user`); an invite can
  be accepted only by a user whose email matches and is verified.
- Test issuer: tests sign JWTs with a locally generated key. The issuer is configuration (`AUTH_ISSUER`,
  `AUTH_JWKS_URL`). When `TT_ENV=production` the process refuses to start unless the issuer host matches
  `cognito-idp.<region>.amazonaws.com`.

## 6. Contacts, import, research

- `contacts`: phone stored as E.164, unique `(agency_id, phone_e164)`; trigram index on name, `text_pattern_ops`
  index for phone prefix search.
- Import: presigned upload to S3 -> `import_jobs` row + outbox -> worker streams the file, `COPY`s into a
  staging table, then `INSERT ... ON CONFLICT DO NOTHING`. The job records total, inserted, duplicate and invalid counts
  and keeps rejected rows with reasons. Storage is behind a `BlobStore` port (S3 in production, filesystem in tests).
- `research_records` (market discovery output) has no foreign key into contacts or messages. Promotion to a contact is
  an explicit, audited action.

## 7. Eligibility: who may be messaged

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

## 8. Opt-out and inbound

- Exact keywords STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT, and the provider's own opt-out
  flag, create a suppression immediately.
- Free-text revocation ("leave me alone", "do not text me") creates a `pending_review` suppression that blocks all
  outbound, including agent replies, until an agent clears it; clearing is audited.
- START / UNSTOP removes a keyword suppression only; it never creates consent. HELP gets the agency's registered help text.
- Any other reply opens or updates a conversation and changes nothing about eligibility.

## 9. Sending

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

Gate (all must hold): `TT_LIVE_SENDING=enabled` for the environment, `agencies.live_sending_enabled`,
provider-reported campaign registration `approved`, sender number active. Default for every flag is off.

## 10. Provider integration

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

## 11. Inbox

`conversations` (one per agency + contact), `messages`, assignment to a member. Real-time delivery uses
Server-Sent Events: the client sends its last event id; the server replays from `inbox_events` by cursor and then
pushes new rows, with heartbeats every 20 s. Wake-ups come from Postgres `LISTEN/NOTIFY` carrying ids only; a 5 s
poll of the cursor is the fallback, so a lost notification delays an event but cannot drop it.

## 12. Usage ledger

`usage_ledger` is append-only. Entry types: `sms_outbound`, `sms_inbound`, `lookup`, `number_rental`,
`registration_fee`, `carrier_fee`. Each row has `amount_micros`, `currency`, `cost_status` (`estimated` or
`provider_confirmed`), `provider_mode`, and a reference to the message or number. Confirmation rows supersede
estimates by reference rather than updating them. Analytics read only from the ledger.

Telecom costs live in `docs/COSTS_TELECOM.md`; AWS costs in `docs/COSTS_INFRASTRUCTURE.md`. They are never merged.

## 13. Cross-cutting

- Logging: JSON lines with `ts`, `level`, `msg`, `request_id`, `agency_id`, `user_id`; never message bodies or full phone numbers.
- Audit: `audit_log` append-only for security- and compliance-relevant actions.
- Migrations: `db/migrations/NNNN_name.sql`, applied in order inside a transaction, recorded in `schema_migrations` with a checksum.
- Config: environment variables validated at startup; secrets only from Secrets Manager in AWS. No defaults for secrets.
- Tests: unit (Vitest), integration against real PostgreSQL, end-to-end with Playwright. Integration tests create
  a throwaway database per run.
