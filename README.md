# claude-pool

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Bun-f9f1e1.svg)](https://bun.sh)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-session%20pool-7c3aed.svg)](https://docs.anthropic.com/en/docs/claude-code)

A session pool manager for Claude Code. Spawn, manage, and lifecycle multiple Claude Code instances from a single process.

Sessions spin up on demand, idle down after a configurable timeout, and resume later with full conversation history via Claude Code's native `--resume` flag.

**This project is designed to work alongside [claude-socket](https://github.com/cunicopia-dev/claude-socket).** Together they give you a self-hosted, multi-session Claude Code runtime — claude-socket bridges any app to a Claude Code session over WebSocket, and claude-pool manages the sessions themselves. If you were using OpenClaw or similar third-party harnesses, this is the ToS-compliant way to get that same experience: multiple concurrent agent conversations, each with its own UI, all running through Claude Code's official channel and plugin system.

## Architecture

```mermaid
graph TD
    CP[claude-pool]
    CP --> S1[Session: junior]
    CP --> S2[Session: project-a]
    CP --> S3[Session: debug]

    S1 -->|PTY| C1[claude --name junior]
    S2 -->|PTY| C2[claude --name project-a]
    S3 -->|PTY| C3[claude --name debug]

    style CP fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style S1 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style S2 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style S3 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style C1 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style C2 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style C3 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
```

claude-pool wraps each Claude Code instance in a managed process with idle detection, crash recovery, and resume support. Think of it like a process pool for Claude Code sessions — serverless Claude on your own machine.

## Why

Claude Code runs as a single process in your terminal. If you want multiple conversations, you open multiple terminals. If a session crashes, you restart it manually. If it sits idle, it stays alive eating resources.

claude-pool fixes that:

- **Multiple concurrent sessions** from one manager
- **Idle timeout** — sessions automatically shut down after configurable inactivity
- **Keep warm** — designate primary sessions that never idle out
- **Crash recovery** — auto-restart crashed sessions (up to 3x in 5 minutes)
- **Resume** — stopped sessions pick up where they left off via `claude --resume`
- **State persistence** — session registry survives pool restarts
- **Management API** — REST + WebSocket for programmatic control

## Quick Start

```bash
git clone https://github.com/cunicopia-dev/claude-pool.git
cd claude-pool
bun install
```

Start the pool:

```bash
bun run start
```

```
claude-pool v0.1.0 | port 3200 | max 5 sessions
```

In another terminal, spawn a session:

```bash
bun run src/cli.ts spawn --name my-session
```

Check status:

```bash
bun run src/cli.ts status
```

```
claude-pool | status: ok | uptime: 45s | active: 1/5 | mem: 50MB

ID          Name                      Status      PID       Idle Time     Keep Warm
-----------------------------------------------------------------------------------
3e8e89b8    my-session                running     12345     10s           no
```

## Configuration

Create a `pool.config.json` in the working directory or at `~/.config/claude-pool/config.json`:

```json
{
  "maxSessions": 5,
  "idleTimeoutMinutes": 30,
  "apiPort": 3200,
  "primarySession": {
    "name": "junior",
    "keepWarm": true,
    "channels": ["plugin:discord@claude-plugins-official"],
    "developmentChannels": ["plugin:web@my-plugin"],
    "pluginDirs": [],
    "workingDirectory": "/home/user",
    "dangerouslySkipPermissions": true
  },
  "defaults": {
    "channels": [],
    "developmentChannels": [],
    "pluginDirs": [],
    "dangerouslySkipPermissions": false,
    "workingDirectory": "/home/user"
  },
  "claudePath": "claude",
  "logLevel": "info"
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `maxSessions` | `5` | Maximum concurrent sessions |
| `idleTimeoutMinutes` | `30` | Kill sessions after this many minutes of inactivity |
| `apiPort` | `3200` | Management API port |
| `primarySession` | — | Auto-spawned session on pool start |
| `primarySession.keepWarm` | `false` | Skip idle timeout for this session |
| `defaults` | — | Default config applied to all new sessions |
| `claudePath` | `"claude"` | Path to the Claude Code binary |
| `logLevel` | `"info"` | Log verbosity: `debug`, `info`, `warn`, `error` |

## CLI

| Command | Description |
|---------|-------------|
| `claude-pool start` | Start the pool manager (default) |
| `claude-pool status` | Show all sessions |
| `claude-pool spawn --name <name>` | Create a new session |
| `claude-pool kill <id>` | Kill a session |
| `claude-pool resume <id>` | Resume a stopped session |
| `claude-pool config` | Show resolved config |

Flags: `--config <path>` (start/config), `--port <port>` (status/spawn/kill/resume)

## Management API

REST API on the configured port (default 3200):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Pool health — uptime, active session count, memory |
| `GET` | `/sessions` | List all sessions |
| `POST` | `/sessions` | Create a new session |
| `GET` | `/sessions/:id` | Get session details |
| `DELETE` | `/sessions/:id` | Kill a session |
| `POST` | `/sessions/:id/resume` | Resume a stopped session |

### WebSocket

Connect to `/ws` for real-time session status updates:

```json
{"type": "sessions", "sessions": [...]}
{"type": "session_update", "session": {...}}
{"type": "session_removed", "id": "abc123"}
```

## Session Lifecycle

```mermaid
stateDiagram-v2
    [*] --> starting: spawn
    starting --> running: process alive
    running --> stopping: kill / idle timeout
    running --> crashed: non-zero exit
    stopping --> stopped: process exited
    crashed --> starting: auto-restart (≤3x / 5min)
    crashed --> [*]: max restarts exceeded
    stopped --> starting: resume
    stopped --> [*]: removed
```

1. **Spawn** — claude-pool launches `claude` wrapped in a PTY via `script -qc`
2. **Running** — process alive, stdout/stderr monitored for activity timestamps
3. **Idle detection** — every 60 seconds, sessions past the timeout are killed (unless `keepWarm`)
4. **Crash recovery** — non-zero exits trigger auto-restart, up to 3 times in 5 minutes
5. **Resume** — stopped sessions restart with `claude --resume <session-id>`, picking up full conversation history
6. **State persistence** — the session registry is saved to `pool.state.json` so the pool can recover after its own restart

## How It Works With Claude Code

Each session maps to one Claude Code process. claude-pool:

- Captures Claude Code's native session ID from `~/.claude/sessions/<pid>.json`
- Uses `--resume <session-id>` to restore conversations
- Passes through channels (`--channels`), development channels (`--dangerously-load-development-channels`), plugin directories (`--plugin-dir`), and permission flags
- Wraps processes in a pseudo-TTY since Claude Code requires one for interactive mode

## claude-pool + claude-socket

[claude-socket](https://github.com/cunicopia-dev/claude-socket) is the companion project that makes this a complete runtime. Here's how they fit together:

```mermaid
graph LR
    B1[Browser] <-->|WebSocket| CS1[claude-socket]
    B2[Phone] <-->|WebSocket| CS2[claude-socket]
    B3[Bot] <-->|WebSocket| CS3[claude-socket]

    subgraph claude-pool
        CS1 <-->|MCP| S1[Session 1]
        CS2 <-->|MCP| S2[Session 2]
        CS3 <-->|MCP| S3[Session 3]
    end

    style B1 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style B2 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style B3 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style CS1 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style CS2 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style CS3 fill:#1a1a2e,stroke:#7c3aed,color:#e5e5e5
    style S1 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style S2 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
    style S3 fill:#1a1a2e,stroke:#06b6d4,color:#e5e5e5
```

- **claude-socket** handles communication — any WebSocket client can talk to a Claude Code session
- **claude-pool** handles lifecycle — sessions spin up, idle down, crash recover, and resume

Each session runs its own claude-socket instance as a channel plugin, so every session gets its own WebSocket endpoint. Multiple users can each have their own conversation, or share one — all running through Claude Code's official MCP channel system, fully compliant with Anthropic's ToS.

## Running Tests

```bash
bun test
```

## Requirements

- [Bun](https://bun.sh) 1.0+
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI installed and authenticated

## License

Apache 2.0

---

*Not affiliated with Anthropic. claude-pool is an independent open source project that builds on top of the Claude Code CLI.*
