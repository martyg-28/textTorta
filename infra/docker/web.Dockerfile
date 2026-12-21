# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f infra/docker/web.Dockerfile .
# Base image: node:22-bookworm-slim, pinned by digest.

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /src
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY infra/package.json infra/
# The secret is an optional extra certificate authority for builds behind a TLS-intercepting proxy.
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund --workspace @texttorta/web --workspace @texttorta/core --include-workspace-root
COPY tsconfig.json tsconfig.base.json ./
COPY scripts scripts
COPY packages/core packages/core
COPY apps/web apps/web
# Read by the post-build step, which fingerprints the sources.
COPY db db
RUN npm run build --workspace @texttorta/web

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /src/apps/web/.next/standalone ./
COPY infra/docker/db-env.mjs ./
# Certificate authorities of Amazon RDS, for sslmode=verify-full.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER 1000:1000
EXPOSE 3000
CMD ["node", "--import", "/app/db-env.mjs", "apps/web/server.js"]
