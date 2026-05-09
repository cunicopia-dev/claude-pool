// protocol.ts — the entire wire surface for claude-pool v2
//
// six message types total. inbound (client → pool): submit, subscribe,
// permission_response. outbound (pool → client): status, delta,
// permission_request. nothing else crosses the websocket.

import type { ConversationState } from "./db";

// ── inbound ────────────────────────────────────────────────────────────────

export interface SubmitMessage {
  type: "submit";
  conversation_id: string;
  content: string;
}

export interface SubscribeMessage {
  type: "subscribe";
  conversation_ids: string[];
}

export interface PermissionResponseMessage {
  type: "permission_response";
  request_id: string;
  decision: "allow" | "deny";
}

export type InboundMessage =
  | SubmitMessage
  | SubscribeMessage
  | PermissionResponseMessage;

// ── outbound ───────────────────────────────────────────────────────────────

export interface StatusMessage {
  type: "status";
  conversation_id: string;
  state: ConversationState;
}

export interface DeltaMessage {
  type: "delta";
  conversation_id: string;
  text: string;
}

export interface PermissionRequestMessage {
  type: "permission_request";
  request_id: string;
  conversation_id: string;
  tool: string;
  input: unknown;
}

export type OutboundMessage =
  | StatusMessage
  | DeltaMessage
  | PermissionRequestMessage;

// ── parsing ────────────────────────────────────────────────────────────────

export function parseInbound(raw: string): InboundMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;

  switch (obj.type) {
    case "submit":
      if (typeof obj.conversation_id !== "string") return null;
      if (typeof obj.content !== "string") return null;
      return {
        type: "submit",
        conversation_id: obj.conversation_id,
        content: obj.content,
      };
    case "subscribe":
      if (!Array.isArray(obj.conversation_ids)) return null;
      if (!obj.conversation_ids.every((x) => typeof x === "string")) return null;
      return {
        type: "subscribe",
        conversation_ids: obj.conversation_ids as string[],
      };
    case "permission_response":
      if (typeof obj.request_id !== "string") return null;
      if (obj.decision !== "allow" && obj.decision !== "deny") return null;
      return {
        type: "permission_response",
        request_id: obj.request_id,
        decision: obj.decision,
      };
    default:
      return null;
  }
}
