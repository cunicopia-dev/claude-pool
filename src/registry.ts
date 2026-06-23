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
  type QuestionRequestRow,
  type QuestionRequestState,
  type RateLimitSnapshotRow,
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
  /** Which filesystem setting sources the SDK should load for this
   * conversation. Omit (undefined) for the SDK default (loads all
   * sources + the user's plugins). Pass an explicit array — e.g. `[]`
   * for SDK isolation mode — to scope the conversation to only the
   * mcp_servers it declares. */
  setting_sources?: string[];
  /** Tool names (or `mcp__server` prefixes) to remove from the model's
   * context entirely. Forwarded to the SDK's disallowedTools. Reaches
   * things settingSources can't, e.g. account-level remote connectors. */
  disallowed_tools?: string[];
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

export interface CreateQuestionRequestInput {
  conversation_id: string;
  /** SDK-provided tool_use id, when the hook had access to it. May be
   * null if the hook fired without one (defensive — shouldn't happen on
   * current SDK versions but kept optional). */
  tool_use_id: string | null;
  /** Verbatim AskUserQuestionInput.questions array. Stored as JSON so
   * the UI gets the same structure the model produced. */
  questions: unknown;
}

export interface ResolveQuestionRequestInput {
  /** Map of question text → chosen label (or comma-separated labels for
   * multiSelect, or the freeform "Other" text). */
  answers: Record<string, string>;
  /** Optional per-question metadata (preview captures, freeform notes). */
  annotations?: Record<string, { preview?: string; notes?: string }>;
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
    const settingSources = input.setting_sources === undefined
      ? null
      : JSON.stringify(input.setting_sources);
    const disallowedTools = input.disallowed_tools === undefined
      ? null
      : JSON.stringify(input.disallowed_tools);

