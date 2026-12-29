# Deployment

There are two ways to host TextTorta. **Render + Neon + Auth0 is the default** (cheap, little to set up, one
agency). The AWS CDK app remains as an alternative.

**Status of both: implemented, not deployed.** The default path is implemented and container-tested: the two images
were built and run against a throwaway TLS-only PostgreSQL 16 (migration twice with the workflow's script, login creation,
`/api/health` and `/api/ready` 200, worker start). It has **not** been run on real Render, Neon or Auth0: that is blocked on accounts.
What the steps below say about those three services comes from their documentation or general knowledge and is
unverified until the [required check](#required-check-on-real-accounts) has passed.

**Open question before any real data.** If the agency's contact data or message texts count as health information
(PHI), then Render, Neon, Auth0 and Telnyx each need a signed business associate agreement. As far as is known only
their higher-priced plans offer one, which changes the choice and the cost. Answer this first.

## Render + Neon + Auth0 (default)

| Part                 | Service                                              | Declared in   |
| -------------------- | ---------------------------------------------------- | ------------- |
| Web app and worker   | Render, Starter instances (never Free), Virginia     | `render.yaml` |
| PostgreSQL 16        | Neon, Launch plan, AWS `us-east-1`, no scale to zero | the console   |
| Sign-in              | Auth0, free tier                                     | the dashboard |
| Sign-up verification | An SMTP provider (for example Resend or Postmark)    | Auth0         |

Costs (unverified estimates) are in [`costs/infrastructure.md`](costs/infrastructure.md).

### 1. Neon

1. Create a project: PostgreSQL **16**, region AWS US East (N. Virginia), Launch plan. Turn **scale to zero off**
   on the production branch: the worker polls every second, so the database never sleeps anyway, and the Free
   plan's compute allowance would run out during the month.
2. In the console, create a role named `tt_owner` and then a database named `texttorta` **owned by** it. A
   console-created role is a member of `neon_superuser` (documented as `CREATEDB`, `CREATEROLE`, `BYPASSRLS`,
   `REPLICATION`). The migrations run as this role. Its row access does not change: the tables already have a
   policy that lets their owner see every row, and the owner is never used at runtime.
3. **Do not create `tt_app_login` or `tt_system_login` in the console.** A console role is an administrator, and
   the migration step refuses to adopt one. The step creates both, each a member of exactly one group role.
4. Use the **direct** host name (without `-pooler`) as `DB_HOST`. Migrations hold a session advisory lock, which a
   transaction pooler does not keep.
5. Always migrate as `tt_owner`. PostgreSQL 16 lets a role grant `tt_app` / `tt_system`, or change a login's
   password, only if it holds the `ADMIN` option, which the role that created them receives.

**Passwords.** Neon refuses a password below about 60 bits of entropy, and refuses pre-hashed (SCRAM) passwords, so
the migration step runs with `DB_PASSWORD_ENCODING=plain`: it sends a login's password inside the verified TLS
connection, and Neon hashes it. It does so only when the login is new or cannot connect with the password (a
rotation). Neon's documented default `log_statement=none` keeps it out of server logs, but `pg_stat_statements`
records the statement text, readable by administrator roles; after creating or rotating a login you can run
`SELECT pg_stat_statements_reset();` as `tt_owner`. Generate long ones, for example
`echo "Tt1-$(openssl rand -hex 24)"`. Long random passwords are also the protection of the public database endpoint,
because Neon's IP allowlist is a paid feature.

TLS: the connection is always `sslmode=verify-full`, checked against the certificate authorities bundled with Node,
which include the ISRG roots Neon chains to. Nothing to configure.

### 2. Auth0

1. Create a **Regular Web Application**. Set its token endpoint authentication method to **Client Secret (Basic)**
   and keep ID tokens signed with RS256.
2. Allowed Callback URLs: `https://<host>/api/auth/callback`. Allowed Logout URLs: `https://<host>`.
3. Configure your own SMTP provider (Branding, Email Provider) and leave email verification on. Accepting an invite
   requires a verified address, and Auth0's built-in sender is for testing only.
4. Values for Render (the app asks for the scopes `openid email`):

| Variable             | Value                                                                         |
| -------------------- | ----------------------------------------------------------------------------- |
| `AUTH_ISSUER`        | `https://<tenant>.<region>.auth0.com/`, **with** the trailing slash           |
| `AUTH_CLIENT_ID`     | The application's client id                                                   |
| `AUTH_CLIENT_SECRET` | The application's client secret                                               |
| `AUTH_LOGOUT_URL`    | `https://<tenant>.<region>.auth0.com/v2/logout` (used to end Auth0's session) |

With an Auth0 custom domain, also set `AUTH_ISSUER_CUSTOM_DOMAIN=login.example.com` on the web service and use that
domain in `AUTH_ISSUER` and `AUTH_LOGOUT_URL`. **Choose the issuer before real users sign in.** A user is the pair
(issuer, subject), so changing `AUTH_ISSUER` later makes every person a new user with no memberships, unless an
operator updates `users.auth_issuer` in the same release.

A production process accepts an issuer only if it is an Auth0 tenant, a Cognito user pool or on the named custom
domain, and refuses to start otherwise. The log names the rule: `missing`, `https_required`, `loopback_issuer` (the
test issuer, or anything on the machine itself), `issuer_form` (for example a missing trailing slash) or
`issuer_not_allowed`.

### 3. GitHub: the deploy workflow

`.github/workflows/deploy-render.yml` builds the web image, runs its migration entrypoint against Neon (as
`tt_owner`, `sslmode=verify-full`) and then calls the deploy hook of the web service and of the worker, for the same
commit. The owner password is kept here and nowhere else.

In the repository settings create the environment `render-production` (and `render-staging`, if there is a second
set of Neon and Render resources). **Protect it:** required reviewers, and deployment branches limited to `main`.

| In the environment          | Kind     | Value                                                       |
| --------------------------- | -------- | ----------------------------------------------------------- |
| `DB_HOST`                   | variable | Neon's **direct** host name (no `-pooler`)                  |
| `DB_NAME`                   | variable | Optional, default `texttorta`                               |
| `DB_OWNER_USER`             | variable | Optional, default `tt_owner`                                |
| `AUTH_ISSUER`               | variable | The same value as on the web service                        |
| `DB_OWNER_PASSWORD`         | secret   | The `tt_owner` password                                     |
| `DB_APP_PASSWORD`           | secret   | The same value as `DB_APP_PASSWORD` on both Render services |
| `DB_SYSTEM_PASSWORD`        | secret   | The same value as `DB_SYSTEM_PASSWORD` on both services     |
| `RENDER_WEB_DEPLOY_HOOK`    | secret   | Web service, Settings, Deploy Hook (after step 4)           |
| `RENDER_WORKER_DEPLOY_HOOK` | secret   | Worker, Settings, Deploy Hook (after step 4)                |

To also deploy every merge to `main` automatically, set the **repository** variable `RENDER_AUTO_DEPLOY_STAGE` to
`production` (or `staging`). The workflow then runs after CI has passed for the push, and still waits for the
environment's reviewers. Unset, it runs only by hand (Actions, Deploy (Render), Run workflow). Either way GitHub
offers the workflow only once the file is on the default branch.

### 4. First deploy, in this order

1. Set up Neon, Auth0 and the GitHub environment (everything above except the two hooks).
2. Run the workflow with `migrate_only` ticked. It applies the migrations and creates the two logins.
3. In Render: New, Blueprint, and choose this repository. Render reads `render.yaml` and asks for every
   `sync: false` value. `APP_BASE_URL` is the public origin (`https://<name>.onrender.com` or your domain) and
   `AUTH_REDIRECT_URI` is that plus `/api/auth/callback`. Generate `SESSION_SECRET` with `openssl rand -base64 48`.
   Give both services the same `DB_HOST`, `DB_APP_PASSWORD` and `DB_SYSTEM_PASSWORD`. Creating the Blueprint builds
   and starts both services. If step 2 was skipped, expect the worker to crash-loop (and the web service not to be
   ready) until the logins exist; run the workflow to create them.
4. Copy each service's deploy hook into the GitHub environment.
5. Check readiness (below), then `https://<host>/api/health`, sign up and sign in.

A later release: merge to `main`, wait for CI, run the workflow (or approve the automatic run), watch both deploys
in Render, then check readiness. The services never deploy by themselves (`autoDeployTrigger: off`). A failed
migration stops the workflow before either hook. The previous release keeps working on the migrated database while
the new one rolls out.

### Readiness check

Render routes traffic on `/api/health`, which is liveness only, so a database outage does not restart the one
instance. That means a deploy can go live with a broken database connection, and the workflow cannot see it: it only
requests the deploys. So **after every deploy** open the web service's Shell and run (the image has no `curl`):

```
node -e 'fetch(`http://127.0.0.1:${process.env.PORT}/api/ready`).then(async r=>{console.log(r.status,await r.text());process.exit(r.ok?0:1)})'
```

It prints `200 {"status":"ready"}`. `/api/ready` is not public: with `READY_LOCAL_ONLY=true` it answers only requests
addressed to the instance itself, and `https://<host>/api/ready` is a 404.

### Operating it

- **Secrets** live in each Render service's environment and in the GitHub environment, not in environment groups or
  the repository. Neither service holds the database owner password.
- **Rotating a database password:** change the GitHub secret and run the workflow with `migrate_only` ticked (it sets
  the new password), then change it on both services and deploy them. New connections from the old instances fail
  in between.
- **Messaging** is off (`MESSAGING_PROVIDER=none`, `LIVE_SENDING_ENABLED=false`). Change these in `render.yaml`, on
  both services with the same values (a Blueprint sync overwrites dashboard edits of values written in the file),
  and add the three `TELNYX_*` variables as `sync: false`.
- **Rollback:** Render can redeploy an earlier build. Migrations are forward-only and stay applied. The release just
  before migration `0034` can still sign people in (under the issuer configured when it ran); earlier ones may not
  work. To recover data, use Neon's point-in-time restore (its window depends on the plan) into a new branch and
  point `DB_HOST` at it, on both services and in GitHub.

### Required check on real accounts

Not done yet, and required before the default path is called working:

1. Run the workflow once, then again. The first migration log ends `migrations complete` and `login roles
provisioned`; the second says `applied_count` 0 and ends the same way.
2. Each deploy hook starts a deploy of the commit that was migrated (the commit of the workflow run).
3. The readiness command above answers `ready`, and the public URL of `/api/ready` answers 404.
4. Sign up, receive the verification email, sign in, sign out, and accept an invite.

Unverified until then: that a Neon console role may create the two logins as written; that Neon accepts the
passwords; Render's handling of `render.yaml`, the deploy hooks, their `ref` parameter and the `Host` header; the
workflow itself, which has never run; and Auth0's token endpoint and logout behaviour.

Not provided on this path: a web application firewall or request rate limiting (rate limiting is not built at all),
alarms, a second web instance, or a private network between the services and the database.

## AWS (alternative)

**Status: implemented and synthesised, not deployed. Blocked on an AWS account.** Nothing in this section has been
run against AWS. `cdk synth`, the template assertions, the container builds and a local run of the images against a
TLS-only PostgreSQL 16 have been run; `cdk bootstrap`, `cdk deploy`, the deploy workflow, the AWS CLI commands and
the IAM policy below have not. The tasks set `DB_CA_PATH=/app/rds-ca.pem`, so the database is verified against the
Amazon RDS certificate authorities only.

### What gets created

The CDK app is in `infra/`. Each stage (`staging`, `production`) has three stacks:

| Stack                        | Contents                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `TextTorta-<stage>-Registry` | ECR repositories `texttorta-<stage>/web` and `/worker`                                                |
| `TextTorta-<stage>-Platform` | VPC, RDS PostgreSQL 16, secrets, Cognito, S3, SQS and DLQ, ECS cluster, IAM, logs, the migration task |
| `TextTorta-<stage>-Service`  | ALB, web and worker Fargate services, WAF, alarms and their SNS topic, optionally a DNS alias         |

|                     | staging                | production                         |
| ------------------- | ---------------------- | ---------------------------------- |
| NAT gateways        | 1                      | 2                                  |
| Database            | db.t4g.micro, one zone | db.t4g.medium, Multi-AZ            |
| Backups             | 7 days                 | 14 days                            |
| Deletion protection | no                     | database, load balancer, user pool |
| Web tasks           | 1 (up to 2), 0.25 vCPU | 2 (up to 6), 0.5 vCPU              |
| Log retention       | 30 days                | 90 days                            |

Both stages run the application with `TT_ENV=production`, so both require an allowed issuer (here Cognito) and `sslmode=verify-full`.
Put the stages in separate AWS accounts if you can.

Synthesis needs no credentials:

```
npm ci
npm -w infra run synth                          # both stages
npm -w infra run synth -- -c stage=staging      # one stage
npm -w infra test                               # template and helper tests
```

### Bootstrap (once per account and region)

1. Choose a region. Create or pick a public host name per stage, for example `app.example.com`.
2. Request an ACM certificate for that name **in the same region** and validate it.
3. `cd infra && npx cdk bootstrap aws://<account-id>/<region>`
4. Add GitHub as an OIDC provider in IAM (`https://token.actions.githubusercontent.com`, audience
   `sts.amazonaws.com`).
5. Create the deploy role with this trust policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:<owner>/<repository>:environment:<stage>"
        }
      }
    }
  ]
}
```

and this permissions policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::<account-id>:role/cdk-hnb659fds-*-<account-id>-<region>"
    },
    { "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
    {
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:CompleteLayerUpload",
        "ecr:DescribeImages",
        "ecr:GetDownloadUrlForLayer",
        "ecr:InitiateLayerUpload",
        "ecr:PutImage",
        "ecr:UploadLayerPart"
      ],
      "Resource": "arn:aws:ecr:<region>:<account-id>:repository/texttorta-<stage>/*"
    },
    {
      "Effect": "Allow",
      "Action": "cloudformation:DescribeStacks",
      "Resource": "arn:aws:cloudformation:<region>:<account-id>:stack/TextTorta-<stage>-*/*"
    },
    {
      "Effect": "Allow",
      "Action": "ecs:RunTask",
      "Resource": "arn:aws:ecs:<region>:<account-id>:task-definition/texttorta-<stage>-migrate:*"
    },
    {
      "Effect": "Allow",
      "Action": "ecs:DescribeTasks",
      "Resource": "arn:aws:ecs:<region>:<account-id>:task/texttorta-<stage>/*"
    },
    {
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": [
        "arn:aws:iam::<account-id>:role/texttorta-<stage>-migrate-task",
        "arn:aws:iam::<account-id>:role/texttorta-<stage>-migrate-exec"
      ],
      "Condition": { "StringEquals": { "iam:PassedToService": "ecs-tasks.amazonaws.com" } }
    },
    {
      "Effect": "Allow",
      "Action": ["logs:FilterLogEvents", "logs:GetLogEvents"],
      "Resource": "arn:aws:logs:<region>:<account-id>:log-group:/texttorta/<stage>/migrate:*"
    }
  ]
}
```

