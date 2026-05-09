// registry.ts — typed CRUD over the sqlite registry

import type { Database } from "bun:sqlite";
import {
  type ConversationRow,
  type ConversationState,
  type MessageRow,
  type MessageRole,
  type PermissionMode,
  type PermissionRequestRow,
  type PermissionRequestState,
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
}
