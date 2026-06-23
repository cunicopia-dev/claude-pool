// db.ts — SQLite registry for claude-pool v2
//
// uses bun's built-in sqlite (zero deps). schema is migrated forward via
// the standard PRAGMA user_version dance — bump SCHEMA_VERSION and add a
// case to migrate() when the shape changes.

import { Database } from "bun:sqlite";

export type ConversationState = "idle" | "queued" | "running" | "hand_raised";
export type PermissionRequestState = "pending" | "allowed" | "denied";
export type QuestionRequestState = "pending" | "answered" | "expired";
export type MessageRole = "user" | "assistant" | "system" | "tool";

/** Mirrors @anthropic-ai/claude-agent-sdk's PermissionMode. `default` is
 * the existing canUseTool relay path (every tool call awaits a UI
 * decision). `bypassPermissions` skips the relay entirely and lets the
 * SDK run tools without prompting — used by trusted local UIs (e.g. c4
 * on the home server) that don't want a permission gate per call. */
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "bypassPermissions";

export interface ConversationRow {
  id: string;
  title: string | null;
  model: string;
  system_prompt: string | null;
  mcp_servers: string | null; // JSON
  setting_sources: string | null; // JSON array of SettingSource, or null = SDK default (load all)
  disallowed_tools: string | null; // JSON array of tool-name / mcp__server prefixes to remove, or null
  sdk_session_id: string | null;
  state: ConversationState;
  last_activity: number;
  created_at: number;
  archived: number; // 0|1
  permission_mode: PermissionMode;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  tool_calls: string | null; // JSON
  created_at: number;
}

export interface PermissionRequestRow {
  id: string;
  conversation_id: string;
  tool: string;
  input: string; // JSON
  state: PermissionRequestState;
  created_at: number;
  resolved_at: number | null;
}

/** AskUserQuestion ledger row. Lives parallel to permission_requests
 * because the lifecycle is different: there's no allow/deny, just
 * pending → answered, and the payload we care about is the structured
 * answer the user picked. Persisted so the C4 web dashboard can re-paint
 * a pending question after a refresh — without this row, a page reload
 * mid-question would leave the model blocked on a hook that no UI knows
 * to answer. */
export interface QuestionRequestRow {
  id: string;
  conversation_id: string;
  /** The tool_use id from the SDK hook (when supplied). Lets UIs swap
   * the matching tool pill for the interactive card instead of stacking
   * a separate widget. */
  tool_use_id: string | null;
  /** Verbatim AskUserQuestionInput, JSON-encoded. */
  questions: string;
  /** Stringified AskUserQuestionOutput once the user answers; null while
   * pending. */
  answers: string | null;
  state: QuestionRequestState;
  created_at: number;
  resolved_at: number | null;
}

/** Rate-limit "buckets" reported by the SDK on rate_limit_event. The set
 * of values is documented in @anthropic-ai/claude-agent-sdk's
 * SDKRateLimitInfo.rateLimitType — we mirror it here as the primary key
 * of rate_limit_state so the latest snapshot per bucket is one row. */
export type RateLimitType =
  | "five_hour"
  | "seven_day"
  | "seven_day_opus"
  | "seven_day_sonnet"
  | "overage";

export type RateLimitStatus = "allowed" | "allowed_warning" | "rejected";

/** Source of a turn_usage row. Distinguishes the chat path (sdkWorker)
 * from out-of-process loggers (c4 voice, junior CLI scrapers, etc.) so
 * dashboards can attribute spend by surface. */
export type UsageSource = "pool" | "voice" | "external";

export interface TurnUsageRow {
  id: number;
  conversation_id: string | null;
  message_id: string | null;
  source: UsageSource | string;
  session_id: string | null;
  model: string | null;
  result_subtype: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  total_cost_usd: number;
  duration_ms: number | null;
  duration_api_ms: number | null;
  num_turns: number | null;
  model_usage: string | null; // JSON: Record<model, ModelUsage>
  raw_usage: string | null;   // JSON: full usage object (forward-compat)
  created_at: number;
}

export interface RateLimitStateRow {
  rate_limit_type: RateLimitType | string;
  status: RateLimitStatus | string;
  utilization: number | null;
  resets_at: number | null;
  is_using_overage: number; // 0|1
  surpassed_threshold: number | null;
  raw: string | null; // full SDKRateLimitInfo JSON
  updated_at: number;
}

/** A single hit from `Registry.searchMessages`. Mirrors `MessageRow`
 * plus FTS-derived fields: a snippet (with match-highlighting marks)
 * and the bm25 rank (lower is better) the trigram tokenizer scored. */
export interface MessageSearchHit {
  id: string;
  conversation_id: string;
  conversation_title: string | null;
  role: MessageRole;
  content: string;
  snippet: string;
  rank: number;
  created_at: number;
}