`iam:PassRole` covers only the two roles of the migration task, which the workflow starts itself. The roles of
the web and worker tasks are passed by CloudFormation, under the CDK bootstrap roles. IAM role names are global,
so the same stage cannot be deployed to two regions of one account.

The CDK bootstrap roles that the first statement allows are powerful (by default the CloudFormation execution
role is an administrator). Protect the GitHub environments accordingly.

6. In the repository settings create the environments `staging` and `production`. Give `production` required
   reviewers. In each, set these **variables** (none is a secret):

| Variable                             | Value                                                |
| ------------------------------------ | ---------------------------------------------------- |
| `AWS_ROLE_ARN`                       | The deploy role                                      |
| `AWS_REGION`                         | The region                                           |
| `DOMAIN_NAME`                        | Public host name, lower case                         |
| `CERTIFICATE_ARN`                    | The ACM certificate                                  |
| `HOSTED_ZONE_ID`, `HOSTED_ZONE_NAME` | Optional: Route 53 zone in which to create the alias |
| `ALARM_EMAIL`                        | Optional: alarm recipient (confirm the SNS email)    |

### First deploy

Run the **Deploy** workflow (Actions, Deploy, Run workflow) for `staging`. It deploys the Registry stack, builds
and pushes both images tagged with the commit SHA, deploys the Platform stack, runs the migration task, then
deploys the Service stack. Production runs only from `main`; from any other branch the run fails.

