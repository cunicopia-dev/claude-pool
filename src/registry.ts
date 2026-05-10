// registry.ts — typed CRUD over the sqlite registry

import type { Database } from "bun:sqlite";
import {
  type ConversationRow,
  type ConversationState,
  type MessageRow,
  type MessageRole,
  type MessageSearchHit,
  type PermissionMode,
  type PermissionRequestRow,
  type PermissionRequestState,
  type RateLimitStateRow,
  type TurnUsageRow,
  type UsageSource,
} from "./db";
import { shortId } from "./ids";

export interface CreateConversationInput {
  model: string;
  title?: string;
  system_prompt?: string;
  mcp_servers?: unknown;
  /** SDK permission mode for this conversation. Defaults to 'default'
   * (canUseTool relay runs); clients can opt into 'bypassPermissions'
   * to skip the relay entirely. */
  permission_mode?: PermissionMode;
}

export interface AppendMessageInput {
  conversation_id: string;
  role: MessageRole;
  content: string;
  tool_calls?: unknown;
}

export interface CreatePermissionRequestInput {
  conversation_id: string;
  tool: string;
  input: unknown;
}

/**
 * One turn of LLM usage as captured from an SDK `result` event. All
 * token/cost fields come from the SDK directly — we don't compute them.
 *
 * `conversation_id` and `message_id` are nullable for sources that
 * aren't a chat conversation (e.g. one-shot voice turns).
 */
export interface RecordTurnUsageInput {
  conversation_id?: string | null;
  message_id?: string | null;
  source: UsageSource | string;
  session_id?: string | null;
  model?: string | null;
  result_subtype: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  total_cost_usd: number;
  duration_ms?: number | null;
  duration_api_ms?: number | null;
  num_turns?: number | null;
  /** Per-model breakdown (Record<modelName, ModelUsage>) verbatim from
   * the SDK result event. Stored as JSON for downstream drill-down. */
  model_usage?: unknown;
  /** Full SDK `usage` object verbatim, JSON-serialized. Forward-compat
   * for fields we don't break out into columns yet. */
  raw_usage?: unknown;
}

/** Snapshot of one rate-limit bucket from the SDK's `rate_limit_event`.
 * Upserts replace the previous row for that bucket. */
export interface UpsertRateLimitInput {
  rate_limit_type: string;
  status: string;
  utilization?: number | null;
  resets_at?: number | null;
  is_using_overage?: boolean;
  surpassed_threshold?: number | null;
  /** Full SDKRateLimitInfo object verbatim, JSON-serialized. */
  raw?: unknown;
}

export class Registry {
  constructor(private readonly db: Database) {
    // Reap any conversations left in a non-idle state from a previous
    // process. If the daemon crashed mid-turn, those rows would still
    // claim state='running' and UIs would hang waiting for the worker
    // that no longer exists. The worker is the only writer of
    // non-idle states, so on startup nothing is legitimately running.
    this.db.run(
      `UPDATE conversations
         SET state = 'idle'
       WHERE state IN ('queued', 'running', 'hand_raised')`,
    );
  }

  // ── conversations ──────────────────────────────────────────────────────

  createConversation(input: CreateConversationInput): ConversationRow {
    const id = shortId();
    const now = Date.now();
    const mcp = input.mcp_servers === undefined
      ? null
      : JSON.stringify(input.mcp_servers);
    const permissionMode: PermissionMode = input.permission_mode ?? "default";

    this.db.run(
      `INSERT INTO conversations
         (id, title, model, system_prompt, mcp_servers, sdk_session_id,
          state, last_activity, created_at, archived, permission_mode)
       VALUES (?, ?, ?, ?, ?, NULL, 'idle', ?, ?, 0, ?)`,
      [
        id,
        input.title ?? null,
        input.model,
        input.system_prompt ?? null,
        mcp,
        now,
        now,
        permissionMode,
      ],
    );

    return this.getConversation(id)!;
  }

