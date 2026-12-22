#!/usr/bin/env bash
# Deploy one stack of a stage. Usage: STAGE=staging IMAGE_TAG=<sha> DOMAIN_NAME=... CERTIFICATE_ARN=... \
#   infra/scripts/cdk-deploy.sh <Registry|Platform|Service>
# Optional: HOSTED_ZONE_ID and HOSTED_ZONE_NAME (creates the DNS alias), ALARM_EMAIL, MESSAGING_PROVIDER
# (none or telnyx) and LIVE_SENDING_ENABLED (true or false); both default to off.
set -euo pipefail

stack="${1:?usage: cdk-deploy.sh <Registry|Platform|Service>}"
: "${STAGE:?}" "${IMAGE_TAG:?}" "${DOMAIN_NAME:?}" "${CERTIFICATE_ARN:?}"

context=(
  -c "stage=${STAGE}"
  -c "imageTag=${IMAGE_TAG}"
  -c "domainName=${DOMAIN_NAME}"
  -c "certificateArn=${CERTIFICATE_ARN}"
)
if [ -n "${HOSTED_ZONE_ID:-}" ] && [ -n "${HOSTED_ZONE_NAME:-}" ]; then
  context+=(-c "hostedZoneId=${HOSTED_ZONE_ID}" -c "hostedZoneName=${HOSTED_ZONE_NAME}")
fi
if [ -n "${ALARM_EMAIL:-}" ]; then
  context+=(-c "alarmEmail=${ALARM_EMAIL}")
fi
if [ -n "${MESSAGING_PROVIDER:-}" ]; then
  context+=(-c "messagingProvider=${MESSAGING_PROVIDER}")
fi
if [ -n "${LIVE_SENDING_ENABLED:-}" ]; then
  context+=(-c "liveSendingEnabled=${LIVE_SENDING_ENABLED}")
fi

cd "$(dirname "$0")/.."
npx cdk deploy "TextTorta-${STAGE}-${stack}" --exclusively --require-approval never "${context[@]}"