If the first **production** create fails, the rollback can leave resources behind that are retained on purpose
and have fixed names, and the next attempt fails with "already exists". Check for them and delete them before
retrying: the secrets `texttorta-production/*` (use
`aws secretsmanager delete-secret --force-delete-without-recovery`, or the name stays taken for days), the log
groups `/texttorta/production/*` and `/aws/rds/instance/texttorta-production/postgresql`, the database instance
`texttorta-production` (turn deletion protection off first), and the `texttorta-production/*` ECR repositories
if the Registry stack was the one that failed. Retained resources without fixed names (KMS key, import bucket,
user pool) do not block a retry but stay until deleted. Do this only for a create that never held data.

Then, if you did not set the hosted zone variables, point the host name at the `LoadBalancerDnsName` output of
the Service stack (CNAME or alias). Check `https://<host>/api/health`, then register an account and sign in.
`/api/ready` is deliberately blocked from the internet by WAF; the load balancer checks it directly.

The same from a shell with AWS credentials, from the repository root:

```
export STAGE=staging AWS_REGION=<region> IMAGE_TAG=$(git rev-parse HEAD)
export DOMAIN_NAME=<host> CERTIFICATE_ARN=<arn>
infra/scripts/cdk-deploy.sh Registry
# log in to ECR, then build and push both images (see .github/workflows/deploy.yml)
infra/scripts/cdk-deploy.sh Platform
infra/scripts/run-migration.sh "$STAGE"       # must succeed before the next step
infra/scripts/cdk-deploy.sh Service
```