  getConversation(id: string): ConversationRow | null {
    const row = this.db
      .query<ConversationRow, [string]>(
        `SELECT * FROM conversations WHERE id = ?`,
      )
      .get(id);
    return row ?? null;
  }

  listConversations(opts: { includeArchived?: boolean } = {}): ConversationRow[] {
    const where = opts.includeArchived ? "" : "WHERE archived = 0";
    return this.db
      .query<ConversationRow, []>(
        `SELECT * FROM conversations ${where} ORDER BY last_activity DESC`,
      )
      .all();
  }

  setConversationState(id: string, state: ConversationState): void {
    this.db.run(
      `UPDATE conversations
         SET state = ?, last_activity = ?
       WHERE id = ?`,
      [state, Date.now(), id],
    );
  }

  touchConversation(id: string): void {
    this.db.run(
      `UPDATE conversations SET last_activity = ? WHERE id = ?`,
      [Date.now(), id],
    );
  }

  patchConversation(
    id: string,
    patch: { title?: string | null; archived?: boolean },
  ): ConversationRow | null {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    if (patch.title !== undefined) {
      sets.push("title = ?");
      values.push(patch.title);
    }
    if (patch.archived !== undefined) {
      sets.push("archived = ?");
      values.push(patch.archived ? 1 : 0);
    }

    if (sets.length === 0) return this.getConversation(id);

    values.push(id);
    this.db.run(
      `UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`,
      values,
    );
    return this.getConversation(id);
  }

  deleteConversation(id: string): boolean {
    const res = this.db.run(`DELETE FROM conversations WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  // ── messages ───────────────────────────────────────────────────────────

  appendMessage(input: AppendMessageInput): MessageRow {
    const id = shortId();
    const now = Date.now();
    const tool_calls = input.tool_calls === undefined
      ? null
      : JSON.stringify(input.tool_calls);

    this.db.run(
      `INSERT INTO messages
         (id, conversation_id, role, content, tool_calls, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, input.conversation_id, input.role, input.content, tool_calls, now],
    );

    this.touchConversation(input.conversation_id);

    return {
      id,
      conversation_id: input.conversation_id,
      role: input.role,
      content: input.content,
      tool_calls,
      created_at: now,
    };
  }

