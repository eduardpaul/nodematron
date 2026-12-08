# syntax=docker/dockerfile:1
# The runtime as an image: the framework (runtime/, integrations/, studio/, tools/) on Bun. Your
# automations are not in it: mount them at /app/services (see docker-compose.example.yml and
# docs/getting-started.md). The container keeps no state: services' state, store and durable timers
# are retained messages on the broker.
#
#   docker build -t nodematron:dev .                     the runtime and the studio (default)
#   docker build -t nodematron:slim --target slim .      the runtime only (no studio: smaller)
#   docker buildx build --platform linux/arm64,linux/amd64 -t <registry>/nodematron:<tag> --push .
#     (add --label org.opencontainers.image.source=https://github.com/<owner>/<repo> so the
#     registry links the image to its repository)
#
# Nothing here is specific to an architecture: packages with native code are installed for the
# platform being built (oxc-parser and TypeScript 7 pick their binary from optionalDependencies).
ARG BUN_VERSION=1.4.5

# ---- packages the runtime needs (package.json "dependencies": mqtt, rxjs). Your services' own
# packages are not here: they are installed from services/package.json when the container starts.
# node_modules/nodematron is /app: the framework by its package name, for Node and TypeScript
# (`import … from "nodematron"`; Bun: runtime/pin.ts).
FROM oven/bun:${BUN_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN bun install --frozen-lockfile --production --ignore-scripts --omit=optional \
 && find node_modules -name "*.map" -type f -delete \
 && ln -s .. node_modules/nodematron

# ---- and the studio's (devDependencies): Monaco (only its min/ build is served), oxc-parser
# (reading the services' code), TypeScript 7 native (checking a file before it is saved).
FROM oven/bun:${BUN_VERSION}-alpine AS studio-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN bun install --frozen-lockfile --ignore-scripts \
 && rm -rf node_modules/typescript5 node_modules/@biomejs node_modules/monaco-editor/esm node_modules/monaco-editor/dev \
           node_modules/monaco-editor/min-maps \
 && find node_modules -name "*.map" -type f -delete \
 && ln -s .. node_modules/nodematron

# ---- the framework's files (what .dockerignore lets in), shared by both images
FROM oven/bun:${BUN_VERSION}-alpine AS base
WORKDIR /app
ENV HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8780 \
    SECRETS_DIR=/run/secrets \
    TYPES_OUT=/app/services/services.d.ts \
    DATA_DIR=/app/data
LABEL org.opencontainers.image.title="nodematron" \
      org.opencontainers.image.description="Home automations as TypeScript services on MQTT 5: the runtime and the studio. Mount your services at /app/services."
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/nodematron
# `docker compose exec nodematron ctl ls`, `… studio-url`: the same script
RUN ln -s nodematron /usr/local/bin/ctl && ln -s nodematron /usr/local/bin/studio-url
# /app/.run: the studio's caches and its token when none is given. /app/data (DATA_DIR): what does
# not fit a retained message and must outlive a restart (the trace's hours); mount a volume there to
# keep it across containers. Both writable by any uid, for a container run with `user:` as the owner
# of ./services. Nothing else is written outside /app/services.
RUN mkdir -p /app/services /app/.run /app/data && chown bun:bun /app/services \
 && chmod 1777 /app/.run /app/data
EXPOSE 8780
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD [ "$HTTP_PORT" = 0 ] || wget -q -O /dev/null "http://127.0.0.1:${HTTP_PORT}/healthz" || exit 1
ENTRYPOINT ["nodematron"]
CMD ["run"]

FROM base AS slim
COPY --from=deps /app/node_modules /app/node_modules
COPY package.json tsconfig.json ./
COPY runtime runtime
COPY integrations integrations
COPY tools tools
COPY test test
COPY testdata testdata
COPY starter starter
USER bun

FROM base AS full
COPY --from=studio-deps /app/node_modules /app/node_modules
COPY package.json tsconfig.json ./
COPY runtime runtime
COPY integrations integrations
COPY tools tools
COPY test test
COPY testdata testdata
COPY starter starter
COPY studio studio
USER bun
