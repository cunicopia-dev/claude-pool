// worker.ts — implementations of the WorkerFn contract.
//
// `echoWorker` is the phase-1 stub kept alive for the protocol smoke test
// and the semaphore test. `sdkWorker` is phase 2: real Claude Agent SDK
// query() with streaming deltas, tool-call persistence, session resume,
// and permission relay routing.

import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type {
  CanUseTool,
  McpServerConfig,
  Options,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { shortId } from "./ids";
import type { WorkerCtx, WorkerFn } from "./server";

// ── phase-1 stub kept alive for tests ──────────────────────────────────────

/**
 * Emits a few fake deltas, persists an assistant message, returns. Owns its
 * own state lifecycle (queued → running → idle) and acquires the
 * semaphore so it shares the contention-and-queueing path with sdkWorker.
 */
export const echoWorker: WorkerFn = async (ctx) => {
  if (ctx.semaphore.inUse >= ctx.semaphore.size) {
    ctx.setState("queued");
  }
  const release = await ctx.semaphore.acquire();
  try {
    ctx.setState("running");

    const reply = `echo: ${ctx.user_content}`;
    const chunks = chunk(reply, Math.max(1, Math.ceil(reply.length / 3)));
    for (const c of chunks) {
      ctx.emit({ type: "delta", conversation_id: ctx.conversation_id, text: c });
      // a real timer (not just a microtask) so concurrent submits actually
      // contend on the semaphore — important for the queueing test
      await new Promise<void>((r) => setTimeout(r, 10));
    }
    ctx.registry.appendMessage({
      conversation_id: ctx.conversation_id,
      role: "assistant",
      content: reply,
    });
  } finally {
    ctx.setState("idle");
    release();
  }
};

function chunk(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) {
    out.push(s.slice(i, i + size));
  }
  return out;
}

// ── claude-code binary resolution ──────────────────────────────────────────
//
// On most glibc Linux servers (Ubuntu, Debian, Alpine-on-glibc, etc.) the
// SDK's auto-detection sometimes picks the musl binary which then fails at
// runtime. We pin the glibc build when present, falling back to musl, then
// to whatever the SDK can find on its own.