  updateMessage(
    id: string,
    patch: { content?: string; tool_calls?: unknown },
  ): MessageRow | null {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    if (patch.content !== undefined) {
      sets.push("content = ?");
      values.push(patch.content);
    }
    if (patch.tool_calls !== undefined) {
      sets.push("tool_calls = ?");
      values.push(patch.tool_calls === null ? null : JSON.stringify(patch.tool_calls));
    }

    if (sets.length === 0) {
      return this.db
        .query<MessageRow, [string]>(`SELECT * FROM messages WHERE id = ?`)
        .get(id) ?? null;
    }

    values.push(id);
    this.db.run(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`, values);

    const row = this.db
      .query<MessageRow, [string]>(`SELECT * FROM messages WHERE id = ?`)
      .get(id);
    if (row) this.touchConversation(row.conversation_id);
    return row ?? null;
  }

  setConversationSdkSessionId(id: string, sdk_session_id: string): void {
    this.db.run(
      `UPDATE conversations
         SET sdk_session_id = ?, last_activity = ?
       WHERE id = ?`,
      [sdk_session_id, Date.now(), id],
    );
  }

  recentMessages(conversation_id: string, limit = 50): MessageRow[] {
    return this.db
      .query<MessageRow, [string, number]>(
        `SELECT * FROM messages
         WHERE conversation_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(conversation_id, limit)
      .reverse();
  }

  /** First user message's content trimmed to a one-line preview. Used
   * by sidebar listings so the title isn't the only hint about what a
   * chat is about. Returns null if the conversation has no user
   * message yet. */
  firstUserMessagePreview(conversation_id: string, maxLen = 120): string | null {
    const row = this.db
      .query<{ content: string }, [string]>(
        `SELECT content FROM messages
           WHERE conversation_id = ? AND role = 'user'
           ORDER BY created_at ASC
           LIMIT 1`,
      )
      .get(conversation_id);
    if (!row) return null;
    const oneLine = row.content.replace(/\s+/g, " ").trim();
    return oneLine.length > maxLen
      ? oneLine.slice(0, maxLen - 1) + "…"
      : oneLine;
  }

  /** Count of all persisted messages for a conversation (any role).
   * Indexed by (conversation_id, created_at), so this is O(log n) per
   * row even at large scale. */
  messageCount(conversation_id: string): number {
    const row = this.db
      .query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?`,
      )
      .get(conversation_id);
    return row?.n ?? 0;
  }

  /**
   * Full-text search over message content using the FTS5 trigram
   * tokenizer (schema v4). Returns hits ranked by bm25 ascending —
   * FTS5 returns *negative* bm25 values where more-negative = better
   * match, so `ORDER BY rank ASC` puts the best hits first.
   *
   * The query string is passed straight to FTS5's MATCH operator. The
   * trigram tokenizer makes substrings work without quoting — searching
   * `litestream` finds it inside `litestream-style`. For phrase or
   * boolean queries, FTS5 syntax still applies (e.g. `"exact phrase"`,
   * `foo AND bar`, `foo NOT bar`).
   *
   * Filters are AND-composed:
   *   - role: restrict to user/assistant/system/tool messages
   *   - conversationId: restrict to one conversation
   *   - since: only messages with created_at >= this epoch-ms
   *   - until: only messages with created_at <= this epoch-ms
   *   - includeArchived: include archived conversations (off by default)
   */
  searchMessages(
    query: string,
    opts: {
      limit?: number;
      role?: MessageRole;
      conversationId?: string;
      since?: number;
      until?: number;
      includeArchived?: boolean;
      snippetLen?: number;
    } = {},
  ): MessageSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
    // FTS5 snippet() takes a hard cap on tokens (max 64). Anything
    // outside [1, 64] is clamped — caller convenience only.
    const snippetLen = Math.min(Math.max(opts.snippetLen ?? 32, 1), 64);

    const where: string[] = ["messages_fts MATCH ?"];
    const params: (string | number)[] = [trimmed];

    if (opts.role) {
      where.push("m.role = ?");
      params.push(opts.role);
    }
    if (opts.conversationId) {
      where.push("m.conversation_id = ?");
      params.push(opts.conversationId);
    }
    if (typeof opts.since === "number") {
      where.push("m.created_at >= ?");
      params.push(opts.since);
    }
    if (typeof opts.until === "number") {
      where.push("m.created_at <= ?");
      params.push(opts.until);
    }
    if (!opts.includeArchived) {
      where.push("c.archived = 0");
    }

    // snippet() uses column 0 (content), '«'/'»' as match markers
    // (easy to strip if a UI doesn't want them), '…' as ellipsis, and
    // `snippetLen` tokens of context.
    const sql = `
      SELECT
        m.id,
        m.conversation_id,
        c.title             AS conversation_title,
        m.role,
        m.content,
        snippet(messages_fts, 0, '«', '»', '…', ?) AS snippet,
        bm25(messages_fts)  AS rank,
        m.created_at
      FROM messages_fts
      JOIN messages m       ON m.rowid = messages_fts.rowid
      JOIN conversations c  ON c.id    = m.conversation_id
      WHERE ${where.join(" AND ")}
      ORDER BY rank ASC, m.created_at DESC
      LIMIT ?
    `;
    params.unshift(snippetLen); // first ? in SELECT is snippet length
    params.push(limit);

    try {
      return this.db
        .query<MessageSearchHit, (string | number)[]>(sql)
        .all(...params);
    } catch (err) {
      // FTS5 throws SQLiteError for malformed match expressions
      // (unbalanced quotes, dangling operators, etc). Translate to
      // empty results rather than 500ing the caller — the UI gets to
      // ask again. Real bugs still surface via stderr / the typeof
      // check below.
      if (
        err instanceof Error &&
        (err.constructor.name === "SQLiteError" ||
          /fts5|syntax error|unterminated|malformed/i.test(err.message))
      ) {
        return [];
      }
      throw err;
    }
  }

  // ── permission requests ────────────────────────────────────────────────

  createPermissionRequest(input: CreatePermissionRequestInput): PermissionRequestRow {
    const id = shortId();
    const now = Date.now();
    const inputJson = JSON.stringify(input.input);

    this.db.run(
      `INSERT INTO permission_requests
         (id, conversation_id, tool, input, state, created_at, resolved_at)
       VALUES (?, ?, ?, ?, 'pending', ?, NULL)`,
      [id, input.conversation_id, input.tool, inputJson, now],
    );

    return {
      id,
      conversation_id: input.conversation_id,
      tool: input.tool,
      input: inputJson,
      state: "pending",
      created_at: now,
      resolved_at: null,
    };
  }

  /** find the most recent pending permission_request for a conversation */
  findPendingPermissionForConversation(
    conversation_id: string,
  ): PermissionRequestRow | null {
    const row = this.db
      .query<PermissionRequestRow, [string]>(
        `SELECT * FROM permission_requests
           WHERE conversation_id = ? AND state = 'pending'
           ORDER BY created_at DESC
           LIMIT 1`,
      )
      .get(conversation_id);
    return row ?? null;
  }

  resolvePermissionRequest(
    id: string,
    decision: Exclude<PermissionRequestState, "pending">,
  ): PermissionRequestRow | null {
    this.db.run(
      `UPDATE permission_requests
         SET state = ?, resolved_at = ?
       WHERE id = ? AND state = 'pending'`,
      [decision, Date.now(), id],
    );
    const row = this.db
      .query<PermissionRequestRow, [string]>(
        `SELECT * FROM permission_requests WHERE id = ?`,
      )
      .get(id);
    return row ?? null;
  }

  // ── usage capture ──────────────────────────────────────────────────────
  //
  // The SDK's `result` event hands us tokens, cache hits/creations, and a
  // pre-computed `total_cost_usd`. We persist one row per turn from
  // every surface (chat path in worker.ts, voice in c4, anything else
  // that POSTs to /api/usage). Aggregation lives downstream.

  recordTurnUsage(input: RecordTurnUsageInput): TurnUsageRow {
    const now = Date.now();
    const modelUsage = input.model_usage === undefined || input.model_usage === null
      ? null
      : JSON.stringify(input.model_usage);
    const rawUsage = input.raw_usage === undefined || input.raw_usage === null
      ? null
      : JSON.stringify(input.raw_usage);

    const res = this.db.run(
      `INSERT INTO turn_usage
         (conversation_id, message_id, source, session_id, model,
          result_subtype, input_tokens, output_tokens,
          cache_creation_input_tokens, cache_read_input_tokens,
          total_cost_usd, duration_ms, duration_api_ms, num_turns,
          model_usage, raw_usage, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.conversation_id ?? null,
        input.message_id ?? null,
        input.source,
        input.session_id ?? null,
        input.model ?? null,
        input.result_subtype,
        input.input_tokens | 0,
        input.output_tokens | 0,
        input.cache_creation_input_tokens | 0,
        input.cache_read_input_tokens | 0,
        Number(input.total_cost_usd) || 0,
        input.duration_ms ?? null,
        input.duration_api_ms ?? null,
        input.num_turns ?? null,
        modelUsage,
        rawUsage,
        now,
      ],
    );

    return {
      id: Number(res.lastInsertRowid),
      conversation_id: input.conversation_id ?? null,
      message_id: input.message_id ?? null,
      source: input.source,
      session_id: input.session_id ?? null,
      model: input.model ?? null,
      result_subtype: input.result_subtype,
      input_tokens: input.input_tokens | 0,
      output_tokens: input.output_tokens | 0,
      cache_creation_input_tokens: input.cache_creation_input_tokens | 0,
      cache_read_input_tokens: input.cache_read_input_tokens | 0,
      total_cost_usd: Number(input.total_cost_usd) || 0,
      duration_ms: input.duration_ms ?? null,
      duration_api_ms: input.duration_api_ms ?? null,
      num_turns: input.num_turns ?? null,
      model_usage: modelUsage,
      raw_usage: rawUsage,
      created_at: now,
    };
  }