### Database migrations

`infra/scripts/run-migration.sh <stage>` starts the one-off task `texttorta-<stage>-migrate` (the worker image
running `/app/migrate.mjs`), waits for it, prints its log and fails if it failed. It applies `db/migrations` as
the database owner and then creates or updates the logins `tt_app_login` and `tt_system_login` from their
secrets, sending PostgreSQL only SCRAM verifiers, never the passwords. It is also given the user pool's `AUTH_ISSUER`,
which migration `0034` needs when users already exist. It is safe to run again. The underlying
call is `aws ecs run-task` with the cluster, task definition, subnets and security group from the Platform
stack outputs.

Run it before the services are updated, always (`docs/ARCHITECTURE.md`, deploy order). Take a manual snapshot
before a production release that contains a migration.

### Web application firewall

In both stages WAF blocks `TRACE`, public requests to `/api/ready` and more than 2000 requests per 5 minutes
from one address. The AWS common rule set blocks in production, except that the body size rule only counts. In
staging the whole rule set only counts: read the sampled requests and metrics there for false positives. A
change that the rule set would block in production is therefore not blocked in staging.

### Secrets

All are in Secrets Manager. In production they are named `texttorta-production/<secret>`. In staging the names
are generated, so that the stack can be removed and created again; the ARNs are outputs of the Platform stack
(`AppLoginSecretArn`, `SystemLoginSecretArn`, `SessionSecretArn`, `ProviderApiKeySecretArn`, `TelnyxPublicKeySecretArn`,
`TelnyxProfileIdSecretArn`). No value is in the
repository or in a template.

