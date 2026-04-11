FROM oven/bun:1 AS base

# Install dependencies (script for PTY wrapping, curl for installer + healthcheck)
RUN apt-get update && \
    apt-get install -y curl bsdutils && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Install Claude Code CLI as root (native installer, npm is deprecated)
RUN curl -fsSL https://claude.ai/install.sh | bash

# Create non-root user (claude refuses --dangerously-skip-permissions as root)
# Copy the full claude installation (binary + symlink) to the new user
RUN useradd -m -s /bin/bash claude-pool && \
    mkdir -p /home/claude-pool/.local && \
    cp -a /root/.local/bin /home/claude-pool/.local/ && \
    cp -a /root/.local/share /home/claude-pool/.local/ && \
    chown -R claude-pool:claude-pool /home/claude-pool/.local

USER claude-pool
ENV HOME=/home/claude-pool
ENV PATH="/home/claude-pool/.local/bin:${PATH}"

# Fix the symlink to point to the new user's path
RUN ln -sf /home/claude-pool/.local/share/claude/versions/$(ls /home/claude-pool/.local/share/claude/versions/) /home/claude-pool/.local/bin/claude

# Verify claude is available
RUN claude --version

WORKDIR /app
COPY --chown=claude-pool:claude-pool package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY --chown=claude-pool:claude-pool src/ ./src/
COPY --chown=claude-pool:claude-pool tsconfig.json ./

EXPOSE 3200

CMD ["bun", "run", "src/cli.ts", "start"]
