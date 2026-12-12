# Roadmap

Milestones build on each one in order. Design of record: `ARCHITECTURE.md`. Live status per requirement:
`../DEVELOPMENT_STATUS.md`.

| Milestone | Scope                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------- |
| M0        | Foundations: monorepo, tooling, config, logger, migration runner, CI                              |
| M1        | Tenancy, row-level security, auth, roles, register, invite                                        |
| M2        | Contacts, search, CSV import including the 200,000-row test                                       |
| M3        | Consent, suppression, verification, DNC, research separation, eligibility function                |
| M4        | Provider ports, Twilio adapter, 10DLC onboarding state machine                                    |
| M5        | Campaigns, send pipeline, webhooks, opt-out, quiet hours, reconciliation                          |
| M6        | Inbox, assignment, real-time, ledger, cost analytics                                              |
| M7        | CDK stacks, deploy workflow, cost docs, full end-to-end tests                                     |
| M8        | Go-live on real AWS and provider accounts (externally blocked: needs real accounts and approvals) |