| Secret                        | Set by    | Notes                                                      |
| ----------------------------- | --------- | ---------------------------------------------------------- |
| Database owner (RDS)          | generated | Used only by the migration task                            |
| `db/tt_app_login`             | generated | Rotate: change the value, run the migration task, redeploy |
| `db/tt_system_login`          | generated | Same                                                       |
| `session-secret`              | generated | See below                                                  |
| `provider-api-key`            | **you**   | Placeholder for `TELNYX_API_KEY`                           |
| `telnyx-public-key`           | **you**   | Placeholder for `TELNYX_PUBLIC_KEY`                        |
| `telnyx-messaging-profile-id` | **you**   | Placeholder for `TELNYX_MESSAGING_PROFILE_ID`              |

```
# <secret-id>: texttorta-production/provider-api-key, or in staging the ProviderApiKeySecretArn output
aws secretsmanager put-secret-value --secret-id <secret-id> --secret-string file://key.txt
```

Changed secrets reach running tasks only when tasks are replaced
(`aws ecs update-service --cluster texttorta-<stage> --service texttorta-<stage>-web --force-new-deployment`).
Between changing a database password and replacing the tasks, new database connections fail, so do both
together. `SESSION_SECRET_PREVIOUS` is not wired into the task definition: changing `session-secret` signs
everyone out. No automatic rotation is configured.

