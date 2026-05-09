# claude-pool

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Bun-f9f1e1.svg)](https://bun.sh)
[![Status](https://img.shields.io/badge/status-v2%20phase%201-orange.svg)](#status)

The agent runtime for the [Claude Agent SDK](https://docs.anthropic.com/en/api/agent-sdk).

- run many concurrent conversations from one daemon
- websocket protocol any UI can drive
- tool-permission approvals flow back to your client — no headless surprises

## What this is

claude-pool is a single daemon that hosts many concurrent agentic
conversations. Each conversation has its own state, history, and
configuration. Clients drive turns over WebSocket and stream output back.
When a conversation's tool wants to run, the approval prompt is routed
to whichever UI initiated the turn — not silently auto-approved, not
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

**Phase 1 (this branch).** Skeleton is bootable. SQLite registry, the
six-message wire protocol over WebSocket, REST management sidecar,
subscriber fanout, and a smoke test. The worker is **stubbed** — a
`submit` produces an `echo: <content>` reply back through the protocol
so a client can be exercised end-to-end.

**Phase 2.** Real worker: `@anthropic-ai/claude-agent-sdk` `query()`
wired up, `canUseTool` callback bridged to the `permission_request` /
`permission_response` flow, MCP server configs honored, conversations
resumed via `sdk_session_id`.

## Install + run

Requires [Bun](https://bun.sh) 1.0+.

```bash
bun install
bun run start
```

```
claude-pool v2 | port 3200 | db ./pool.db | log info
```

Configure with environment variables:

| Var | Default | Purpose |
|-----|---------|---------|
| `POOL_PORT` | `3200` | TCP port for HTTP + WebSocket |
| `POOL_DB` | `./pool.db` | SQLite file path |
| `POOL_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

The daemon binds `127.0.0.1` only. There is no authentication; expose
via your own reverse proxy or VPN if you need it on the network.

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
{"type":"permission_request","request_id":"p-1","conversation_id":"c-7","tool":"bash","input":{...}}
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

## Testing

```bash
bun test tests/protocol.test.ts
```

The smoke test boots a real server on a random port, opens a real
WebSocket, drives a real `submit`, and asserts the protocol roundtrip
plus the persisted user/assistant message rows. No mocks.

## License

Apache 2.0. Not affiliated with Anthropic.
