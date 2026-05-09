# claude-pool v2 — single Bun service, no Claude CLI install
#
# The runtime auth is inherited from the daemon's environment:
#   - ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN env var, or
#   - ~/.claude/.credentials.json mounted into the container
#
# Use the compose file in this repo for a sane default mount + env shape.

FROM oven/bun:1-slim AS base

# wget is needed for the HEALTHCHECK; the bun image ships busybox without it
RUN apt-get update \
    && apt-get install -y --no-install-recommends wget ca-certificates \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps as root, copy in source, then drop to bun's non-root user
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src/ ./src/
COPY tsconfig.json ./

# /app/state holds pool.db across restarts (mount a volume here)
RUN mkdir -p /app/state \
    && chown -R bun:bun /app

USER bun
ENV POOL_DB=/app/state/pool.db
ENV POOL_PORT=3200

EXPOSE 3200

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O- http://localhost:3200/api/conversations >/dev/null 2>&1 || exit 1

CMD ["bun", "src/cli.ts"]
