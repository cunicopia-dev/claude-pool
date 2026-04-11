// api.ts — HTTP + WebSocket management API for claude-pool

import type { Server, ServerWebSocket } from "bun";
import type { Pool } from "./pool";
import type { PoolConfig } from "./config";
import type { SessionInfo } from "./session";

// ── Types ──────────────────────────────────────────────────────────────────

type WsMessage =
  | { type: "sessions"; sessions: SessionInfo[] }
  | { type: "session_update"; session: SessionInfo }
  | { type: "session_removed"; id: string };

// ── API server ─────────────────────────────────────────────────────────────

export function startApi(
  pool: Pool,
  port: number,
  config?: PoolConfig,
): { server: Server; broadcast: (msg: WsMessage) => void } {
  const maxSessions = config?.maxSessions ?? 5;
  const clients = new Set<ServerWebSocket<unknown>>();

  function broadcast(msg: WsMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of clients) {
      try {
        ws.send(payload);
      } catch {
        clients.delete(ws);
      }
    }
  }

  function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const startTime = Date.now();

  const server = Bun.serve({
    port,
    async fetch(req, server) {
      const url = new URL(req.url);
      const { pathname } = url;
      const method = req.method;

      // WebSocket upgrade
      if (pathname === "/ws") {
        const upgraded = server.upgrade(req);
        if (!upgraded) {
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        return undefined as unknown as Response;
      }

      try {
        // GET /health
        if (method === "GET" && pathname === "/health") {
          const sessions = pool.listSessions();
          const activeCount = sessions.filter(
            (s) => s.status !== "stopped" && s.status !== "crashed",
          ).length;
          return json({
            status: "ok",
            uptime: Math.round((Date.now() - startTime) / 1000),
            activeSessionCount: activeCount,
            maxSessions,
            memoryUsageMb: Math.round(
              process.memoryUsage.rss() / 1024 / 1024,
            ),
          });
        }

        // GET /sessions
        if (method === "GET" && pathname === "/sessions") {
          return json({ sessions: pool.listSessions() });
        }

        // POST /sessions
        if (method === "POST" && pathname === "/sessions") {
          const body = await req.json().catch(() => ({}));
          const info = await pool.createSession(body);
          broadcast({ type: "session_update", session: info });
          return json(info, 201);
        }

        // Routes with :id
        const sessionMatch = pathname.match(/^\/sessions\/([^/]+)(\/resume)?$/);
        if (sessionMatch) {
          const id = sessionMatch[1];
          const isResume = sessionMatch[2] === "/resume";

          // POST /sessions/:id/resume
          if (method === "POST" && isResume) {
            try {
              const info = await pool.resumeSession(id);
              broadcast({ type: "session_update", session: info });
              return json(info);
            } catch (err: any) {
              const msg = err?.message ?? "Failed to resume session";
              const status = msg.includes("not found") ? 404 : 400;
              return json({ error: msg }, status);
            }
          }

          // GET /sessions/:id
          if (method === "GET" && !isResume) {
            const info = pool.getSession(id);
            if (!info) return json({ error: "Session not found" }, 404);
            return json(info);
          }

          // DELETE /sessions/:id
          if (method === "DELETE" && !isResume) {
            try {
              await pool.killSession(id);
              broadcast({ type: "session_removed", id });
              return json({ ok: true });
            } catch (err: any) {
              const msg = err?.message ?? "Failed to kill session";
              return json({ error: msg }, 404);
            }
          }
        }

        return json({ error: "Not found" }, 404);
      } catch (err: any) {
        const msg = err?.message ?? "Internal server error";
        const status = msg.includes("Max sessions") ? 409 : 500;
        return json({ error: msg }, status);
      }
    },

    websocket: {
      open(ws) {
        clients.add(ws);
        ws.send(
          JSON.stringify({
            type: "sessions",
            sessions: pool.listSessions(),
          }),
        );
      },
      message(_ws, _msg) {
        // No client→server messages expected
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });

  return { server, broadcast };
}
