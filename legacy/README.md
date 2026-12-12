# TextTorta v0.5

A single-agency local integration pilot joining an indexed contact database, market research, screening of consenting test recipients, and a real SMS provider adapter. It does not harvest phone numbers or create cold marketing lists from business directories. Directory queries return aggregate counts only. The live send path is restricted to direct opt-ins on an explicit test handset allowlist. No live services were provisioned or tested.

## Run locally

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
export ADMIN_PASSWORD="$(python -c 'import secrets; print(secrets.token_urlsafe(24))')"
echo "$ADMIN_PASSWORD"
export DB_PATH="$PWD/texttorta.sqlite3"
uvicorn app:app --host 127.0.0.1 --port 8000
```

Open http://127.0.0.1:8000. Log in as `admin` with the displayed password. Do not expose local basic authentication over the public internet. The workspace starts empty; there are no fake opt-ins. Research returns approximate OpenStreetMap listing counts (not verified owner counts); contact search uses the phone primary key. The cost model uses editable assumptions, initially $0.05 per contact and 6,000 contacts/day, not actual provider billing.

## Approved test integration

Use the variables in `.env.example`, securely exported to both app and worker. Keep `LIVE_SEND=NO` unless counsel and the provider have approved the exact program and all remaining controls are addressed. Obtain an SMS-enabled agency number and register its actual brand, campaign and consent process. Configure the signed incoming webhook `/webhooks/inbound` on an HTTPS test deployment. `JOIN` is accepted only in the context of an approved disclosure that recipients see before initiating the message; confirm actual provider keyword handling. `START` does not grant consent. The explicit `PILOT_TEST_RECIPIENTS` list must contain only the agency's own consenting test handsets. Use the dashboard to screen each existing direct opt-in. Then, only after all required approvals and test setup, the worker can submit the single configured approved template and receive callbacks. STOP suppresses queued messages; already submitted messages may not be recallable. Uncertain replies are held; individual agent replies are not implemented. Ambiguous submissions are not retried automatically. Registration settings are manually asserted, not checked against the carrier API. No third-party or scraped list import exists.

## Screening setup

Twilio Lookup V2 returns line type using configured account credentials; unknown or non-mobile results block the pilot. DNC uses authorized full federal area-code snapshots belonging to the agency, not purchased lists or incremental files. Place each area-code file in `DNC_DIRECTORY`, with one 10-digit number per line (`206.txt` for example), and a companion `206.json` with `area_code`, `downloaded_at` (offset-aware ISO 8601), `full_snapshot: true`, and `record_count` matching the actual complete downloaded file. The operator is responsible for verifying provenance and completeness. Missing, stale (>31 days), empty or inconsistent data is unknown and blocks the pilot. No DNC list is exposed by the API. Federal matching is only a conservative pilot check; state lists, jurisdiction, frequency, quiet hours, retention and consent requirements remain to be reviewed and implemented. The snapshot parser is intentionally simple and not suitable for large production throughput.

## Tests

`python -m unittest -v test_pilot test_unified` — 14 offline tests, including mocked provider dispatch, STOP, no blind retry, direct opt-in requirements, snapshot age/count checks, contact search, and market query constraints. Live network, carrier callbacks and browser interactions were not tested in this version.

## AWS production migration (not provisioned)

Move from SQLite to RDS PostgreSQL (tenant-aware keys and RLS); use Cognito MFA and server authorization, ECS or Lambda API/worker, SQS with transactional outbox, Secrets Manager, S3 protected evidence storage, HTTPS/ALB and CloudWatch. Separate research data from contact records by access policy. Add verified consent workflows, state suppression checks, an actual usage ledger, provider-approved agent replies, tested per-tenant rate and spending limits, durable reconciliation, audited data retention, backup/restore and security testing before any commercial launch. The local worker has a check-before-send race with opt-outs and cannot guarantee recall of in-flight submissions; provider-side suppression and production concurrency testing are necessary. There is no multi-tenant or AWS deployment in this ZIP.

Official references: https://www.twilio.com/docs/lookup/v2-api/line-type-intelligence ; https://telemarketing.donotcall.gov/ ; https://www.ftc.gov/business-guidance/resources/complying-telemarketing-sales-rule ; https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL ; https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/onboarding-isv .
