// rest.ts — management REST sidecar for claude-pool v2
//
// no chat over REST per the v2 plan. only conversation management. all
// payloads are json, no auth (daemon binds to localhost only).

import type { LogLevel } from "./config";
import type { ConversationRow, MessageRow } from "./db";
import type { Registry } from "./registry";

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function notFound(): Response {
  return json({ error: "not found" }, 404);
}

function badRequest(message: string): Response {
  return json({ error: message }, 400);
}

interface RestDeps {
  registry: Registry;
  log: (level: LogLevel, ...args: unknown[]) => void;
}

/**
 * handle a request matching `/api/...`. returns null if the path doesn't
 * fall under the REST sidecar so the caller can handle it (or 404).
 */
export async function handleRest(
  req: Request,
  url: URL,
  deps: RestDeps,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/")) return null;

  const { registry, log } = deps;

  // POST /api/conversations
  if (url.pathname === "/api/conversations" && req.method === "POST") {
    const body = await readJson(req);
    if (!body || typeof body !== "object") {
      return badRequest("body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;
    if (typeof obj.model !== "string" || obj.model.length === 0) {
      return badRequest("model is required");
    }
    if (obj.system_prompt !== undefined && typeof obj.system_prompt !== "string") {
      return badRequest("system_prompt must be a string");
    }
    const VALID_PM = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
    if (
      obj.permission_mode !== undefined &&
      !VALID_PM.includes(obj.permission_mode as (typeof VALID_PM)[number])
    ) {
      return badRequest(
        `permission_mode must be one of ${VALID_PM.join(", ")}`,
      );
    }
    const conv = registry.createConversation({
      model: obj.model,
      title: typeof obj.title === "string" ? obj.title : undefined,
      system_prompt:
        typeof obj.system_prompt === "string" ? obj.system_prompt : undefined,
      mcp_servers: obj.mcp_servers,
      permission_mode: obj.permission_mode as
        | (typeof VALID_PM)[number]
        | undefined,
    });
    return json(serializeConversation(conv), 201);
  }

  // GET /api/conversations
  if (url.pathname === "/api/conversations" && req.method === "GET") {
    const includeArchived = url.searchParams.get("archived") === "1";
    const rows = registry.listConversations({ includeArchived });
    return json({ conversations: rows.map(serializeConversation) });
  }

  // /api/conversations/:id
  const m = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (m) {
    const id = m[1]!;

    if (req.method === "GET") {
      const conv = registry.getConversation(id);
      if (!conv) return notFound();
      const messages = registry.recentMessages(id, 50).map(serializeMessage);
      return json({ ...serializeConversation(conv), messages });
    }

    if (req.method === "PATCH") {
      const body = await readJson(req);
      if (!body || typeof body !== "object") {
        return badRequest("body must be a JSON object");
      }
      const obj = body as Record<string, unknown>;
      const patch: { title?: string | null; archived?: boolean } = {};
      if ("title" in obj) {
        if (obj.title !== null && typeof obj.title !== "string") {
          return badRequest("title must be string or null");
        }
        patch.title = obj.title as string | null;
      }
      if ("archived" in obj) {
        if (typeof obj.archived !== "boolean") {
          return badRequest("archived must be boolean");
        }
        patch.archived = obj.archived;
      }
      const updated = registry.patchConversation(id, patch);
      if (!updated) return notFound();
      return json(serializeConversation(updated));
    }

    if (req.method === "DELETE") {
      const conv = registry.getConversation(id);
      if (!conv) return notFound();
      registry.deleteConversation(id);
      log("warn", `hard-deleted conversation ${id}`);
      return json({ ok: true });
    }
  }

  return notFound();
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// ── serializers ────────────────────────────────────────────────────────────
//
// translate sqlite rows into the wire shape: parse JSON columns, surface
// `archived` as a boolean instead of 0/1.

export function serializeConversation(row: ConversationRow): {
  id: string;
  title: string | null;
  model: string;
  system_prompt: string | null;
  mcp_servers: unknown;
  sdk_session_id: string | null;
  state: ConversationRow["state"];
  last_activity: number;
  created_at: number;
  archived: boolean;
  permission_mode: ConversationRow["permission_mode"];
} {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    system_prompt: row.system_prompt,
    mcp_servers: row.mcp_servers ? safeParse(row.mcp_servers) : null,
    sdk_session_id: row.sdk_session_id,
    state: row.state,
    last_activity: row.last_activity,
    created_at: row.created_at,
    archived: row.archived === 1,
    permission_mode: row.permission_mode,
  };
}

export function serializeMessage(row: MessageRow): {
  id: string;
  conversation_id: string;
  role: MessageRow["role"];
  content: string;
  tool_calls: unknown;
  created_at: number;
} {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    role: row.role,
    content: row.content,
    tool_calls: row.tool_calls ? safeParse(row.tool_calls) : null,
    created_at: row.created_at,
  };
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
