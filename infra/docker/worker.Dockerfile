# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f infra/docker/worker.Dockerfile .
# The same image runs the worker (default) and the one-off migration task (/app/migrate.mjs).
# Base image: node:22-bookworm-slim, pinned by digest.

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS manifests
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY infra/package.json infra/

FROM manifests AS build
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund --workspace @texttorta/worker --workspace @texttorta/core --include-workspace-root
COPY tsconfig.json tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/worker apps/worker
COPY infra/docker infra/docker
RUN npm run build --workspace @texttorta/worker \
    && npx esbuild infra/docker/migrate-main.ts --bundle --platform=node --format=esm --target=node22 \
        --external:pg --external:pg-connection-string --external:pino --external:zod --outfile=dist/migrate.mjs

FROM manifests AS dependencies
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund --omit=dev --workspace @texttorta/worker

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /src/node_modules ./node_modules
# Lets Node treat main.js as an ES module.
COPY apps/worker/package.json ./
COPY --from=build /src/apps/worker/dist/main.js ./main.js
COPY --from=build /src/dist/migrate.mjs ./
COPY db/migrations ./db/migrations
COPY infra/docker/db-env.mjs ./
# Pinned: the build fails when AWS changes the bundle. Check the new one and update the checksum in both images.
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER 1000:1000
CMD ["node", "--import", "/app/db-env.mjs", "main.js"]