    this.db.run(
      `INSERT INTO conversations
         (id, title, model, system_prompt, mcp_servers, setting_sources,
          disallowed_tools, sdk_session_id, state, last_activity, created_at,
          archived, permission_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'idle', ?, ?, 0, ?)`,
      [
        id,
        input.title ?? null,
        input.model,
        input.system_prompt ?? null,
        mcp,
        settingSources,
        disallowedTools,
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
    patch: { title?: string | null; archived?: boolean; model?: string },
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
    if (patch.model !== undefined) {
      sets.push("model = ?");
      values.push(patch.model);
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

  // ── question requests (AskUserQuestion) ────────────────────────────────

  createQuestionRequest(input: CreateQuestionRequestInput): QuestionRequestRow {
    const id = shortId();
    const now = Date.now();
    const questionsJson = JSON.stringify(input.questions);

    this.db.run(
      `INSERT INTO question_requests
         (id, conversation_id, tool_use_id, questions, answers, state, created_at, resolved_at)
       VALUES (?, ?, ?, ?, NULL, 'pending', ?, NULL)`,
      [id, input.conversation_id, input.tool_use_id, questionsJson, now],
    );

    return {
      id,
      conversation_id: input.conversation_id,
      tool_use_id: input.tool_use_id,
      questions: questionsJson,
      answers: null,
      state: "pending",
      created_at: now,
      resolved_at: null,
    };
  }

  /** Find the most recent pending AskUserQuestion for a conversation —
   * used by UI on first paint (or after a refresh) so a question doesn't
   * disappear just because the live socket frame was missed. */
  findPendingQuestionForConversation(
    conversation_id: string,
  ): QuestionRequestRow | null {
    const row = this.db
      .query<QuestionRequestRow, [string]>(
        `SELECT * FROM question_requests
           WHERE conversation_id = ? AND state = 'pending'
           ORDER BY created_at DESC
           LIMIT 1`,
      )
      .get(conversation_id);
    return row ?? null;
  }

  /** Get any question row by id (any state). Lets the WS handler tell
   * stale/duplicate answers (`state != 'pending'`) from real ones. */
  getQuestionRequest(id: string): QuestionRequestRow | null {
    const row = this.db
      .query<QuestionRequestRow, [string]>(
        `SELECT * FROM question_requests WHERE id = ?`,
      )
      .get(id);
    return row ?? null;
  }

  /** Mark a question as answered with the user's structured response.
   * No-op (returns null) if the row already left 'pending' — guards
   * against a race between an in-flight answer and a timeout/expire. */
  resolveQuestionRequest(
    id: string,
    response: ResolveQuestionRequestInput,
  ): QuestionRequestRow | null {
    const payload: { answers: Record<string, string>; annotations?: ResolveQuestionRequestInput["annotations"] } = {
      answers: response.answers,
    };
    if (response.annotations) payload.annotations = response.annotations;
    this.db.run(
      `UPDATE question_requests
         SET state = 'answered', answers = ?, resolved_at = ?
       WHERE id = ? AND state = 'pending'`,
      [JSON.stringify(payload), Date.now(), id],
    );
    return this.getQuestionRequest(id);
  }

  /** Force a question into 'expired'. Used when the worker's await
   * times out or the daemon shuts down with pending awaiters. */
  expireQuestionRequest(id: string): QuestionRequestRow | null {
    this.db.run(
      `UPDATE question_requests
         SET state = 'expired', resolved_at = ?
       WHERE id = ? AND state = 'pending'`,
      [Date.now(), id],
    );
    return this.getQuestionRequest(id);
  }

  /** Mark every pending question for a conversation as expired in one
   * shot. Used by the worker's interrupt path so a stop button doesn't
   * leave a phantom card sitting on the dashboard. */
  expirePendingQuestionsForConversation(conversation_id: string): number {
    const res = this.db.run(
      `UPDATE question_requests
         SET state = 'expired', resolved_at = ?
       WHERE conversation_id = ? AND state = 'pending'`,
      [Date.now(), conversation_id],
    );
    return Number(res.changes ?? 0);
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

    // Read previous state so we can decide whether the new event is
    // worth appending to history. Without this filter, identical
    // back-to-back events (same status, same utilization) would still
    // create snapshot rows on every turn — pure noise.
    const prev = this.db
      .query<{
        utilization: number | null;
        status: string;
        resets_at: number | null;
        is_using_overage: number;
      }, [string]>(
        `SELECT utilization, status, resets_at, is_using_overage
           FROM rate_limit_state
          WHERE rate_limit_type = ?`,
      )
      .get(input.rate_limit_type);

    // Merge-upsert semantics: if the incoming row is missing a field
    // (most common: SDK rate_limit_event arrives without utilization)
    // we preserve whatever non-null value we already have. Without this,
    // the SDK's partial events wipe the OAuth poller's complete data on
    // any bucket the SDK happens to push between polls.
    //
    // Status is always replaced (the SDK is authoritative on status
    // transitions). Utilization, resets_at, and surpassed_threshold
    // coalesce. is_using_overage replaces (it's a boolean flag, no
    // "missing" state).
    const utilMerged =
      input.utilization != null ? input.utilization : (prev?.utilization ?? null);
    const resetsMerged =
      input.resets_at != null ? input.resets_at : (prev?.resets_at ?? null);

    this.db.run(
      `INSERT INTO rate_limit_state
         (rate_limit_type, status, utilization, resets_at,
          is_using_overage, surpassed_threshold, raw, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rate_limit_type) DO UPDATE SET
         status              = excluded.status,
         -- keep existing util/resets when incoming is NULL
         utilization         = COALESCE(excluded.utilization, rate_limit_state.utilization),
         resets_at           = COALESCE(excluded.resets_at,   rate_limit_state.resets_at),
         is_using_overage    = excluded.is_using_overage,
         surpassed_threshold = COALESCE(excluded.surpassed_threshold,
                                        rate_limit_state.surpassed_threshold),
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

    // Snapshot policy: keep volume low by *gating* on time + meaningful
    // transitions. Without this, polling every 60s would write ~10k
    // rows/week per bucket — useful for a real-time graph, useless for
    // history. Rules:
    //
    //   ALWAYS snapshot on:
    //     - first observation of a bucket
    //     - status transition          (allowed → warning → rejected)
    //     - reset-window change        (bucket rolled over)
    //     - overage flag flip
    //
    //   OTHERWISE snapshot only if:
    //     - utilization changed       AND
    //     - it's been ≥ 1 hour since the last snapshot for this bucket
    //
    // Tunable via POOL_SNAPSHOT_MIN_INTERVAL_MS (default 1h).
    const HOUR_MS = 60 * 60 * 1000;
    const minIntervalMs = (() => {
      const raw = process.env.POOL_SNAPSHOT_MIN_INTERVAL_MS;
      if (!raw) return HOUR_MS;
      const n = parseInt(raw, 10);
      return Number.isFinite(n) && n > 0 ? n : HOUR_MS;
    })();

    const statusChanged   = !prev || (prev.status ?? null) !== input.status;
    const resetsChanged   = !prev || resetsMerged !== (prev.resets_at ?? null);
    const overageChanged  = !prev
      || (prev.is_using_overage ? 1 : 0) !== (input.is_using_overage ? 1 : 0);
    const utilChanged     = utilMerged !== (prev?.utilization ?? null);

    let withinCooldown = false;
    if (prev && !statusChanged && !resetsChanged && !overageChanged) {
      // Look up the latest snapshot for this bucket and check its age.
      const lastSnap = this.db
        .query<{ observed_at: number }, [string]>(
          `SELECT observed_at FROM rate_limit_snapshots
             WHERE rate_limit_type = ?
             ORDER BY observed_at DESC LIMIT 1`,
        )
        .get(input.rate_limit_type);
      if (lastSnap && now - lastSnap.observed_at < minIntervalMs) {
        withinCooldown = true;
      }
    }

    const changed =
      !prev
      || statusChanged
      || resetsChanged
      || overageChanged
      || (utilChanged && !withinCooldown);

    if (changed) {
      this.db.run(
        `INSERT INTO rate_limit_snapshots
           (rate_limit_type, status, utilization, resets_at,
            is_using_overage, surpassed_threshold, raw, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.rate_limit_type,
          input.status,
          utilMerged,
          resetsMerged,
          input.is_using_overage ? 1 : 0,
          input.surpassed_threshold ?? null,
          raw,
          now,
        ],
      );
    }

    return {
      rate_limit_type: input.rate_limit_type,
      status: input.status,
      utilization: utilMerged,
      resets_at: resetsMerged,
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

  /** Snapshot history for a given bucket (or all buckets), newest first.
   * `since` is an epoch ms; pass 0 (or omit) for everything. Used by
   * dashboards to graph utilization over time. */
  listRateLimitSnapshots(opts: {
    rate_limit_type?: string;
    since?: number;
    limit?: number;
  } = {}): RateLimitSnapshotRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 500, 5000));
    const since = opts.since ?? 0;
    if (opts.rate_limit_type) {
      return this.db
        .query<RateLimitSnapshotRow, [string, number, number]>(
          `SELECT * FROM rate_limit_snapshots
             WHERE rate_limit_type = ? AND observed_at >= ?
             ORDER BY observed_at DESC
             LIMIT ?`,
        )
        .all(opts.rate_limit_type, since, limit);
    }
    return this.db
      .query<RateLimitSnapshotRow, [number, number]>(
        `SELECT * FROM rate_limit_snapshots
           WHERE observed_at >= ?
           ORDER BY observed_at DESC
           LIMIT ?`,
      )
      .all(since, limit);
  }

  /**
   * Estimate the actual token cap for each rate-limit bucket by joining
   * snapshot history against turn_usage.
   *
   * For each consecutive pair of snapshots (s_a, s_b) within the same
   * reset window for a bucket:
   *   ΔU         = s_b.utilization - s_a.utilization        (must be > 0)
   *   tokens     = SUM(turn_usage tokens between observed_at)
   *   tokens_per_pct = tokens / (ΔU * 100)
   *   cap_estimate   = tokens_per_pct * 100
   *
   * "tokens" depends on what the bucket counts:
   *   - five_hour, seven_day, overage → all input + cache + output across all models
   *   - seven_day_sonnet               → same, but only sonnet model rows
   *   - seven_day_opus                 → same, but only opus model rows
   *
   * We average cap_estimate across pairs (median would be more robust;
   * a small N here makes mean fine for now). NULL when we don't have
   * two usable snapshots yet.
   *
   * `tokens` for cap-counting purposes is total billable input-equivalent:
   *     input + cache_creation + cache_read + output
   *
   * Anthropic's plan limits are "tokens used" as they meter them; we
   * don't know exactly how they normalize cache reads/writes, so this
   * is a best-effort. Discrepancies are useful signal in their own
   * right — divergence between estimated cap and reality tells us
   * whether reads/writes are weighted differently.
   */
  deriveRateLimitCaps(): Array<{
    rate_limit_type: string;
    pairs: number;
    tokens_per_percent: number | null;
    estimated_cap_tokens: number | null;
    last_observed_at: number | null;
    last_utilization: number | null;
  }> {
    const types = this.db
      .query<{ rate_limit_type: string }, []>(
        `SELECT DISTINCT rate_limit_type FROM rate_limit_snapshots`,
      )
      .all();

    const out: Array<{
      rate_limit_type: string;
      pairs: number;
      tokens_per_percent: number | null;
      estimated_cap_tokens: number | null;
      last_observed_at: number | null;
      last_utilization: number | null;
    }> = [];

    for (const { rate_limit_type } of types) {
      const snaps = this.db
        .query<{
          observed_at: number;
          utilization: number | null;
          resets_at: number | null;
        }, [string]>(
          `SELECT observed_at, utilization, resets_at
             FROM rate_limit_snapshots
            WHERE rate_limit_type = ?
            ORDER BY observed_at ASC`,
        )
        .all(rate_limit_type);

      if (snaps.length < 2) {
        out.push({
          rate_limit_type,
          pairs: 0,
          tokens_per_percent: null,
          estimated_cap_tokens: null,
          last_observed_at: snaps[snaps.length - 1]?.observed_at ?? null,
          last_utilization: snaps[snaps.length - 1]?.utilization ?? null,
        });
        continue;
      }

      // Bucket → model filter for tokens-billed lookup.
      const modelFilter = modelFilterFor(rate_limit_type);

      const ratios: number[] = [];
      for (let i = 1; i < snaps.length; i++) {
        const a = snaps[i - 1]!;
        const b = snaps[i]!;
        // skip pair if reset window changed (utilization reset)
        if (a.resets_at != null && b.resets_at != null && a.resets_at !== b.resets_at) continue;
        if (a.utilization == null || b.utilization == null) continue;
        const dU = b.utilization - a.utilization; // 0..1 fraction
        if (dU <= 0) continue;

        const tokens = this.tokensBilledBetween(a.observed_at, b.observed_at, modelFilter);
        if (tokens <= 0) continue;

        // tokens per *percent* (integer-ish), so cap = ratio * 100
        const tokensPerPct = tokens / (dU * 100);
        ratios.push(tokensPerPct);
      }

      if (ratios.length === 0) {
        out.push({
          rate_limit_type,
          pairs: 0,
          tokens_per_percent: null,
          estimated_cap_tokens: null,
          last_observed_at: snaps[snaps.length - 1]?.observed_at ?? null,
          last_utilization: snaps[snaps.length - 1]?.utilization ?? null,
        });
        continue;
      }

      const mean = ratios.reduce((s, x) => s + x, 0) / ratios.length;
      out.push({
        rate_limit_type,
        pairs: ratios.length,
        tokens_per_percent: mean,
        estimated_cap_tokens: mean * 100,
        last_observed_at: snaps[snaps.length - 1]?.observed_at ?? null,
        last_utilization: snaps[snaps.length - 1]?.utilization ?? null,
      });
    }

    return out;
  }

  /** Internal: sum of (input + cache_creation + cache_read + output)
   * across turn_usage rows in [start, end], optionally filtered by a
   * model substring (e.g. "sonnet"). */
  private tokensBilledBetween(
    startMs: number,
    endMs: number,
    modelFilter: string | null,
  ): number {
    const SQL_BASE = `
      SELECT COALESCE(SUM(
        input_tokens
        + output_tokens
        + cache_creation_input_tokens
        + cache_read_input_tokens
      ), 0) AS total
      FROM turn_usage
      WHERE created_at > ? AND created_at <= ?
    `;
    if (modelFilter) {
      const row = this.db.query(`${SQL_BASE} AND model LIKE ?`).get(
        startMs,
        endMs,
        `%${modelFilter}%`,
      ) as { total: number } | null;
      return row?.total ?? 0;
    }
    const row = this.db.query(SQL_BASE).get(startMs, endMs) as
      | { total: number }
      | null;
    return row?.total ?? 0;
  }
}

/** Map a rate-limit bucket to a model-name substring filter for
 * tokens-billed lookups. Buckets that count all traffic return null. */
function modelFilterFor(rateLimitType: string): string | null {
  switch (rateLimitType) {
    case "seven_day_sonnet":
      return "sonnet";
    case "seven_day_opus":
      return "opus";
    default:
      return null;
  }
}
