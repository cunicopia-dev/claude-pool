// db.ts — SQLite registry for claude-pool v2
//
// uses bun's built-in sqlite (zero deps). schema is migrated forward via
// the standard PRAGMA user_version dance — bump SCHEMA_VERSION and add a
// case to migrate() when the shape changes.

import { Database } from "bun:sqlite";

export type ConversationState = "idle" | "queued" | "running" | "hand_raised";
export type PermissionRequestState = "pending" | "allowed" | "denied";
export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface ConversationRow {
  id: string;
  title: string | null;
  model: string;
  system_prompt: string | null;
  mcp_servers: string | null; // JSON
  sdk_session_id: string | null;
  state: ConversationState;
  last_activity: number;
  created_at: number;
  archived: number; // 0|1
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

const SCHEMA_VERSION = 1;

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

  // future migrations go here, gated on `current < N`

  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}