### Messaging

Web and worker are given the same `MESSAGING_PROVIDER` and `LIVE_SENDING_ENABLED`, `none` and `false` unless
set. The Telnyx adapter is implemented, not verified against the live API, and no account exists yet. To
connect it, first store all three Telnyx secrets above (the placeholders hold random text, and startup refuses
it as a public key), then set the GitHub environment variable `MESSAGING_PROVIDER=telnyx` (or pass
`-c messagingProvider=telnyx`) and run the Deploy workflow. Only then do the tasks receive the secrets. Point
Telnyx webhooks at `https://<domain>/api/webhooks/telnyx`. Leave `LIVE_SENDING_ENABLED` off until Telnyx and
10DLC approval exist; each agency also needs `agency_messaging.sending_approved`.

A rollback uses the same two variables, so it keeps the messaging settings.

### Rollback

- **Failed deployment:** the ECS circuit breaker returns a service to its previous task definition, and
  CloudFormation rolls the stack back.
- **Bad release:** run the Deploy workflow with `rollback_image_tag` set to the last good commit SHA. Only the
  Service stack is deployed, with the old images. No build, platform change or migration happens. ECR keeps the
  last 30 images per repository.
- **Database:** migrations are forward-only. The previous application version is meant to work on the new
  schema; otherwise write a new migration. To recover data, restore a snapshot or point in time to a new
  instance (`docs/ARCHITECTURE.md`, migration policy). Replacing the instance this stack manages is a manual,
  planned operation.
- **Infrastructure change:** revert the commit and deploy again. If a change removes a value that one stack
  passes to another, CloudFormation refuses it while the other stack still uses it; remove the use first.

### Removing staging

`cdk destroy` of the Service, Platform and Registry stacks. Uploaded imports are deleted with the bucket. A final
database snapshot, the KMS key that encrypts it and the ECR repositories remain and cost money until deleted by
hand; delete the key only after the snapshot. The Platform and Service stacks can be created again afterwards.
The repository names are fixed, so either keep the Registry stack or delete the two repositories before
deploying it again. Production refuses deletion while protection is on.

### Known limits

- Not deployed: quotas, IAM sufficiency, the Cognito sign-in flow and health checks are unproven against AWS.
- No load balancer access logs, WAF logs or VPC flow logs.
- WAF and the ALB do not cut off a slowly sent request body (see "Request bodies" in `docs/ARCHITECTURE.md`).
- Cognito sends email with its built-in sender, which has a low daily limit. Configure SES before real use.
- The images download the Amazon RDS certificate bundle at build time, so a build needs that host. Its SHA-256
  is pinned in both Dockerfiles: when AWS changes the bundle, builds fail until the checksum is updated.
- The worker is still a stub; the queue and the bucket exist but nothing uses them yet.
