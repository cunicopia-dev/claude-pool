# claude-pool

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Bun-f9f1e1.svg)](https://bun.sh)
[![Status](https://img.shields.io/badge/status-v2%20phase%202-green.svg)](#status)

The agent runtime for the [Claude Agent SDK](https://docs.anthropic.com/en/api/agent-sdk).

- run many concurrent conversations from one daemon
- websocket protocol any UI can drive
- tool-permission approvals flow back to your client — no headless surprises

## What this is

claude-pool is a single daemon that hosts many concurrent agentic
conversations. Each conversation has its own state, history, and SDK
session. Clients drive turns over WebSocket and stream output back. When
a conversation's tool wants to run, the approval prompt is routed to
whichever UI initiated the turn — not silently auto-approved, not
swallowed by a headless flag.

The protocol is the contract. claude-pool-ui will be the reference
frontend, but anything that speaks the six message types works — Discord
bots, CLI tools, custom dashboards, other agents.

> **v1 history.** v1 wrapped the `claude` CLI binary in node-pty,
> scraped lockfiles, and fed FIFOs to click through interactive prompts.
> The Claude Agent SDK removes the wall that needed, so v2 throws the
> entire subprocess layer out and rebuilds around `query()`. If you want
> the old design, check out the `main` branch (or the v0.1.0 tag).

## Architecture

```mermaid
flowchart LR
    UI[browser / discord / cli] <-->|websocket| P[claude-pool daemon]
    P --> REG[(SQLite: conversations + messages)]
    P --> SEM{semaphore: N workers}
    SEM --> W1[worker: SDK query]
    SEM --> W2[worker: SDK query]
    SEM --> W3[worker: SDK query]
    W1 -.permission_request.-> UI
    UI -.permission_response.-> W1
    W1 -->|MCP| TOOLS[tool servers]
```

One daemon. N async workers behind a semaphore. SQLite for state.
WebSocket for everything client-facing.

## Status

**Phase 2 (this branch).** Real `@anthropic-ai/claude-agent-sdk`
worker. SDK `query()` runs each turn, streaming text deltas and
persisting tool calls onto the assistant message. The `canUseTool`
callback is bridged to the `permission_request` / `permission_response`
flow, so any subscribed UI can answer prompts. Sessions resume via
`sdk_session_id` between turns. Workers are bounded by a semaphore
(default 4). The echo worker stays around for the protocol smoke test.

**Carried into phase 3:** `tool_use` as a separate protocol message
(today tool calls only flow into the assistant row's `tool_calls`
column), log shipping beyond stdout, multi-tenant auth.

## Install + run

Requires [Bun](https://bun.sh) 1.0+ and Claude Agent SDK auth (see
[Auth](#auth) below).

```bash
bun install
bun run start
```

```
claude-pool v2 | port 3200 | db ./pool.db | workers 4 | log info
```

Configure with environment variables:

| Var | Default | Purpose |
|-----|---------|---------|
| `POOL_PORT` | `3200` | TCP port for HTTP + WebSocket |
| `POOL_DB` | `./pool.db` | SQLite file path |
| `POOL_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `POOL_WORKERS` | `4` | Max concurrent SDK turns |
| `POOL_PERMISSION_TIMEOUT_SECS` | `300` | Seconds before unanswered permission requests auto-deny |

The daemon binds `127.0.0.1` only. There is no authentication; expose
via your own reverse proxy or VPN if you need it on the network.

## Auth

The Claude Agent SDK inherits credentials from the daemon's environment.
Any of the following work, in order of preference:

- `CLAUDE_CODE_OAUTH_TOKEN` env var
- `ANTHROPIC_API_KEY` env var
- `~/.claude/.credentials.json` file (the same one Claude Code creates
  when you log in via `claude login`)

Pick one. Don't pass auth flags to claude-pool — it doesn't take any.

## Wire protocol

One WebSocket endpoint at `/ws`, multiplexed by `conversation_id`. Six
message types, three each direction.

### Client → pool

```jsonc
// run a turn against an existing conversation
{"type":"submit","conversation_id":"c-7","content":"hello"}

// start receiving outbound events for one or more conversations
{"type":"subscribe","conversation_ids":["c-7","c-9"]}

// answer a tool-permission prompt the pool emitted earlier
{"type":"permission_response","request_id":"p-1","decision":"allow"}
```

### Pool → client

```jsonc
// state for a sidebar badge: idle | queued | running | hand_raised
{"type":"status","conversation_id":"c-7","state":"running"}

// streaming text from the assistant
{"type":"delta","conversation_id":"c-7","text":"hi "}

// "raise hand" — a tool wants to run, awaiting decision
{"type":"permission_request","request_id":"p-1","conversation_id":"c-7","tool":"bash","input":{}}
```

That's the whole surface. Subscribe to a conversation to receive its
events; submit a turn to drive it forward; respond to permission
requests when they land.

## REST management API

For everything that isn't a turn — listing, renaming, archiving,
hard-deleting. All JSON, no auth.

| Method | Path | Body / response |
|--------|------|-----------------|
| `POST`   | `/api/conversations`     | `{ model, title?, system_prompt?, mcp_servers? }` → conversation row |
| `GET`    | `/api/conversations`     | `{ conversations: [...] }` (non-archived; `?archived=1` to include) |
| `GET`    | `/api/conversations/:id` | conversation row + `messages` (last 50) |
| `PATCH`  | `/api/conversations/:id` | `{ title?, archived? }` → updated row |
| `DELETE` | `/api/conversations/:id` | `{ ok: true }` (hard delete, rare; logged) |

Chat does not flow over REST. WebSocket only for turns.

## Conversation state

Stored in SQLite (`bun:sqlite`, no extra dependency). Three tables:

- `conversations` — id, title, model, system_prompt, mcp_servers,
  sdk_session_id, state, last_activity, created_at, archived
- `messages` — conversation_id, role, content, tool_calls, created_at
- `permission_requests` — conversation_id, tool, input, state,
  created_at, resolved_at

Schema migrations are gated on `PRAGMA user_version`. The DB file is
created on first boot; nothing else to set up.

## Docker

```yaml
services:
  claude-pool:
    image: claude-pool
    build: .
    ports: ["3200:3200"]
    environment:
      - ANTHROPIC_API_KEY
    volumes:
      - claude-pool-state:/app/state
      - ~/.claude:/home/bun/.claude:ro  # optional, alternative to env
volumes:
  claude-pool-state:
```

`docker-compose.yml` in this repo has the full version with healthcheck
and tunable env vars.

## Testing

```bash
bun test
```

Four suites:

- `protocol.test.ts` — phase 1 echo-worker smoke over the real protocol
- `semaphore.test.ts` — primitive ordering + back-to-back submit queueing
- `permission.test.ts` — permission relay close-the-loop, allow + deny + late-response paths
- `sdk_worker.test.ts` — real SDK turn (calculator system prompt, asserts answer + session resume); skips when no SDK auth is present

## Known issues

- `bun build --compile` runs but the resulting binary may not work for
  every environment because the SDK ships native binaries (`claude`)
  in `node_modules` that the compiled binary still depends on at runtime.
  For now, prefer `bun run src/cli.ts` or the Docker image. Shipping a
  fully self-contained single binary is a phase 3 problem.

## License

Apache 2.0. Not affiliated with Anthropic.
