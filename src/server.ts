// server.ts — Bun.serve handling websocket protocol + (later) REST sidecar
//
// phase 1: websocket only with the six-message protocol. the worker is a
// stub that echoes — real Claude Agent SDK wiring lands in phase 2.

import type { Server, ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import type { LogLevel } from "./config";
import type {
  OutboundMessage,
  PermissionResponseMessage,
  SubmitMessage,
  SubscribeMessage,
} from "./protocol";
import { parseInbound } from "./protocol";
import { Registry } from "./registry";
import { handleRest } from "./rest";

// ── logging ────────────────────────────────────────────────────────────────

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function makeLogger(min: LogLevel) {
  return (level: LogLevel, ...args: unknown[]) => {
    if (LOG_PRIORITY[level] < LOG_PRIORITY[min]) return;
    const tag = `[${level.toUpperCase()}] [server]`;
    const stream = level === "error"
      ? console.error
      : level === "warn"
      ? console.warn
      : console.log;
    stream(tag, ...args);
  };
}

// ── per-socket state ───────────────────────────────────────────────────────

interface SocketData {
  /** conversation_ids this socket is subscribed to */
  subscriptions: Set<string>;
}

// ── the server ─────────────────────────────────────────────────────────────

export interface ServerOptions {
  db: Database;
  port: number;
  logLevel: LogLevel;
  /** override the worker for tests; defaults to the echo stub */
  worker?: WorkerFn;
}

export interface ServerHandle {
  server: Server<SocketData>;
  registry: Registry;
  /** the actual port (useful when port=0 was passed) */
  port: number;
  stop: () => Promise<void>;
}

/** what runs when a `submit` lands. phase 2 swaps the stub for SDK query(). */
export type WorkerFn = (ctx: WorkerCtx) => Promise<void>;

export interface WorkerCtx {
  registry: Registry;
  conversation_id: string;
  user_content: string;
  /** fan an outbound message to all sockets subscribed to this conversation */
  emit: (msg: OutboundMessage) => void;
}

export function startServer(opts: ServerOptions): ServerHandle {
  const log = makeLogger(opts.logLevel);
  const registry = new Registry(opts.db);

  // conversation_id → set of subscribed sockets
  const subscribers = new Map<string, Set<ServerWebSocket<SocketData>>>();
  const worker: WorkerFn = opts.worker ?? echoWorker;

  function broadcast(conversation_id: string, msg: OutboundMessage): void {
    const set = subscribers.get(conversation_id);
    if (!set || set.size === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of set) {
      try {
        ws.send(payload);
      } catch (err) {
        log("warn", "send failed, dropping socket:", err);
        scrubSocket(ws);
      }
    }
  }

  function scrubSocket(ws: ServerWebSocket<SocketData>): void {
    for (const id of ws.data.subscriptions) {
      subscribers.get(id)?.delete(ws);
    }
    ws.data.subscriptions.clear();
  }

  async function handleSubmit(
    ws: ServerWebSocket<SocketData>,
    msg: SubmitMessage,
  ): Promise<void> {
    const conv = registry.getConversation(msg.conversation_id);
    if (!conv) {
      log("warn", `submit for unknown conversation ${msg.conversation_id}`);
      return;
    }

    // persist the user turn
    registry.appendMessage({
      conversation_id: msg.conversation_id,
      role: "user",
      content: msg.content,
    });
    registry.setConversationState(msg.conversation_id, "running");
    broadcast(msg.conversation_id, {
      type: "status",
      conversation_id: msg.conversation_id,
      state: "running",
    });

    // run the worker (stub today, SDK tomorrow)
    try {
      await worker({
        registry,
        conversation_id: msg.conversation_id,
        user_content: msg.content,
        emit: (out) => broadcast(msg.conversation_id, out),
      });
    } catch (err) {
      log("error", `worker for ${msg.conversation_id} threw:`, err);
    } finally {
      registry.setConversationState(msg.conversation_id, "idle");
      broadcast(msg.conversation_id, {
        type: "status",
        conversation_id: msg.conversation_id,
        state: "idle",
      });
    }
    // unused param hint
    void ws;
  }

  function handleSubscribe(
    ws: ServerWebSocket<SocketData>,
    msg: SubscribeMessage,
  ): void {
    for (const id of msg.conversation_ids) {
      ws.data.subscriptions.add(id);
      let set = subscribers.get(id);
      if (!set) {
        set = new Set();
        subscribers.set(id, set);
      }
      set.add(ws);
    }
    log("debug", `socket subscribed to ${msg.conversation_ids.length} ids`);
  }

  function handlePermissionResponse(
    _ws: ServerWebSocket<SocketData>,
    msg: PermissionResponseMessage,
  ): void {
    // TODO(phase 2): resolve the pending promise the SDK's canUseTool
    // callback is awaiting on. for now, just log and update the row.
    const decision = msg.decision === "allow" ? "allowed" : "denied";
    const resolved = registry.resolvePermissionRequest(msg.request_id, decision);
    if (!resolved) {
      log("warn", `permission_response for unknown request ${msg.request_id}`);
    } else {
      log("info", `permission ${msg.request_id} → ${decision}`);
    }
  }

  const server = Bun.serve<SocketData>({
    port: opts.port,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const ok = srv.upgrade(req, {
          data: { subscriptions: new Set<string>() } satisfies SocketData,
        });
        if (!ok) return new Response("websocket upgrade failed", { status: 400 });
        return undefined;
      }
      const restRes = await handleRest(req, url, { registry, log });
      if (restRes) return restRes;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        log("debug", "ws open");
      },
      message(ws, raw) {
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        const msg = parseInbound(text);
        if (!msg) {
          log("warn", "rejected malformed inbound message");
          return;
        }
        switch (msg.type) {
          case "submit":
            void handleSubmit(ws, msg);
            return;
          case "subscribe":
            handleSubscribe(ws, msg);
            return;
          case "permission_response":
            handlePermissionResponse(ws, msg);
            return;
        }
      },
      close(ws) {
        scrubSocket(ws);
        log("debug", "ws close");
      },
    },
  });

  log("info", `claude-pool v2 listening on http://127.0.0.1:${server.port}`);

  // server.port is `number | undefined` in the Bun types (undefined for
  // unix-socket servers); we always bind a TCP port, so coerce.
  const port = server.port ?? opts.port;

  return {
    server,
    registry,
    port,
    stop: async () => {
      server.stop(true);
    },
  };
}

// ── stub worker ────────────────────────────────────────────────────────────
//
// emits a few fake deltas, persists an assistant message, returns. status
// transitions are owned by the caller.
//
// TODO(phase 2): replace with @anthropic-ai/claude-agent-sdk query() driving
// real model output, and wire canUseTool to the permission relay.

async function echoWorker(ctx: WorkerCtx): Promise<void> {
  const reply = `echo: ${ctx.user_content}`;
  // chunk it into a couple of deltas so the protocol exercise is real
  const chunks = chunk(reply, Math.max(1, Math.ceil(reply.length / 3)));
  for (const c of chunks) {
    ctx.emit({ type: "delta", conversation_id: ctx.conversation_id, text: c });
    // tiny await to let event loop breathe; not load-bearing
    await Promise.resolve();
  }
  ctx.registry.appendMessage({
    conversation_id: ctx.conversation_id,
    role: "assistant",
    content: reply,
  });
}

function chunk(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) {
    out.push(s.slice(i, i + size));
  }
  return out;
}
