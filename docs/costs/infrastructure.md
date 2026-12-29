# Infrastructure cost estimate

**Every number on this page is an unverified estimate.** Unit prices are remembered list prices in US dollars. They
were not looked up, nothing has been deployed, and no bill exists. Check them before making a decision. Telecom
costs (messages, numbers, registration, carrier fees) are out of scope here. Taxes, support plans, domain
registration and engineering time are not included.

## Render + Neon + Auth0 (default), one production environment

| Component                                          | USD per month (unverified estimate) |
| -------------------------------------------------- | ----------------------------------: |
| Render web service, Starter                        |                             about 7 |
| Render background worker, Starter                  |                             about 7 |
| Neon Launch: 0.25 compute unit always on, a few GB |                      about 20 to 30 |
| Auth0 free tier                                    |                                   0 |
| SMTP provider free tier (verification email)       |                                   0 |
| **Total (unverified estimate)**                    |                  **about 35 to 45** |

It assumes one agency sending about 6,000 texts a day. Compute that scales up under load, a staging copy, a paid
Render workspace or Auth0 plan, or business associate agreements (needed if the data is health information; see
[`../DEPLOYMENT.md`](../DEPLOYMENT.md)) would all raise it, the last by a large amount.

## AWS (alternative)

Prices below are for `us-east-1`, on demand.

### Assumptions (unverified)

- 730 hours per month. The sizes in `infra/lib/config.ts`, with the minimum task count (no scaling out).
- Staging: little traffic, about 1 million requests, 10 GB through NAT, 2 GB of logs.
- Production: modest traffic, about 5 million requests, 50 GB through NAT, 10 GB of logs, about 1 load balancer
  capacity unit on average, under 10,000 monthly active users.
- Internet data transfer out stays under the monthly free allowance.

### Unit prices used (unverified)

| Item                                 | Estimate                                        |
| ------------------------------------ | ----------------------------------------------- |
| NAT gateway                          | $0.045 per hour, $0.045 per GB                  |
| Application load balancer            | $0.0225 per hour, $0.008 per capacity unit hour |
| Public IPv4 address                  | $0.005 per hour                                 |
| Fargate (x86)                        | $0.04048 per vCPU hour, $0.004445 per GB hour   |
| RDS PostgreSQL db.t4g.micro / medium | $0.016 / $0.065 per hour, doubled for Multi-AZ  |
| RDS gp3 storage                      | $0.115 per GB month, doubled for Multi-AZ       |
| WAF                                  | $5 per web ACL, $1 per rule, $0.60 per million  |
| Secrets Manager / KMS key            | $0.40 per secret / $1 per key                   |
| CloudWatch                           | $0.50 per GB of logs, $0.10 per alarm           |

### Monthly estimate per stage (all unverified estimates)

| Component                                   | Staging (USD, est.) | Production (USD, est.) |
| ------------------------------------------- | ------------------: | ---------------------: |
| NAT gateways (1 / 2) and data processed     |                  33 |                     68 |
| Load balancer                               |                  17 |                     22 |
| Public IPv4 addresses (3 / 4)               |                  11 |                     15 |
| Fargate: web and worker                     |                  18 |                     45 |
| RDS instance and storage                    |                  14 |                    106 |
| WAF (ACL, 4 rules, requests)                |                  10 |                     12 |
| Secrets Manager (5 secrets) and KMS         |                   3 |                      3 |
| CloudWatch logs, alarms, Container Insights |                   2 |                     14 |
| ECR, S3, SQS, Cognito                       |                   1 |                      3 |
| **Total (unverified estimate)**             |       **about 109** |          **about 288** |

### What moves the number

- The NAT gateways, load balancer and addresses are a fixed floor of about $60 (staging) and $105 (production)
  whatever the traffic. Destroying staging when idle is the largest saving there.
- Production web scaling to 6 tasks adds about $18 per extra task per month (estimate).
- t4g instances in unlimited mode are charged extra for sustained CPU above their baseline.
- Database backups beyond the allocated storage, manual snapshots, and Cognito beyond its free allowance of
  monthly active users are billed on top.
