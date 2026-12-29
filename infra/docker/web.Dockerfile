# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f infra/docker/web.Dockerfile .
# The image runs the web app (default) and carries the migration entrypoint (/app/migrate.mjs, with
# db/migrations), which .github/workflows/deploy-render.yml runs before it deploys to Render.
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
COPY infra/docker infra/docker
# One self-contained file: the standalone output does not hold every package the migration step imports. pg is
# CommonJS, hence the require shim; pg-native is its optional, unused binding.
RUN npm run build --workspace @texttorta/web \
    && npx esbuild infra/docker/migrate-main.ts --bundle --platform=node --format=esm --target=node22 \
        --external:pg-native \
        --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
        --outfile=dist/migrate.mjs

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /src/apps/web/.next/standalone ./
COPY infra/docker/db-env.mjs ./
COPY --from=build /src/dist/migrate.mjs ./
COPY db/migrations ./db/migrations
# Certificate authorities of Amazon RDS, for sslmode=verify-full.
# Pinned: the build fails when AWS changes the bundle. Check the new one and update the checksum in both images.
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
USER 1000:1000
EXPOSE 3000
CMD ["node", "--import", "/app/db-env.mjs", "apps/web/server.js"]