  /** Most recent N usage rows, newest first. Cheap O(log n) lookup via
   * idx_turn_usage_created. Used by aggregation/UI consumers; row-level
   * sums are left to SQL on the consumer side. */
  recentTurnUsage(limit = 200): TurnUsageRow[] {
    const n = Math.max(1, Math.min(limit, 5000));
    return this.db
      .query<TurnUsageRow, [number]>(
        `SELECT * FROM turn_usage ORDER BY created_at DESC LIMIT ?`,
      )
      .all(n);
  }

  /** Aggregate sums across a sliding window. `since` is an epoch ms. */
  turnUsageSummary(opts: { since?: number; source?: string } = {}): {
    rows: number;
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
    total_cost_usd: number;
  } {
    const since = opts.since ?? 0;
    const where: string[] = ["created_at >= ?"];
    const args: (number | string)[] = [since];
    if (opts.source) {
      where.push("source = ?");
      args.push(opts.source);
    }
    const sql = `
      SELECT
        COUNT(*)                                  AS rows,
        COALESCE(SUM(input_tokens), 0)            AS input_tokens,
        COALESCE(SUM(output_tokens), 0)           AS output_tokens,
        COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
        COALESCE(SUM(cache_read_input_tokens), 0)     AS cache_read_input_tokens,
        COALESCE(SUM(total_cost_usd), 0)          AS total_cost_usd
      FROM turn_usage
      WHERE ${where.join(" AND ")}
    `;
    const row = this.db.query(sql).get(...args) as {
      rows: number;
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
      total_cost_usd: number;
    } | null;
    return row ?? {
      rows: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      total_cost_usd: 0,
    };
  }

