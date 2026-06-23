// rest.ts — management REST sidecar for claude-pool v2
//
// no chat over REST per the v2 plan. only conversation management. all
// payloads are json, no auth (daemon binds to localhost only).

import type { LogLevel } from "./config";
import type { ConversationRow, MessageRow, PermissionRequestRow, QuestionRequestRow } from "./db";
import type { Registry } from "./registry";

/** Default message limit on GET /api/conversations/:id. Bumped from 50
 * because c4 (the only client today) wants the full visible history
 * and personal-use conversations stay well under this. Override per
 * request via `?limit=N`. */
const DEFAULT_MESSAGE_LIMIT = 500;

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
    const VALID_SS = ["user", "project", "local"] as const;
    let settingSources: string[] | undefined;
    if (obj.setting_sources !== undefined) {
      if (
        !Array.isArray(obj.setting_sources) ||
        !obj.setting_sources.every(
          (s) => VALID_SS.includes(s as (typeof VALID_SS)[number]),
        )
      ) {
        return badRequest(
          `setting_sources must be an array of ${VALID_SS.join(", ")} (use [] for SDK isolation)`,
        );
      }
      settingSources = obj.setting_sources as string[];
    }
    let disallowedTools: string[] | undefined;
    if (obj.disallowed_tools !== undefined) {
      if (
        !Array.isArray(obj.disallowed_tools) ||
        !obj.disallowed_tools.every((s) => typeof s === "string")
      ) {
        return badRequest("disallowed_tools must be an array of strings");
      }
      disallowedTools = obj.disallowed_tools as string[];
    }
    const conv = registry.createConversation({
      model: obj.model,
      title: typeof obj.title === "string" ? obj.title : undefined,
      system_prompt:
        typeof obj.system_prompt === "string" ? obj.system_prompt : undefined,
      mcp_servers: obj.mcp_servers,
      setting_sources: settingSources,
      disallowed_tools: disallowedTools,
      permission_mode: obj.permission_mode as
        | (typeof VALID_PM)[number]
        | undefined,
    });
    return json(serializeConversation(conv, registry), 201);
  }

  // GET /api/conversations
  if (url.pathname === "/api/conversations" && req.method === "GET") {
    const includeArchived = url.searchParams.get("archived") === "1";
    const withPreview = url.searchParams.get("with_preview") === "1";
    const rows = registry.listConversations({ includeArchived });
    return json({
      conversations: rows.map((row) =>
        serializeConversation(row, registry, { withPreview }),
      ),
    });
  }

  // /api/conversations/:id
  const m = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (m) {
    const id = m[1]!;

    if (req.method === "GET") {
      const conv = registry.getConversation(id);
      if (!conv) return notFound();
      const limitRaw = url.searchParams.get("limit");
      const limit = parsePositiveInt(limitRaw, DEFAULT_MESSAGE_LIMIT);
      const messages = registry.recentMessages(id, limit).map(serializeMessage);
      return json({
        ...serializeConversation(conv, registry, { withPreview: true }),
        messages,
      });
    }

    if (req.method === "PATCH") {
      const body = await readJson(req);
      if (!body || typeof body !== "object") {
        return badRequest("body must be a JSON object");
      }
      const obj = body as Record<string, unknown>;
      const patch: { title?: string | null; archived?: boolean; model?: string } = {};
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
      if ("model" in obj) {
        if (typeof obj.model !== "string" || obj.model.length === 0) {
          return badRequest("model must be a non-empty string");
        }
        patch.model = obj.model;
      }
      const updated = registry.patchConversation(id, patch);
      if (!updated) return notFound();
      return json(serializeConversation(updated, registry));
    }

    if (req.method === "DELETE") {
      const conv = registry.getConversation(id);
      if (!conv) return notFound();
      registry.deleteConversation(id);
      log("warn", `hard-deleted conversation ${id}`);
      return json({ ok: true });
    }
  }

  // ── usage logging + read ────────────────────────────────────────────────
  //
  // External callers (c4 voice, junior CLI scrapers) POST one usage row
  // per SDK `result` event they observe. The chat path writes directly
  // through registry.recordTurnUsage in the worker — these routes are
  // for surfaces that don't have in-process registry access.

  if (url.pathname === "/api/usage" && req.method === "POST") {
    const body = await readJson(req);
    if (!body || typeof body !== "object") {
      return badRequest("body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;
    if (typeof obj.source !== "string" || obj.source.length === 0) {
      return badRequest("source is required");
    }
    if (typeof obj.result_subtype !== "string" || obj.result_subtype.length === 0) {
      return badRequest("result_subtype is required");
    }
    const numOr0 = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) ? v : 0;
    const numOrNull = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const strOrNull = (v: unknown): string | null =>
      typeof v === "string" && v.length > 0 ? v : null;

    const row = registry.recordTurnUsage({
      conversation_id: strOrNull(obj.conversation_id),
      message_id: strOrNull(obj.message_id),
      source: obj.source,
      session_id: strOrNull(obj.session_id),
      model: strOrNull(obj.model),
      result_subtype: obj.result_subtype,
      input_tokens: numOr0(obj.input_tokens),
      output_tokens: numOr0(obj.output_tokens),
      cache_creation_input_tokens: numOr0(obj.cache_creation_input_tokens),
      cache_read_input_tokens: numOr0(obj.cache_read_input_tokens),
      total_cost_usd: numOr0(obj.total_cost_usd),
      duration_ms: numOrNull(obj.duration_ms),
      duration_api_ms: numOrNull(obj.duration_api_ms),
      num_turns: numOrNull(obj.num_turns),
      model_usage: obj.model_usage,
      raw_usage: obj.raw_usage,
    });
    return json({ id: row.id, created_at: row.created_at }, 201);
  }

  if (url.pathname === "/api/usage/summary" && req.method === "GET") {
    const sinceRaw = url.searchParams.get("since");
    const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : 0;
    const source = url.searchParams.get("source") ?? undefined;
    const summary = registry.turnUsageSummary({
      since: Number.isFinite(since) ? since : 0,
      source,
    });
    return json(summary);
  }

  if (url.pathname === "/api/usage/recent" && req.method === "GET") {
    const limitRaw = url.searchParams.get("limit");
    const limit = parsePositiveInt(limitRaw, 200);
    return json({ rows: registry.recentTurnUsage(limit) });
  }

  // ── rate-limit snapshot ────────────────────────────────────────────────

  if (url.pathname === "/api/rate-limits" && req.method === "POST") {
    const body = await readJson(req);
    if (!body || typeof body !== "object") {
      return badRequest("body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;
    if (typeof obj.rate_limit_type !== "string" || obj.rate_limit_type.length === 0) {
      return badRequest("rate_limit_type is required");
    }
    if (typeof obj.status !== "string" || obj.status.length === 0) {
      return badRequest("status is required");
    }
    const numOrNull = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const row = registry.upsertRateLimit({
      rate_limit_type: obj.rate_limit_type,
      status: obj.status,
      utilization: numOrNull(obj.utilization),
      resets_at: numOrNull(obj.resets_at),
      is_using_overage: !!obj.is_using_overage,
      surpassed_threshold: numOrNull(obj.surpassed_threshold),
      raw: obj.raw,
    });
    return json({ ok: true, updated_at: row.updated_at }, 200);
  }

  if (url.pathname === "/api/rate-limits" && req.method === "GET") {
    return json({ rows: registry.listRateLimitStates() });
  }

  // GET /api/rate-limits/snapshots?type=<bucket>&since=<ms>&limit=<n>
  // Append-only history for time-series UIs.
  if (url.pathname === "/api/rate-limits/snapshots" && req.method === "GET") {
    const sinceRaw = url.searchParams.get("since");
    const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : 0;
    const limit = parsePositiveInt(url.searchParams.get("limit"), 1000);
    const type = url.searchParams.get("type") ?? undefined;
    return json({
      rows: registry.listRateLimitSnapshots({
        rate_limit_type: type,
        since: Number.isFinite(since) ? since : 0,
        limit,
      }),
    });
  }

  // GET /api/rate-limits/derived
  // Per-bucket cap estimate computed from snapshot deltas × turn_usage.
  if (url.pathname === "/api/rate-limits/derived" && req.method === "GET") {
    return json({ rows: registry.deriveRateLimitCaps() });
  }

  // ── full-text message search ───────────────────────────────────────────
  //
  // GET /api/search?q=<fts5 expression>
  //   &limit=<1..200>            (default 20)
  //   &role=user|assistant|system|tool
  //   &conversation_id=<id>
  //   &since=<epoch_ms>          inclusive lower bound on created_at
  //   &until=<epoch_ms>          inclusive upper bound on created_at
  //   &include_archived=1        (default 0 — archived conversations skipped)
  //   &snippet_len=<1..64>       tokens of surrounding context (default 32)
  //
  // The query string is passed straight to FTS5's MATCH operator. Trigram
  // tokenizer means substrings work without quoting; FTS5 syntax for
  // phrases ("..."), boolean (AND/OR/NOT), and prefix (foo*) still
  // applies. Malformed expressions return [] rather than 400 — easier to
  // type-as-you-go in a UI.

  if (url.pathname === "/api/search" && req.method === "GET") {
    const q = url.searchParams.get("q");
    if (!q || q.trim().length === 0) {
      return badRequest("q is required");
    }
    const limit = parsePositiveInt(url.searchParams.get("limit"), 20);
    const snippetLen = parsePositiveInt(url.searchParams.get("snippet_len"), 32);
    const roleRaw = url.searchParams.get("role");
    const role = roleRaw && ["user", "assistant", "system", "tool"].includes(roleRaw)
      ? (roleRaw as "user" | "assistant" | "system" | "tool")
      : undefined;
    const conversationId = url.searchParams.get("conversation_id") ?? undefined;
    const sinceRaw = url.searchParams.get("since");
    const untilRaw = url.searchParams.get("until");
    const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : undefined;
    const until = untilRaw ? Number.parseInt(untilRaw, 10) : undefined;
    const includeArchived = url.searchParams.get("include_archived") === "1";

    const hits = registry.searchMessages(q, {
      limit,
      role,
      conversationId,
      since: Number.isFinite(since) ? since : undefined,
      until: Number.isFinite(until) ? until : undefined,
      includeArchived,
      snippetLen,
    });
    return json({ query: q, count: hits.length, hits });
  }

  return notFound();
}

function parsePositiveInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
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

export interface SerializedPendingPermission {
  request_id: string;
  tool: string;
  input: unknown;
  created_at: number;
}

/** Currently-pending AskUserQuestion serialized for the dashboard. Lets
 * a fresh page load (or a tab that missed the live frame) re-render the
 * interactive card without round-tripping the model. `questions` is the
 * verbatim AskUserQuestionInput shape. */
export interface SerializedPendingQuestion {
  request_id: string;
  tool_use_id: string | null;
  questions: unknown;
  created_at: number;
}

export interface SerializedConversation {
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
  /** Total persisted messages (any role). Cheap O(log n) count. */
  message_count: number;
  /** Most recent unresolved permission_request, or null. Surfacing
   * this on the conversation row replaces the c4-side
   * `pending_permission_request` cache: pool is the only writer of
   * permission state, so the conversation always knows. */
  pending_permission: SerializedPendingPermission | null;
  /** Most recent unresolved AskUserQuestion request, or null. Same
   * argument as pending_permission — pool owns the ledger so a refresh
   * doesn't lose the in-flight card. */
  pending_question: SerializedPendingQuestion | null;
  /** First user message, one-line, trimmed. Only included when the
   * caller asked for it (`?with_preview=1` on listing or always on
   * detail), since it's a separate query per row. */
  preview?: string | null;
}

export function serializeConversation(
  row: ConversationRow,
  registry: Registry,
  opts: { withPreview?: boolean } = {},
): SerializedConversation {
  const out: SerializedConversation = {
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
    message_count: registry.messageCount(row.id),
    pending_permission: serializePending(
      registry.findPendingPermissionForConversation(row.id),
    ),
    pending_question: serializePendingQuestion(
      registry.findPendingQuestionForConversation(row.id),
    ),
  };
  if (opts.withPreview) {
    out.preview = registry.firstUserMessagePreview(row.id);
  }
  return out;
}

function serializePending(
  row: PermissionRequestRow | null,
): SerializedPendingPermission | null {
  if (!row) return null;
  return {
    request_id: row.id,
    tool: row.tool,
    input: safeParse(row.input),
    created_at: row.created_at,
  };
}

function serializePendingQuestion(
  row: QuestionRequestRow | null,
): SerializedPendingQuestion | null {
  if (!row) return null;
  return {
    request_id: row.id,
    tool_use_id: row.tool_use_id,
    questions: safeParse(row.questions),
    created_at: row.created_at,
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