const CLAUDE_BINARY = (() => {
  // Try the SDK package directly via require.resolve so this works whether
  // we're invoked from the repo root or via a compiled binary.
  const candidates: string[] = [];
  try {
    // sdk.mjs lives in @anthropic-ai/claude-agent-sdk
    const sdkPkg = require.resolve("@anthropic-ai/claude-agent-sdk/package.json");
    const sdkDir = dirname(sdkPkg);
    // sdkDir = .../node_modules/@anthropic-ai/claude-agent-sdk
    const nm = resolve(sdkDir, "..");
    candidates.push(resolve(nm, "claude-agent-sdk-linux-x64", "claude"));
    candidates.push(resolve(nm, "claude-agent-sdk-linux-x64-musl", "claude"));
  } catch {
    // package not resolvable — fall through to undefined so the SDK picks
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
})();

// ── phase-2 SDK worker ─────────────────────────────────────────────────────

/**
 * Run a real turn through `@anthropic-ai/claude-agent-sdk`. Owns the
 * conversation's full lifecycle: state transitions, message persistence,
 * SDK session_id capture for resume, tool-call persistence on the assistant
 * row, and routing canUseTool through the permission relay.
 *
 * Auth is inherited from the daemon's environment (CLAUDE_CODE_OAUTH_TOKEN /
 * ANTHROPIC_API_KEY / ~/.claude credentials). Nothing is set here.
 */
export const sdkWorker: WorkerFn = async (ctx) => {
  // declare contention BEFORE we acquire so a queued conversation visibly
  // sits in `queued` until a slot frees up
  if (ctx.semaphore.inUse >= ctx.semaphore.size) {
    ctx.setState("queued");
  }
  const release = await ctx.semaphore.acquire();

  // Tool calls accumulate on the assistant row's tool_calls JSON column so
  // the registry can re-render them on a future fetch. (We do NOT broadcast
  // tool_use over the wire — that's not in the six message types.)
  type ToolCallRecord = {
    id: string;
    name: string;
    input: unknown;
    status: "running" | "done" | "error";
    result?: string;
  };
  const toolCalls: ToolCallRecord[] = [];

  let assistantContent = "";
  let assistantRowId: string | null = null;
  let newSessionId: string | null = null;
  let lastError: string | null = null;

  function persistAssistant(): void {
    // simple per-event update is acceptable for v2 phase 2 (per brief)
    if (assistantRowId === null) return;
    ctx.registry.updateMessage(assistantRowId, {
      content: assistantContent,
      tool_calls: toolCalls,
    });
  }

  function ensureAssistantRow(): void {
    if (assistantRowId !== null) return;
    const row = ctx.registry.appendMessage({
      conversation_id: ctx.conversation_id,
      role: "assistant",
      content: "",
    });
    assistantRowId = row.id;
  }

  try {
    ctx.setState("running");

    const conv = ctx.registry.getConversation(ctx.conversation_id);
    if (!conv) {
      // submit-handler already validated, but guard anyway
      throw new Error(`conversation ${ctx.conversation_id} vanished`);
    }

    // mcp_servers: parse the JSON column, validate it's a record-of-configs
    const mcpServers = parseMcpServers(conv.mcp_servers, ctx.log);

    // setting_sources: NULL → leave the SDK option unset (default: load all
    // filesystem settings + the user's plugins). An explicit JSON array
    // (including `[]` for isolation) is forwarded verbatim so the
    // conversation only sees the mcp_servers it declares.
    let settingSources: string[] | undefined;
    if (conv.setting_sources != null) {
      try {
        const parsed = JSON.parse(conv.setting_sources);
        if (Array.isArray(parsed)) settingSources = parsed as string[];
      } catch (e) {
        ctx.log("warn", "setting_sources: invalid JSON, ignoring:", e);
      }
    }

    // disallowed_tools: NULL → unset. Explicit JSON array → forwarded to the
    // SDK so those tools (or whole `mcp__server` prefixes) are removed.
    let disallowedTools: string[] | undefined;
    if (conv.disallowed_tools != null) {
      try {
        const parsed = JSON.parse(conv.disallowed_tools);
        if (Array.isArray(parsed)) disallowedTools = parsed as string[];
      } catch (e) {
        ctx.log("warn", "disallowed_tools: invalid JSON, ignoring:", e);
      }
    }

    // canUseTool: bridge each call to the permission relay. Persist a row,
    // broadcast permission_request, await the resolver — return shape the
    // SDK expects.
    const canUseTool: CanUseTool = async (toolName, input, _options) => {
      const conversationId = ctx.conversation_id;
      const reqRow = ctx.registry.createPermissionRequest({
        conversation_id: conversationId,
        tool: toolName,
        input,
      });

      ctx.setState("hand_raised");

      let decision: "allow" | "deny";
      try {
        decision = await ctx.awaitPermission({
          request_id: reqRow.id,
          conversation_id: conversationId,
          tool: toolName,
          input,
        });
      } finally {
        // back to running regardless of which way the answer went
        ctx.setState("running");
      }

      if (decision === "allow") {
        return {
          behavior: "allow",
          updatedInput: input,
        } satisfies PermissionResult;
      }
      return {
        behavior: "deny",
        message: `denied by claude-pool permission relay (request ${reqRow.id})`,
      } satisfies PermissionResult;
    };

    // Permission gate: when the conversation opted into 'bypassPermissions'
    // (e.g. trusted local UIs that don't want a per-tool allow/deny gate)
    // we skip the canUseTool relay entirely and tell the SDK to bypass.
    // The SDK requires allowDangerouslySkipPermissions:true to honor that
    // mode — that's the explicit acknowledgement that the gate is gone.
    // For every other mode the relay path runs as before.
    const bypassPermissions = conv.permission_mode === "bypassPermissions";

    // PreToolUse hook scoped to AskUserQuestion.
    //
    // Why a hook instead of canUseTool: hooks fire even when the
    // conversation is in bypassPermissions mode (the SDK explicitly
    // documents "PreToolUse hook denies bypass canUseTool"), and c4's
    // chat path defaults to bypass. Without this we lose the chance to
    // intercept questions on every conversation kc actually uses.
    //
    // What we do:
    //   1. Persist a question_requests row with the model's structured
    //      questions[] array.
    //   2. Broadcast a question_request frame to subscribers so UIs can
    //      render an interactive card.
    //   3. Park on awaitQuestion(request_id) — same mechanism as
    //      awaitPermission, just resolves with structured answers.
    //   4. Return decision='deny' with the structured answer baked into
    //      permissionDecisionReason. The SDK delivers that string to the
    //      model as the tool_result content. It IS technically flagged
    //      is_error=true, but Claude treats the reason as the answer
    //      payload — same handling pattern as a canUseTool deny.
    //
    // If parsing the model's input fails (e.g. a malformed questions
    // array), we fall through to allow — letting the built-in's own
    // error path fire is more transparent than swallowing the failure.
    const askUserQuestionHook = async (
      input: {
        hook_event_name: string;
        tool_name?: string;
        tool_input?: unknown;
        tool_use_id?: string;
      },
    ): Promise<{
      hookSpecificOutput?: {
        hookEventName: "PreToolUse";
        permissionDecision?: "allow" | "deny" | "ask" | "defer";
        permissionDecisionReason?: string;
      };
    }> => {
      if (input.tool_name !== "AskUserQuestion") {
        // Hook matcher should already filter, but defensive.
        return {};
      }
      const ti = input.tool_input as { questions?: unknown } | null;
      const questions = ti && Array.isArray(ti.questions) ? ti.questions : null;
      if (!questions || !questions.length) {
        // Malformed — let the built-in handle it so the error is visible.
        return {};
      }

      const row = ctx.registry.createQuestionRequest({
        conversation_id: ctx.conversation_id,
        tool_use_id: input.tool_use_id ?? null,
        questions,
      });

      // Hand-raised mirrors the permission relay's UX cue — the
      // sidebar dot in c4 flips amber, status pills update, etc.
      ctx.setState("hand_raised");

      // Coerce questions to the wire shape (mirrors AskUserQuestionInput
      // schema in @anthropic-ai/claude-agent-sdk/sdk-tools.d.ts).
      const wireQuestions = questions.map((q: any) => ({
        question: String(q?.question ?? ""),
        header: String(q?.header ?? ""),
        multiSelect: Boolean(q?.multiSelect),
        options: Array.isArray(q?.options)
          ? q.options.map((o: any) => ({
              label: String(o?.label ?? ""),
              description: String(o?.description ?? ""),
              ...(typeof o?.preview === "string" ? { preview: o.preview } : {}),
            }))
          : [],
      }));

      ctx.emit({
        type: "question_request",
        request_id: row.id,
        conversation_id: ctx.conversation_id,
        tool_use_id: input.tool_use_id ?? null,
        questions: wireQuestions,
      });

      let response: {
        answers: Record<string, string>;
        annotations?: Record<string, { preview?: string; notes?: string }>;
      };
      try {
        response = await ctx.awaitQuestion({
          request_id: row.id,
          conversation_id: ctx.conversation_id,
        });
      } finally {
        // Back to running regardless — the worker still has work to do
        // after the hook returns (model reads the result, may emit more
        // deltas / tool calls).
        ctx.setState("running");
      }

      // Build the AskUserQuestionOutput-shaped payload the model expects.
      // The SDK delivers `permissionDecisionReason` as the tool_result
      // content (with is_error=true, but Claude reads the content), so
      // the JSON shape gets the model right back on rails.
      const payload = {
        questions: wireQuestions,
        answers: response.answers ?? {},
        ...(response.annotations ? { annotations: response.annotations } : {}),
      };

      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: JSON.stringify(payload),
        },
      };
    };

    const sdkOpts: Options = {
      ...(bypassPermissions
        ? {
            permissionMode: "bypassPermissions" as const,
            allowDangerouslySkipPermissions: true,
          }
        : { canUseTool }),
      includePartialMessages: true,
      hooks: {
        PreToolUse: [
          {
            matcher: "AskUserQuestion",
            // Long timeout because we're waiting on a human. The
            // server-side awaitQuestion has its own permission-relay
            // timeout that fires first and auto-expires, so this is the
            // outer bound for the rare case where the SDK times the
            // hook out before the registry timer fires.
            timeout: 600,
            hooks: [
              async (input: unknown) => {
                return await askUserQuestionHook(
                  input as Parameters<typeof askUserQuestionHook>[0],
                );
              },
            ],
          },
        ],
      },
      ...(CLAUDE_BINARY ? { pathToClaudeCodeExecutable: CLAUDE_BINARY } : {}),
      ...(conv.system_prompt ? { systemPrompt: conv.system_prompt } : {}),
      ...(conv.model ? { model: conv.model } : {}),
      ...(conv.sdk_session_id ? { resume: conv.sdk_session_id } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(settingSources !== undefined ? { settingSources: settingSources as ("user" | "project" | "local")[] } : {}),
    };

    const iter = sdkQuery({
      prompt: ctx.user_content,
      options: sdkOpts,
    });

    // Wire the abort signal: when the daemon shuts down, end the iterator
    // gracefully. AsyncIterable doesn't have a built-in cancel, so we race
    // the consumer loop against the abort.
    const abortHandler = () => {
      // best-effort: ask the SDK iterator to interrupt if it exposes one
      try {
        const q = iter as unknown as { interrupt?: () => Promise<void> };
        if (typeof q.interrupt === "function") void q.interrupt();
      } catch {}
    };
    if (ctx.abortSignal.aborted) abortHandler();
    else ctx.abortSignal.addEventListener("abort", abortHandler, { once: true });

    try {
      for await (const m of iter as AsyncIterable<unknown>) {
        const ev = m as {
          type?: string;
          subtype?: string;
          session_id?: string;
          event?: { type?: string; delta?: { type?: string; text?: string }; content_block?: { type?: string; id?: string; name?: string; input?: unknown } };
          message?: { content?: unknown };
          parent_tool_use_id?: string | null;
          result?: unknown;
          // result-event fields (SDKResultSuccess / SDKResultError)
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_read_input_tokens?: number;
          } & Record<string, unknown>;
          modelUsage?: Record<string, { costUSD?: number } & Record<string, unknown>>;
          total_cost_usd?: number;
          duration_ms?: number;
          duration_api_ms?: number;
          num_turns?: number;
          // rate_limit_event fields (SDKRateLimitEvent)
          rate_limit_info?: {
            status?: string;
            resetsAt?: number;
            rateLimitType?: string;
            utilization?: number;
            isUsingOverage?: boolean;
            surpassedThreshold?: number;
          } & Record<string, unknown>;
        };

        // session_id: captured on the system/init for new sessions, also
        // present on every message. We persist the first one we see and
        // hold it as the resume key for the next turn.
        if (ev.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string") {
          newSessionId = ev.session_id;
        }

        const parentId = ev.parent_tool_use_id ?? null;

        // ── streaming text deltas (parent thread only) ─────────────────
        if (ev.type === "stream_event" && ev.event) {
          const inner = ev.event;
          if (
            inner.type === "content_block_delta"
            && inner.delta?.type === "text_delta"
            && typeof inner.delta.text === "string"
            && !parentId
          ) {
            ensureAssistantRow();
            assistantContent += inner.delta.text;
            ctx.emit({
              type: "delta",
              conversation_id: ctx.conversation_id,
              text: inner.delta.text,
            });
            persistAssistant();
          }
          // tool_use start: record on the assistant row + broadcast a
          // live event so UIs can render the pill the moment the tool
          // is invoked, not on turn-end.
          //
          // For ROOT tool calls we also weave a `<!--tool:id=X-->` marker
          // into the assistant's persisted content at the position the
          // tool fired. That lets chat surfaces render the natural turn
          // flow on reload (text → tool → text → tool) instead of
          // grouping all pills above the prose. Subagent calls (with a
          // parent_tool_use_id) are children of their parent's pill —
          // they don't get their own top-level marker, just the entry in
          // tool_calls[] which the UI surfaces inside the parent's
          // expanded view.
          if (
            inner.type === "content_block_start"
            && inner.content_block?.type === "tool_use"
            && typeof inner.content_block.id === "string"
            && typeof inner.content_block.name === "string"
          ) {
            const toolId = inner.content_block.id;
            const toolName = inner.content_block.name;
            const toolInput = inner.content_block.input ?? {};
            toolCalls.push({
              id: toolId,
              name: toolName,
              input: toolInput,
              status: "running",
            });
            ensureAssistantRow();
            if (!parentId) {
              // Safe charset only — the tool id comes from the SDK so it's
              // already well-formed, but we constrain anyway in case a
              // future block type gets wired through here.
              const safeId = toolId.replace(/[^a-zA-Z0-9_:\-]/g, "");
              assistantContent += `<!--tool:id=${safeId}-->`;
            }
            persistAssistant();
            ctx.emit({
              type: "tool_use",
              conversation_id: ctx.conversation_id,
              id: toolId,
              name: toolName,
              input: toolInput,
              parent_tool_use_id: parentId,
            });
          }
        }

        // ── final assistant message blocks (catch tool_use input + fallback text) ─
        if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
          for (const b of ev.message.content as Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>) {
            if (!parentId && b?.type === "text" && typeof b.text === "string" && !assistantContent) {
              ensureAssistantRow();
              assistantContent += b.text;
              ctx.emit({
                type: "delta",
                conversation_id: ctx.conversation_id,
                text: b.text,
              });
              persistAssistant();
            }
            if (b?.type === "tool_use" && typeof b.id === "string") {
              const existing = toolCalls.find((t) => t.id === b.id);
              if (existing) {
                // Final assistant block carries the COMPLETE input —
                // patch the in-place pill so expanded views show the
                // real args (the start event may have had {}).
                if (b.input != null) {
                  existing.input = b.input;
                  ctx.emit({
                    type: "tool_use_update",
                    conversation_id: ctx.conversation_id,
                    id: b.id,
                    input: b.input,
                  });
                }
              } else {
                toolCalls.push({
                  id: b.id,
                  name: b.name ?? "unknown",
                  input: b.input ?? {},
                  status: "running",
                });
                // Same marker-weave as the content_block_start branch —
                // this fallback fires for tools we didn't see start
                // (rare, but happens when the SDK collapses to the final
                // assistant block without intermediate stream events).
                ensureAssistantRow();
                if (!parentId) {
                  const safeId = b.id.replace(/[^a-zA-Z0-9_:\-]/g, "");
                  assistantContent += `<!--tool:id=${safeId}-->`;
                }
                ctx.emit({
                  type: "tool_use",
                  conversation_id: ctx.conversation_id,
                  id: b.id,
                  name: b.name ?? "unknown",
                  input: b.input ?? {},
                  parent_tool_use_id: parentId,
                });
              }
              ensureAssistantRow();
              persistAssistant();
            }
          }
        }

        // ── tool_result blocks (user-role) → mark tool call done/error ─
        if (ev.type === "user" && Array.isArray(ev.message?.content)) {
          for (const b of ev.message.content as Array<{ type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }>) {
            if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
              const tc = toolCalls.find((t) => t.id === b.tool_use_id);
              if (tc) {
                tc.status = b.is_error ? "error" : "done";
                const c = b.content;
                const text = typeof c === "string"
                  ? c
                  : Array.isArray(c)
                  ? c.map((p) => {
                    if (typeof p === "string") return p;
                    const obj = p as { text?: string };
                    return obj?.text ?? "";
                  }).join("").trim()
                  : "";
                tc.result = text.slice(0, 4000);
                persistAssistant();
                ctx.emit({
                  type: "tool_result",
                  conversation_id: ctx.conversation_id,
                  tool_use_id: b.tool_use_id,
                  is_error: !!b.is_error,
                  content: tc.result,
                });
              }
            }
          }
        }

        // ── result message (final aggregate) ───────────────────────────
        if (ev.type === "result" && ev.subtype === "success" && typeof ev.result === "string" && !assistantContent) {
          ensureAssistantRow();
          assistantContent = ev.result;
          ctx.emit({
            type: "delta",
            conversation_id: ctx.conversation_id,
            text: ev.result,
          });
          persistAssistant();
        }

        // ── usage capture (any result subtype: success or error) ────────
        // The SDK hands us tokens, cache hits/creations, and a precomputed
        // total_cost_usd. We persist verbatim — aggregation happens in
        // SQL on read. Errors still carry usage (the model billed before
        // the turn ran out of budget/turns), so we record them too.
        if (ev.type === "result" && typeof ev.subtype === "string" && ev.usage) {
          // pick a representative model name from modelUsage when present
          // (turns can span models; downstream can drill into model_usage)
          let modelName: string | null = null;
          if (ev.modelUsage && typeof ev.modelUsage === "object") {
            const keys = Object.keys(ev.modelUsage);
            if (keys.length > 0) modelName = keys[0]!;
          }
          if (!modelName && conv.model) modelName = conv.model;

          try {
            ctx.registry.recordTurnUsage({
              conversation_id: ctx.conversation_id,
              message_id: assistantRowId,
              source: "pool",
              session_id: newSessionId ?? conv.sdk_session_id ?? null,
              model: modelName,
              result_subtype: ev.subtype,
              input_tokens: Number(ev.usage.input_tokens ?? 0) | 0,
              output_tokens: Number(ev.usage.output_tokens ?? 0) | 0,
              cache_creation_input_tokens:
                Number(ev.usage.cache_creation_input_tokens ?? 0) | 0,
              cache_read_input_tokens:
                Number(ev.usage.cache_read_input_tokens ?? 0) | 0,
              total_cost_usd: Number(ev.total_cost_usd ?? 0) || 0,
              duration_ms: ev.duration_ms ?? null,
              duration_api_ms: ev.duration_api_ms ?? null,
              num_turns: ev.num_turns ?? null,
              model_usage: ev.modelUsage ?? null,
              raw_usage: ev.usage,
            });
          } catch (e) {
            // Never let usage logging break a turn. Surface to logs only.
            ctx.log("warn", "recordTurnUsage failed:",
              e instanceof Error ? e.message : String(e));
          }
        }

        // ── rate-limit snapshot ────────────────────────────────────────
        // Emitted whenever the SDK observes a rate-limit-info change.
        // Each event covers one bucket (five_hour, seven_day, etc); we
        // upsert by bucket so the table is always the latest /usage view.
        if (ev.type === "rate_limit_event" && ev.rate_limit_info) {
          const info = ev.rate_limit_info;
          if (typeof info.rateLimitType === "string" && typeof info.status === "string") {
            try {
              ctx.registry.upsertRateLimit({
                rate_limit_type: info.rateLimitType,
                status: info.status,
                utilization: typeof info.utilization === "number" ? info.utilization : null,
                resets_at: typeof info.resetsAt === "number" ? info.resetsAt : null,
                is_using_overage: !!info.isUsingOverage,
                surpassed_threshold:
                  typeof info.surpassedThreshold === "number" ? info.surpassedThreshold : null,
                raw: info,
              });
            } catch (e) {
              ctx.log("warn", "upsertRateLimit failed:",
                e instanceof Error ? e.message : String(e));
            }
          }
        }
      }
    } finally {
      ctx.abortSignal.removeEventListener("abort", abortHandler);
    }

    // persist final assistant content + the session_id for resume
    if (!assistantRowId) {
      ensureAssistantRow();
    }
    if (assistantContent === "" && lastError === null) {
      assistantContent = "(no response)";
    }
    persistAssistant();

    if (newSessionId) {
      ctx.registry.setConversationSdkSessionId(ctx.conversation_id, newSessionId);
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    ctx.log("error", `sdkWorker for ${ctx.conversation_id} threw:`, lastError);
    // best-effort persist whatever we accumulated, with the error appended
    if (assistantRowId !== null) {
      assistantContent = (assistantContent + `\n\n[error: ${lastError}]`).trim();
      persistAssistant();
    }
  } finally {
    // Expire any AskUserQuestion rows still pending for this
    // conversation — happens when the model abandoned the tool, the
    // turn was interrupted before the user answered, or the SDK
    // returned without firing the hook's await. Without this, the
    // dashboard would render a phantom "answer me" card on next load.
    // expirePendingQuestionsForConversation is a no-op when nothing is
    // pending, so this is safe to call unconditionally.
    try { ctx.registry.expirePendingQuestionsForConversation(ctx.conversation_id); }
    catch (e) { ctx.log("warn", "expire pending questions failed:", e); }
    ctx.setState("idle");
    release();
  }
};

// ── helpers ────────────────────────────────────────────────────────────────

function parseMcpServers(
  raw: string | null,
  log: WorkerCtx["log"],
): Record<string, McpServerConfig> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    log("warn", "mcp_servers: invalid JSON, ignoring:", e);
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    log("warn", "mcp_servers: must be an object map; ignoring");
    return null;
  }
  // We trust the SDK to validate per-server config shape — feeding it an
  // object map is enough.
  return parsed as Record<string, McpServerConfig>;
}

// keep a stable id helper available if the SDK ever fails to surface one
export function makeFallbackToolUseId(): string {
  return `tu_${shortId()}`;
}
