# Deployment

**Status: implemented and synthesised, not deployed. Blocked on an AWS account.** Nothing in this document has
been run against AWS. `cdk synth`, the template assertions, the container builds and a local run of the images
against a TLS-only PostgreSQL 16 have been run; `cdk bootstrap`, `cdk deploy`, the deploy workflow, the AWS CLI
commands and the IAM policy below have not.

## What gets created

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

Both stages run the application with `TT_ENV=production`, so both require Cognito and `sslmode=verify-full`.
Put the stages in separate AWS accounts if you can.

Synthesis needs no credentials:

```
npm ci
npm -w infra run synth                          # both stages
npm -w infra run synth -- -c stage=staging      # one stage
npm -w infra test                               # template and helper tests
```

## Bootstrap (once per account and region)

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

## First deploy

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

## Database migrations

`infra/scripts/run-migration.sh <stage>` starts the one-off task `texttorta-<stage>-migrate` (the worker image
running `/app/migrate.mjs`), waits for it, prints its log and fails if it failed. It applies `db/migrations` as
the database owner and then creates or updates the logins `tt_app_login` and `tt_system_login` from their
secrets, sending PostgreSQL only SCRAM verifiers, never the passwords. It is safe to run again. The underlying
call is `aws ecs run-task` with the cluster, task definition, subnets and security group from the Platform
stack outputs.

Run it before the services are updated, always (`docs/ARCHITECTURE.md`, deploy order). Take a manual snapshot
before a production release that contains a migration.

## Web application firewall

In both stages WAF blocks `TRACE`, public requests to `/api/ready` and more than 2000 requests per 5 minutes
from one address. The AWS common rule set blocks in production, except that the body size rule only counts. In
staging the whole rule set only counts: read the sampled requests and metrics there for false positives. A
change that the rule set would block in production is therefore not blocked in staging.

## Secrets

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

## Messaging

Web and worker are given the same `MESSAGING_PROVIDER` and `LIVE_SENDING_ENABLED`, `none` and `false` unless
set. The Telnyx adapter is implemented, not verified against the live API, and no account exists yet. To
connect it, first store all three Telnyx secrets above (the placeholders hold random text, and startup refuses
it as a public key), then set the GitHub environment variable `MESSAGING_PROVIDER=telnyx` (or pass
`-c messagingProvider=telnyx`) and run the Deploy workflow. Only then do the tasks receive the secrets. Point
Telnyx webhooks at `https://<domain>/api/webhooks/telnyx`. Leave `LIVE_SENDING_ENABLED` off until Telnyx and
10DLC approval exist; each agency also needs `agency_messaging.sending_approved`.

A rollback uses the same two variables, so it keeps the messaging settings.

## Rollback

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

## Removing staging

`cdk destroy` of the Service, Platform and Registry stacks. Uploaded imports are deleted with the bucket. A final
database snapshot, the KMS key that encrypts it and the ECR repositories remain and cost money until deleted by
hand; delete the key only after the snapshot. The Platform and Service stacks can be created again afterwards.
The repository names are fixed, so either keep the Registry stack or delete the two repositories before
deploying it again. Production refuses deletion while protection is on.

## Known limits

- Not deployed: quotas, IAM sufficiency, the Cognito sign-in flow and health checks are unproven against AWS.
- No load balancer access logs, WAF logs or VPC flow logs.
- WAF and the ALB do not cut off a slowly sent request body (see "Request bodies" in `docs/ARCHITECTURE.md`).
- Cognito sends email with its built-in sender, which has a low daily limit. Configure SES before real use.
- The images download the Amazon RDS certificate bundle at build time, so a build needs that host. Its SHA-256
  is pinned in both Dockerfiles: when AWS changes the bundle, builds fail until the checksum is updated.
- The worker is still a stub; the queue and the bucket exist but nothing uses them yet.
