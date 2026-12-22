#!/usr/bin/env bash
# Run the one-off migration task of a stage and wait for it. Usage: infra/scripts/run-migration.sh staging
# Needs the AWS CLI with credentials and region for the account, after the Platform stack has been deployed.
set -euo pipefail

stage="${1:?usage: run-migration.sh <staging|production>}"
case "$stage" in
  staging | production) ;;
  *) echo "unknown stage: $stage" >&2; exit 2 ;;
esac

output() {
  aws cloudformation describe-stacks --stack-name "TextTorta-${stage}-Platform" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

cluster="$(output ClusterName)"
definition="$(output MigrationTaskDefinitionArn)"
subnets="$(output AppSubnetIds)"
group="$(output MigrationSecurityGroupId)"
log_group="$(output MigrationLogGroup)"

task="$(aws ecs run-task --cluster "$cluster" --task-definition "$definition" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${subnets}],securityGroups=[${group}],assignPublicIp=DISABLED}" \
  --query 'tasks[0].taskArn' --output text)"
if [ -z "$task" ] || [ "$task" = "None" ]; then
  echo "the migration task could not be started" >&2
  exit 1
fi
echo "migration task: $task"
aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"

code="$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" \
  --query 'tasks[0].containers[0].exitCode' --output text)"
aws logs tail "$log_group" --since 30m || true
if [ "$code" != "0" ]; then
  echo "migration failed (exit code $code); do not deploy the service" >&2
  exit 1
fi
echo "migration succeeded"
