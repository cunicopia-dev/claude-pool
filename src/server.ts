// server.ts — Bun.serve handling websocket protocol + REST sidecar.
//
// The server owns three pieces of cross-cutting state:
//
//   1. Subscriber map: which sockets get fan-out for which conversation.
//   2. Semaphore: bounds concurrent worker count across the whole daemon.
//   3. Permission relay: request_id → { resolve, reject } so the SDK's
//      canUseTool callback can await a `permission_response` from any UI.
//
// The worker (sdkWorker / echoWorker) owns its own lifecycle: status
// transitions, message persistence, semaphore acquisition, abort wiring.

import type { Server, ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import type { LogLevel } from "./config";
import type { ConversationState } from "./db";
import type {
  InterruptMessage,
  OutboundMessage,
  PermissionResponseMessage,
  QuestionResponseMessage,
  SubmitMessage,
  SubscribeMessage,
} from "./protocol";
import { parseInbound } from "./protocol";
import { Registry } from "./registry";
import { handleRest } from "./rest";
import { createSemaphore, type Semaphore } from "./semaphore";
import { echoWorker } from "./worker";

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

export type Logger = (level: LogLevel, ...args: unknown[]) => void;

// ── per-socket state ───────────────────────────────────────────────────────

interface SocketData {
  /** conversation_ids this socket is subscribed to */
  subscriptions: Set<string>;
}

// ── permission relay ──────────────────────────────────────────────────────

export interface PendingPermission {
  conversation_id: string;
  resolve: (decision: "allow" | "deny") => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Pending AskUserQuestion awaiter. Holds the resolver the worker's
 * PreToolUse hook is parked on; the WS message handler looks the entry
 * up by request_id, fires resolve() with the user's structured answer,
 * and the hook returns to the SDK with permissionDecision='deny' and the
 * answer baked into permissionDecisionReason. */
export interface PendingQuestion {
  conversation_id: string;
  resolve: (response: {
    answers: Record<string, string>;
    annotations?: Record<string, { preview?: string; notes?: string }>;
  }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ── worker contract ───────────────────────────────────────────────────────

export type WorkerFn = (ctx: WorkerCtx) => Promise<void>;

export interface WorkerCtx {
  registry: Registry;
  conversation_id: string;
  user_content: string;
  /** fan an outbound message to subscribers of this conversation */
  emit: (msg: OutboundMessage) => void;
  /** broadcast a `status` message and persist the new state in one shot */
  setState: (state: ConversationState) => void;
  /** semaphore guarding worker concurrency */
  semaphore: Semaphore;
  /** signals when the daemon is shutting down */
  abortSignal: AbortSignal;
  /** wait for an out-of-band permission decision */
  awaitPermission: (req: {
    request_id: string;
    conversation_id: string;
    tool: string;
    input: unknown;
  }) => Promise<"allow" | "deny">;
  /** Wait for an out-of-band answer to an AskUserQuestion request. The
   * caller persists the row + broadcasts the request_id; this just
   * parks on the resolver. Resolves with the user's structured answer
   * (matches AskUserQuestionOutput shape, minus the questions echo). */
  awaitQuestion: (req: {
    request_id: string;
    conversation_id: string;
  }) => Promise<{
    answers: Record<string, string>;
    annotations?: Record<string, { preview?: string; notes?: string }>;
  }>;
  /** structured logger (level-prefixed) */
  log: Logger;
}

// ── the server ─────────────────────────────────────────────────────────────

export interface ServerOptions {
  db: Database;
  port: number;
  logLevel: LogLevel;
  /** override the worker for tests; defaults to sdkWorker via cli.ts */
  worker?: WorkerFn;
  /** semaphore size; default 4 */
  workers?: number;
  /** permission timeout (seconds); default 300 */
  permissionTimeoutSecs?: number;
}

export interface ServerHandle {
  server: Server<SocketData>;
  registry: Registry;
  /** the actual port (useful when port=0 was passed) */
  port: number;
  semaphore: Semaphore;
  /** count of pending permission awaiters (test hook) */
  pendingPermissionCount: () => number;
  stop: () => Promise<void>;
}

export function startServer(opts: ServerOptions): ServerHandle {
  const log = makeLogger(opts.logLevel);
  const registry = new Registry(opts.db);
  const semaphore = createSemaphore(opts.workers ?? 4);
  const permissionTimeoutMs = (opts.permissionTimeoutSecs ?? 300) * 1000;
  const abortController = new AbortController();

  // conversation_id → set of subscribed sockets
  const subscribers = new Map<string, Set<ServerWebSocket<SocketData>>>();
  // request_id → pending permission resolver
  const pending = new Map<string, PendingPermission>();
  // request_id → pending AskUserQuestion resolver. Parallel map to
  // `pending` because the resolved value shape is different (structured
  // answers vs allow/deny) and keeping them separate avoids a tagged
  // union at every callsite.
  const pendingQuestions = new Map<string, PendingQuestion>();
  // conversation_id → AbortController for the in-flight worker on that
  // conversation. Used by the `interrupt` inbound message to stop a
  // single turn without taking down the whole daemon. Entry is created
  // on submit, deleted in the worker's finally.
  const turnAborts = new Map<string, AbortController>();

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

  function setConversationState(
    conversation_id: string,
    state: ConversationState,
  ): void {
    registry.setConversationState(conversation_id, state);
    broadcast(conversation_id, {
      type: "status",
      conversation_id,
      state,
    });
  }

  /** Park on a PreToolUse hook's request for the user to answer the
   * AskUserQuestion the model just invoked. The caller already created
   * the DB row + broadcast the request to subscribers (worker.ts owns
   * those side effects so the timing matches the tool_use pill); this
   * function ONLY owns the resolver promise. On timeout we mark the row
   * `expired` and resolve with empty answers so the hook returns a
   * sensible reason string (Claude reads "user did not answer in time"
   * and decides what to do next). */
  function awaitQuestion(req: {
    request_id: string;
    conversation_id: string;
  }): Promise<{
    answers: Record<string, string>;
    annotations?: Record<string, { preview?: string; notes?: string }>;
  }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const slot = pendingQuestions.get(req.request_id);
        if (!slot) return;
        pendingQuestions.delete(req.request_id);
        log(
          "warn",
          `question ${req.request_id} timed out after ${permissionTimeoutMs}ms; auto-expire`,
        );
        try { registry.expireQuestionRequest(req.request_id); } catch {}
        slot.resolve({ answers: {} });
        void reject;
      }, permissionTimeoutMs);

      pendingQuestions.set(req.request_id, {
        conversation_id: req.conversation_id,
        resolve,
        reject,
        timer,
      });
    });
  }

  function awaitPermission(req: {
    request_id: string;
    conversation_id: string;
    tool: string;
    input: unknown;
  }): Promise<"allow" | "deny"> {
    return new Promise<"allow" | "deny">((resolve, reject) => {
      const timer = setTimeout(() => {
        const slot = pending.get(req.request_id);
        if (!slot) return;
        pending.delete(req.request_id);
        log(
          "warn",
          `permission ${req.request_id} timed out after ${permissionTimeoutMs}ms; auto-deny`,
        );
        // persist a 'denied' resolution so the DB row matches reality
        registry.resolvePermissionRequest(req.request_id, "denied");
        slot.resolve("deny");
        void reject; // satisfy lint; we don't reject — we resolve "deny"
      }, permissionTimeoutMs);

      pending.set(req.request_id, {
        conversation_id: req.conversation_id,
        resolve,
        reject,
        timer,
      });

      broadcast(req.conversation_id, {
        type: "permission_request",
        request_id: req.request_id,
        conversation_id: req.conversation_id,
        tool: req.tool,
        input: req.input,
      });
    });
  }

  async function handleSubmit(
    ws: ServerWebSocket<SocketData>,
    msg: SubmitMessage,
  ): Promise<void> {
    const conv = registry.getConversation(msg.conversation_id);
    if (!conv) {
      log("warn", `submit for unknown conversation ${msg.conversation_id}`);
      // Surface the rejection back to the originating socket. Prior
      // behavior was a silent log line, which let clients (notably c4)
      // hang their UI on a turn the pool never started. broadcast()
      // can't help here — there are no subscribers for an id that
      // doesn't exist, and even if there were, this is a per-request
      // failure not a fan-out event.
      try {
        ws.send(
          JSON.stringify({
            type: "error",
            conversation_id: msg.conversation_id,
            code: "unknown_conversation",
            message: `submit for unknown conversation ${msg.conversation_id}`,
          } satisfies OutboundMessage),
        );
      } catch (err) {
        log("warn", "failed to deliver unknown_conversation error frame:", err);
      }
      return;
    }

    // user message persisted up front, before any state transition, so that
    // even a worker that throws on entry still has the user turn on disk.
    registry.appendMessage({
      conversation_id: msg.conversation_id,
      role: "user",
      content: msg.content,
    });

    // Per-turn AbortController. Composed with the daemon-wide signal so
    // EITHER a daemon shutdown OR a per-conversation `interrupt` message
    // ends this worker. Stored in `turnAborts` so handleInterrupt can
    // find it; removed in the finally below so a subsequent submit gets
    // a fresh one.
    const turnAbort = new AbortController();
    if (turnAborts.has(msg.conversation_id)) {
      // Stale entry from a prior turn that didn't clean up — should never
      // happen, but if it does, abort the orphan before clobbering it.
      try { turnAborts.get(msg.conversation_id)?.abort(); } catch {}
    }
    turnAborts.set(msg.conversation_id, turnAbort);
    const composedSignal = AbortSignal.any([abortController.signal, turnAbort.signal]);

    try {
      await worker({
        registry,
        conversation_id: msg.conversation_id,
        user_content: msg.content,
        emit: (out) => broadcast(msg.conversation_id, out),
        setState: (state) => setConversationState(msg.conversation_id, state),
        semaphore,
        abortSignal: composedSignal,
        awaitPermission,
        awaitQuestion,
        log,
      });
    } catch (err) {
      log("error", `worker for ${msg.conversation_id} threw:`, err);
      // worker should have already cleaned up; ensure idle as a safety net.
      try {
        setConversationState(msg.conversation_id, "idle");
      } catch (e2) {
        log("error", "post-error idle set failed:", e2);
      }
    } finally {
      // Only clear if this is still our entry — defensive against the
      // theoretical case of a stale-entry replacement above.
      if (turnAborts.get(msg.conversation_id) === turnAbort) {
        turnAborts.delete(msg.conversation_id);
      }
    }
    // unused param hint
    void ws;
  }

  function handleInterrupt(
    _ws: ServerWebSocket<SocketData>,
    msg: InterruptMessage,
  ): void {
    const ac = turnAborts.get(msg.conversation_id);
    if (!ac) {
      log(
        "debug",
        `interrupt for ${msg.conversation_id}: no in-flight turn (no-op)`,
      );
      return;
    }
    log("info", `interrupt → ${msg.conversation_id}`);
    try { ac.abort(); } catch (e) {
      log("warn", `interrupt abort threw for ${msg.conversation_id}:`, e);
    }
    // Don't delete the entry here — the worker's finally above clears
    // it. Premature delete would let a same-tick duplicate submit fire
    // a second worker before the first one drained.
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

  function handleQuestionResponse(
    _ws: ServerWebSocket<SocketData>,
    msg: QuestionResponseMessage,
  ): void {
    const slot = pendingQuestions.get(msg.request_id);

    // Persist regardless — keeps an audit trail even if the resolver map
    // has already been cleared (timeout, duplicate response, etc.).
    const row = registry.resolveQuestionRequest(msg.request_id, {
      answers: msg.answers,
      annotations: msg.annotations,
    });

    if (!slot) {
      if (!row) {
        log("warn", `question_response for unknown request ${msg.request_id}`);
      } else {
        log("info", `question ${msg.request_id} late response`);
      }
      return;
    }

    clearTimeout(slot.timer);
    pendingQuestions.delete(msg.request_id);
    slot.resolve({
      answers: msg.answers,
      ...(msg.annotations ? { annotations: msg.annotations } : {}),
    });
    log("info", `question ${msg.request_id} answered`);
  }

  function handlePermissionResponse(
    _ws: ServerWebSocket<SocketData>,
    msg: PermissionResponseMessage,
  ): void {
    const slot = pending.get(msg.request_id);
    const decision = msg.decision === "allow" ? "allowed" : "denied";

    // persist the DB row regardless — keeps an audit trail even if no
    // promise was waiting (e.g. a duplicate response or a request the
    // resolver Map already cleared on timeout).
    const row = registry.resolvePermissionRequest(msg.request_id, decision);

    if (!slot) {
      if (!row) {
        log(
          "warn",
          `permission_response for unknown request ${msg.request_id}`,
        );
      } else {
        log(
          "info",
          `permission ${msg.request_id} late response → ${decision}`,
        );
      }
      return;
    }

    clearTimeout(slot.timer);
    pending.delete(msg.request_id);
    slot.resolve(msg.decision);
    log("info", `permission ${msg.request_id} → ${decision}`);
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
      open(_ws) {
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
          case "question_response":
            handleQuestionResponse(ws, msg);
            return;
          case "interrupt":
            handleInterrupt(ws, msg);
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

  const port = server.port ?? opts.port;

  return {
    server,
    registry,
    port,
    semaphore,
    pendingPermissionCount: () => pending.size,
    stop: async () => {
      // signal in-flight workers, drain pending permissions as denies
      abortController.abort();
      for (const [id, slot] of pending) {
        clearTimeout(slot.timer);
        slot.resolve("deny");
        pending.delete(id);
      }
      // Drain any pending AskUserQuestion awaiters as empty answers so
      // the hook returns and the worker can wind down cleanly. The DB
      // rows get marked 'expired' so a future dashboard sees the right
      // resolution rather than a phantom pending entry.
      for (const [id, slot] of pendingQuestions) {
        clearTimeout(slot.timer);
        try { registry.expireQuestionRequest(id); } catch {}
        slot.resolve({ answers: {} });
        pendingQuestions.delete(id);
      }
      server.stop(true);
    },
  };
}