  // ── rate-limit snapshot ────────────────────────────────────────────────

  upsertRateLimit(input: UpsertRateLimitInput): RateLimitStateRow {
    const now = Date.now();
    const raw = input.raw === undefined || input.raw === null
      ? null
      : JSON.stringify(input.raw);

    this.db.run(
      `INSERT INTO rate_limit_state
         (rate_limit_type, status, utilization, resets_at,
          is_using_overage, surpassed_threshold, raw, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rate_limit_type) DO UPDATE SET
         status              = excluded.status,
         utilization         = excluded.utilization,
         resets_at           = excluded.resets_at,
         is_using_overage    = excluded.is_using_overage,
         surpassed_threshold = excluded.surpassed_threshold,
         raw                 = excluded.raw,
         updated_at          = excluded.updated_at`,
      [
        input.rate_limit_type,
        input.status,
        input.utilization ?? null,
        input.resets_at ?? null,
        input.is_using_overage ? 1 : 0,
        input.surpassed_threshold ?? null,
        raw,
        now,
      ],
    );

    return {
      rate_limit_type: input.rate_limit_type,
      status: input.status,
      utilization: input.utilization ?? null,
      resets_at: input.resets_at ?? null,
      is_using_overage: input.is_using_overage ? 1 : 0,
      surpassed_threshold: input.surpassed_threshold ?? null,
      raw,
      updated_at: now,
    };
  }

  listRateLimitStates(): RateLimitStateRow[] {
    return this.db
      .query<RateLimitStateRow, []>(
        `SELECT * FROM rate_limit_state ORDER BY rate_limit_type ASC`,
      )
      .all();
  }
}
