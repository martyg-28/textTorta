# Development status

Milestone reached: **M0 (foundations)**. A claim in the Implemented or Tested columns is only made where a
named test or a stated check exists. Anything else is Incomplete.

Column meaning: **Implemented** = working code exists on this branch. **Tested** = the named automated test
passes. **Externally blocked** = cannot progress without something outside this repository (provider
accounts, carrier approvals, real AWS). **Incomplete** = work remains.

## Product requirements

All 15 product requirements are Incomplete at M0. None of them has been started.

| #   | Requirement                                                     | Implemented | Tested | Externally blocked | Incomplete |
| --- | --------------------------------------------------------------- | ----------- | ------ | ------------------ | ---------- |
| 1   | Multi-tenant agency accounts                                    | No          | None   | No                 | Yes (M1)   |
| 2   | Authentication and RBAC                                         | No          | None   | No                 | Yes (M1)   |
| 3   | Indexed searchable contact database                             | No          | None   | No                 | Yes (M2)   |
| 4   | Large CSV imports with dedup                                    | No          | None   | No                 | Yes (M2)   |
| 5   | Business market discovery via permitted public/licensed sources | No          | None   | No                 | Yes (M3)   |
| 6   | Phone verification and DNC screening                            | No          | None   | No                 | Yes (M3)   |
| 7   | Consent and suppression management                              | No          | None   | No                 | Yes (M3)   |
| 8   | Registered business numbers via approved SMS provider           | No          | None   | No                 | Yes (M4)   |
| 9   | Two-way SMS                                                     | No          | None   | No                 | Yes (M5)   |
| 10  | Bulk campaigns                                                  | No          | None   | No                 | Yes (M5)   |
| 11  | Real-time shared agent inbox                                    | No          | None   | No                 | Yes (M6)   |
| 12  | Delivery tracking                                               | No          | None   | No                 | Yes (M5)   |
| 13  | Automatic opt-out enforcement                                   | No          | None   | No                 | Yes (M5)   |
| 14  | Usage ledger and cost analytics                                 | No          | None   | No                 | Yes (M6)   |
| 15  | Agency-level data isolation                                     | No          | None   | No                 | Yes (M1)   |

"Externally blocked" is No for every row today: nothing is waiting on an outside party yet. Verification
against real provider and AWS accounts is blocked until M8 (see `docs/ROADMAP.md`).

## Foundations (what M0 delivers)

| Foundation                                       | Status      | Proof                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config validation fails fast, no secret defaults | Implemented | `packages/core/src/config/config.test.ts`: "fails fast listing every missing variable by name", "has no default for the database URL secret", "rejects an invalid TT_ENV and an invalid URL without echoing the value"                                                           |
| Logger: JSON lines, bindings, phone masking      | Implemented | `packages/core/src/logger/logger.test.ts`: "writes JSON lines with ts, level and msg", "carries request_id, agency_id and user_id from child bindings", "masks phone numbers in msg and in object fields, and drops message bodies", "masks a phone number to its last 4 digits" |
| Migration: fresh database from zero              | Implemented | `packages/core/test/migrate.integration.test.ts`: "migrates a fresh database from zero with the real baseline and installs the extensions", "applies fixture migrations in numeric order from zero"                                                                              |
| Migration: re-run is a no-op                     | Implemented | same file: "re-running is a no-op"                                                                                                                                                                                                                                               |
| Migration: checksum tamper aborts                | Implemented | same file: "aborts when the checksum of an applied migration has changed"                                                                                                                                                                                                        |
| Migration: concurrent runs are safe              | Implemented | same file: "two concurrent runs do not double-apply"                                                                                                                                                                                                                             |
| Migration: failed migration rolls back           | Implemented | same file: "rolls back a failing migration and records nothing for it"                                                                                                                                                                                                           |
| Integration tests fail loudly without DB         | Implemented | same file: "fails loudly instead of skipping when DATABASE_URL_OWNER is not set"; also, running `npm test` without the variable fails the suite                                                                                                                                  |
| `GET /api/health` returns `{"status":"ok"}`      | Implemented | `apps/web/app/api/health/route.test.ts`: "returns 200 with {"status":"ok"}" (handler); the built standalone server was also checked manually with `curl`                                                                                                                         |
| Worker starts, logs, exits 0 on SIGTERM          | Implemented | Checked manually against `apps/worker/dist/main.js`; no automated test yet                                                                                                                                                                                                       |
| CI workflow                                      | Implemented | `.github/workflows/ci.yml`; not yet run on GitHub, so unverified there                                                                                                                                                                                                           |
| `0001_baseline.sql` (pgcrypto, pg_trgm)          | Implemented | Verified by the first migration test above; `tt_owner` is not a superuser and the extensions installed without it (both are trusted extensions)                                                                                                                                  |

Not yet delivered: tenancy, auth, contacts, providers, queues, infrastructure (CDK), end-to-end tests.