/** Append-only history of rate-limit events. `rate_limit_state` is the
 * current snapshot per bucket; this table is every snapshot we've ever
 * seen. Used to graph utilization over time AND to reverse-engineer the
 * actual token cap by joining against turn_usage between snapshots. */
export interface RateLimitSnapshotRow {
  id: number;
  rate_limit_type: string;
  status: string;
  utilization: number | null;
  resets_at: number | null;
  is_using_overage: number;
  surpassed_threshold: number | null;
  raw: string | null;
  observed_at: number;
}

const SCHEMA_VERSION = 8;

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

  if (current < 1) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE conversations (
          id              TEXT PRIMARY KEY,
          title           TEXT,
          model           TEXT NOT NULL,
          system_prompt   TEXT,
          mcp_servers     TEXT,
          sdk_session_id  TEXT,
          state           TEXT NOT NULL DEFAULT 'idle'
                          CHECK (state IN ('idle','queued','running','hand_raised')),
          last_activity   INTEGER NOT NULL,
          created_at      INTEGER NOT NULL,
          archived        INTEGER NOT NULL DEFAULT 0
                          CHECK (archived IN (0,1))
        );
        CREATE INDEX idx_conversations_last_activity
          ON conversations (archived, last_activity DESC);

        CREATE TABLE messages (
          id              TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL
                          REFERENCES conversations(id) ON DELETE CASCADE,
          role            TEXT NOT NULL
                          CHECK (role IN ('user','assistant','system','tool')),
          content         TEXT NOT NULL,
          tool_calls      TEXT,
          created_at      INTEGER NOT NULL
        );
        CREATE INDEX idx_messages_conversation
          ON messages (conversation_id, created_at);

        CREATE TABLE permission_requests (
          id              TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL
                          REFERENCES conversations(id) ON DELETE CASCADE,
          tool            TEXT NOT NULL,
          input           TEXT NOT NULL,
          state           TEXT NOT NULL DEFAULT 'pending'
                          CHECK (state IN ('pending','allowed','denied')),
          created_at      INTEGER NOT NULL,
          resolved_at     INTEGER
        );
        CREATE INDEX idx_perm_requests_conversation
          ON permission_requests (conversation_id, created_at);
      `);
    })();
  }

  if (current < 2) {
    // v2: per-conversation permission_mode. existing rows default to the
    // safe-by-default 'default' (canUseTool relay still runs) — clients
    // that want bypass opt in explicitly at create time.
    db.transaction(() => {
      db.exec(`
        ALTER TABLE conversations
          ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default'
            CHECK (permission_mode IN
              ('default','acceptEdits','plan','bypassPermissions'));
      `);
    })();
  }

  if (current < 3) {
    // v3: usage capture + rate-limit snapshot.
    //
    // `turn_usage` is one row per SDK `result` event — input/output
    // tokens, cache hit/creation tokens, and the cost the SDK computes
    // for us in `total_cost_usd`. We also stash the per-model breakdown
    // and the raw usage JSON so downstream queries can reach into beta
    // fields (server_tool_use, etc) without another migration.
    //
    // `rate_limit_state` is a *snapshot* table — one row per rate-limit
    // bucket the SDK emits via `rate_limit_event`. Upserts replace the
    // previous snapshot so a `SELECT * FROM rate_limit_state` is the
    // current `/usage` picture without history bloat.
    db.transaction(() => {
      db.exec(`
        CREATE TABLE turn_usage (
          id                              INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id                 TEXT,
          message_id                      TEXT,
          source                          TEXT NOT NULL,
          session_id                      TEXT,
          model                           TEXT,
          result_subtype                  TEXT NOT NULL,
          input_tokens                    INTEGER NOT NULL DEFAULT 0,
          output_tokens                   INTEGER NOT NULL DEFAULT 0,
          cache_creation_input_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_read_input_tokens         INTEGER NOT NULL DEFAULT 0,
          total_cost_usd                  REAL    NOT NULL DEFAULT 0,
          duration_ms                     INTEGER,
          duration_api_ms                 INTEGER,
          num_turns                       INTEGER,
          model_usage                     TEXT,
          raw_usage                       TEXT,
          created_at                      INTEGER NOT NULL
        );
        CREATE INDEX idx_turn_usage_created ON turn_usage(created_at DESC);
        CREATE INDEX idx_turn_usage_conv    ON turn_usage(conversation_id, created_at DESC);
        CREATE INDEX idx_turn_usage_source  ON turn_usage(source, created_at DESC);

        CREATE TABLE rate_limit_state (
          rate_limit_type      TEXT PRIMARY KEY,
          status               TEXT NOT NULL,
          utilization          REAL,
          resets_at            INTEGER,
          is_using_overage     INTEGER NOT NULL DEFAULT 0
                               CHECK (is_using_overage IN (0,1)),
          surpassed_threshold  REAL,
          raw                  TEXT,
          updated_at           INTEGER NOT NULL
        );
      `);
    })();
  }

  if (current < 4) {
    // v4: full-text search over messages.content using FTS5's trigram
    // tokenizer. Trigram handles substring + typo-tolerant matching out
    // of the box, which fits chat search better than the default unicode
    // tokenizer (no need to know the exact word boundary).
    //
    // The virtual table is a "contentless-style external content"
    // mirror: it doesn't store its own copy of the row, just references
    // `messages.rowid` and pulls content via the configured columns.
    // Keeping it in sync requires explicit triggers below — FTS5 won't
    // auto-update from the source table.
    //
    // Backfill is one INSERT...SELECT after the table is created. For
    // the corpus we have today (~250 messages) that's milliseconds; for
    // larger corpora SQLite still streams the index build incrementally.
    db.transaction(() => {
      db.exec(`
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          content,
          content='messages',
          content_rowid='rowid',
          tokenize='trigram'
        );

        -- backfill the index from existing rows
        INSERT INTO messages_fts(rowid, content)
          SELECT rowid, content FROM messages;

        -- keep the index live on writes
        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, content)
            VALUES (new.rowid, new.content);
        END;

        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
        END;

        CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
          INSERT INTO messages_fts(rowid, content)
            VALUES (new.rowid, new.content);
        END;
      `);
    })();
  }

  if (current < 5) {
    // v5: append-only rate-limit snapshot history.
    //
    // `rate_limit_state` keeps only the latest row per bucket — which is
    // perfect for "what's my utilization right now" but useless for
    // figuring out *how much I've actually spent* against a bucket. With
    // a history we can:
    //   - graph utilization over a week / 5h window
    //   - infer the actual token cap by joining against turn_usage:
    //       cap ≈ 100 / (Δutilization / tokens_billed_in_window)
    //
    // Inserts come from upsertRateLimit alongside the state upsert,
    // gated to "only if utilization actually changed" to avoid noise.
    db.transaction(() => {
      db.exec(`
        CREATE TABLE rate_limit_snapshots (
          id                   INTEGER PRIMARY KEY AUTOINCREMENT,
          rate_limit_type      TEXT NOT NULL,
          status               TEXT NOT NULL,
          utilization          REAL,
          resets_at            INTEGER,
          is_using_overage     INTEGER NOT NULL DEFAULT 0
                               CHECK (is_using_overage IN (0,1)),
          surpassed_threshold  REAL,
          raw                  TEXT,
          observed_at          INTEGER NOT NULL
        );
        CREATE INDEX idx_rl_snap_type_time
          ON rate_limit_snapshots (rate_limit_type, observed_at DESC);
        CREATE INDEX idx_rl_snap_observed
          ON rate_limit_snapshots (observed_at DESC);
      `);
    })();
  }

  if (current < 6) {
    // v6: AskUserQuestion ledger.
    //
    // Parallel to permission_requests but with a different lifecycle —
    // there's no allow/deny, just pending → answered (or expired on
    // timeout). Stores the SDK's AskUserQuestionInput.questions verbatim
    // so the dashboard can re-render the card after a page reload
    // without round-tripping the model. `answers` stays NULL until the
    // user picks an option (or types "Other" text); a `state` change to
    // 'answered' is the signal to the worker's pending await map.
    db.transaction(() => {
      db.exec(`
        CREATE TABLE question_requests (
          id              TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL
                          REFERENCES conversations(id) ON DELETE CASCADE,
          tool_use_id     TEXT,
          questions       TEXT NOT NULL,
          answers         TEXT,
          state           TEXT NOT NULL DEFAULT 'pending'
                          CHECK (state IN ('pending','answered','expired')),
          created_at      INTEGER NOT NULL,
          resolved_at     INTEGER
        );
        CREATE INDEX idx_question_requests_conversation
          ON question_requests (conversation_id, created_at);
      `);
    })();
  }

  if (current < 7) {
    // v7: per-conversation settingSources passthrough. NULL = SDK default
    // (omit the option → load all filesystem settings/plugins, matching
    // prior behavior). A client that wants isolation passes an explicit
    // JSON array — e.g. `[]` for SDK isolation mode (no ambient plugins),
    // and wires the MCP servers it actually wants via mcp_servers.
    db.transaction(() => {
      db.exec(`
        ALTER TABLE conversations
          ADD COLUMN setting_sources TEXT;
      `);
    })();
  }

  if (current < 8) {
    // v8: per-conversation disallowedTools passthrough. NULL = unset.
    // An explicit JSON array of tool names (or `mcp__server` prefixes to
    // drop a whole server) is forwarded to the SDK's disallowedTools so a
    // conversation can be scoped below what settingSources can reach —
    // e.g. removing account-level claude.ai remote connectors that aren't
    // filesystem settings.
    db.transaction(() => {
      db.exec(`
        ALTER TABLE conversations
          ADD COLUMN disallowed_tools TEXT;
      `);
    })();
  }

  // future migrations go here, gated on `current < N`

  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}
