# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder

WORKDIR /app

# Copy manifest first so npm ci is cached separately from source changes.
# --ignore-scripts here too: "prepare" runs `tsc`, and at this point tsconfig.json/src
# have not been copied yet, so an unguarded `npm ci` fails before the build even starts.
# `npm run build` below is unaffected - only install runs "prepare", not "run <script>".
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build


FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
# --ignore-scripts is mandatory: package.json's "prepare" script runs `tsc`, which npm
# would otherwise execute on install - but this stage has no typescript and no src/,
# so that script would fail the build. Do not remove this flag.
RUN npm ci --omit=dev --ignore-scripts

# package.json must stay next to dist/: dist/index.js reads it at runtime (require to
# get the version) and expects it at /app/package.json. Don't "optimize" this to copy
# only dist/ + node_modules.
COPY --from=builder /app/dist ./dist

# 0.0.0.0 is correct *inside a container*: the network namespace and published-port
# mapping are the actual security boundary, not the bind address. The app's own
# default of 127.0.0.1 would make it unreachable from outside the container.
ENV NODE_ENV=production \
    CLICKUP_MCP_TRANSPORT=http \
    CLICKUP_MCP_BIND=0.0.0.0 \
    CLICKUP_MCP_PORT=3231

EXPOSE 3231

# Alpine has no curl; use node itself instead of adding one.
# Generous start-period: the listener only opens after the boot-time ClickUp account
# and space-index fetch, so a slow API must not be mistaken for an unhealthy container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "require('http').get({host:'127.0.0.1',port:process.env.CLICKUP_MCP_PORT||3231,path:'/health'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

# The official image's non-root "node" user already exists; no need to create one.
USER node

# --max-semi-space-size=1 caps V8's young generation at 1 MiB per semi-space. By default
# V8 grows it to 16 MiB+ per semi-space under allocation bursts (building the task search
# index from up to 3000 tasks per workspace) and keeps it, which alone pushed the
# container from ~55 to 80-108 MiB in the memory soak. With the cap it stayed at 54-62 MiB.
# The cost is more frequent, cheaper scavenges, irrelevant at this request rate.
# Kept in CMD rather than NODE_OPTIONS so an env_file setting NODE_OPTIONS cannot drop it.
CMD ["node", "--max-semi-space-size=1", "dist/index.js"]
