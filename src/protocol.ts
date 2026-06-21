// protocol.ts — the entire wire surface for claude-pool v2
//
// inbound (client → pool): submit, subscribe, permission_response,
// question_response.
// outbound (pool → client): status, delta, permission_request,
// question_request, tool_use, tool_result. tool_use/tool_result let UIs
// render the agent's tool-call timeline live; the pool also persists a
// snapshot on the assistant row so reloads can render historical
// timelines. question_request/response is the structured-Q&A path that
// covers the AskUserQuestion built-in tool — without this, the SDK runs
// it interactively and there's no TUI to answer through, so it errors
// out and Claude proceeds with assumptions.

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

/** Answer from the user to an AskUserQuestion request. Shape mirrors the
 * SDK's AskUserQuestionOutput so we can hand it straight through to the
 * model: `answers` is keyed by question text → chosen label (or comma-
 * separated labels for multiSelect, or the freeform "Other" text the
 * user typed). `annotations` is optional and currently only carries an
 * optional `notes` field per question — we keep the shape open so future
 * UI niceties (preview captures, mockup acknowledgements, etc.) don't
 * need a wire-format bump. */
export interface QuestionResponseMessage {
  type: "question_response";
  request_id: string;
  answers: Record<string, string>;
  annotations?: Record<string, { preview?: string; notes?: string }>;
}

/** Ask the pool to abort an in-flight turn for a conversation. The
 * worker's SDK iterator is interrupted (best-effort — the SDK's own
 * `.interrupt()` is called if exposed), the assistant row is finalized
 * from whatever text/tool-calls accumulated up to that point, and the
 * conversation transitions back to `idle`. No-op when the conversation
 * isn't currently streaming. */
export interface InterruptMessage {
  type: "interrupt";
  conversation_id: string;
}

export type InboundMessage =
  | SubmitMessage
  | SubscribeMessage
  | PermissionResponseMessage
  | QuestionResponseMessage
  | InterruptMessage;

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

/** Structured-Q&A request emitted when Claude invokes the built-in
 * AskUserQuestion tool. The SDK's own implementation needs a TUI to
 * surface the question; in headless/server contexts that doesn't exist,
 * so we intercept the call via a PreToolUse hook, persist a row, fan this
 * event out to subscribers, and block the hook until a matching
 * `question_response` lands. UIs render selectable option chips per
 * question + a free-text "Other" field; the answer text gets handed back
 * to Claude as the tool's result (wrapped in a tool-error frame, but the
 * content reads as a normal answer to the model). `questions` is the
 * verbatim AskUserQuestionInput.questions array so the UI has everything
 * it needs to render — headers, options, descriptions, preview blobs. */
export interface QuestionRequestMessage {
  type: "question_request";
  request_id: string;
  conversation_id: string;
  /** Tool-use id this question is gating, when known. Lets the UI swap
   * the matching tool pill in-place rather than rendering a parallel
   * card. Falls back to null when the hook lacks the id (shouldn't
   * happen on Claude Code ≥ 2.1, but kept optional for compat). */
  tool_use_id: string | null;
  questions: Array<{
    question: string;
    header: string;
    multiSelect: boolean;
    options: Array<{ label: string; description: string; preview?: string }>;
  }>;
}

/** Emitted when the SDK declares a new tool_use block. `input` may be
 * empty {} at start (the SDK streams input separately) and gets
 * superseded by a `tool_use_update` once the full input lands on the
 * final assistant message. parent_tool_use_id is set for subagent
 * tool calls (e.g. Task spawning further tool use). */
export interface ToolUseMessage {
  type: "tool_use";
  conversation_id: string;
  id: string;
  name: string;
  input: unknown;
  parent_tool_use_id: string | null;
}

/** Emitted after `tool_use` when the SDK reports the complete input on
 * the final assistant message. UIs should patch the matching tool_use
 * pill in place rather than treating this as a new call. */
export interface ToolUseUpdateMessage {
  type: "tool_use_update";
  conversation_id: string;
  id: string;
  input: unknown;
}

/** Emitted when a tool returns. `is_error: true` means the tool itself
 * errored (or the canUseTool relay denied it). `content` is the tool's
 * output already flattened to a string. */
export interface ToolResultMessage {
  type: "tool_result";
  conversation_id: string;
  tool_use_id: string;
  is_error: boolean;
  content: string;
}

/** Sent to a client whose request we cannot honor (e.g. submit against
 * a conversation that doesn't exist). Delivered to the originating
 * socket only, NOT broadcast — there are no subscribers for an unknown
 * conversation_id, and even if there were, this is a per-request
 * failure, not a fan-out event. `code` is a stable machine-readable
 * tag; `message` is freeform for logs/UIs. */
export interface ErrorMessage {
  type: "error";
  conversation_id: string | null;
  code: "unknown_conversation" | "internal";
  message: string;
}

export type OutboundMessage =
  | StatusMessage
  | DeltaMessage
  | PermissionRequestMessage
  | QuestionRequestMessage
  | ToolUseMessage
  | ToolUseUpdateMessage
  | ToolResultMessage
  | ErrorMessage;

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
    case "question_response": {
      if (typeof obj.request_id !== "string") return null;
      if (!obj.answers || typeof obj.answers !== "object" || Array.isArray(obj.answers)) {
        return null;
      }
      // Coerce values to strings — the model's tool result expects strings
      // per AskUserQuestionOutput. Reject anything that can't be coerced.
      const answers: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.answers as Record<string, unknown>)) {
        if (typeof v !== "string") return null;
        answers[k] = v;
      }
      const annotations =
        obj.annotations && typeof obj.annotations === "object" && !Array.isArray(obj.annotations)
          ? (obj.annotations as Record<string, { preview?: string; notes?: string }>)
          : undefined;
      return {
        type: "question_response",
        request_id: obj.request_id,
        answers,
        ...(annotations ? { annotations } : {}),
      };
    }
    case "interrupt":
      if (typeof obj.conversation_id !== "string") return null;
      return {
        type: "interrupt",
        conversation_id: obj.conversation_id,
      };
    default:
      return null;
  }
}
