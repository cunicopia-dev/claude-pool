FROM oven/bun:1 AS base

# Install Claude Code CLI
RUN apt-get update && apt-get install -y npm && \
    npm install -g @anthropic-ai/claude-code && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Install script utility (needed for PTY wrapping)
RUN apt-get update && apt-get install -y bsdutils && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src/ ./src/
COPY tsconfig.json ./

EXPOSE 3200

CMD ["bun", "run", "src/cli.ts", "start"]
