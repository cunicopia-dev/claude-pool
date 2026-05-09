// sdk_worker.test.ts — real Claude Agent SDK turn over the v2 protocol.
//
// Skips gracefully if neither ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN,
// nor a usable ~/.claude/.credentials.json is present so CI can flag this
// without crashing the suite.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { openDb } from "../src/db";
import type { OutboundMessage } from "../src/protocol";
import { Registry } from "../src/registry";
import { startServer, type ServerHandle } from "../src/server";
import { sdkWorker } from "../src/worker";

function authPresent(): boolean {
  if (process.env.ANTHROPIC_API_KEY) return true;
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  return existsSync(join(homedir(), ".claude", ".credentials.json"));
}

const SDK_AUTH = authPresent();

let workdir: string;
let dbPath: string;
let handle: ServerHandle | null = null;
let registry: Registry;

beforeAll(() => {
  if (!SDK_AUTH) {
    console.log("[sdk_worker.test] SKIP: no ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN / ~/.claude/.credentials.json");
    return;
  }
  workdir = mkdtempSync(join(tmpdir(), "claude-pool-sdk-"));
  dbPath = join(workdir, "pool.db");
  const db = openDb(dbPath);
  handle = startServer({
    db,
    port: 0,
    logLevel: "error",
    worker: sdkWorker,
    workers: 2,
  });
  registry = handle.registry;
});

afterAll(async () => {
  if (handle) await handle.stop();
  if (workdir && existsSync(workdir)) rmSync(workdir, { recursive: true, force: true });
});

interface TurnResult {
  events: OutboundMessage[];
}

async function runOneTurn(
  conversationId: string,
  content: string,
  timeoutMs = 30_000,
): Promise<TurnResult> {
  if (!handle) throw new Error("server not booted");
  const url = `ws://127.0.0.1:${handle.port}/ws`;
  const events: OutboundMessage[] = [];

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`turn timeout after ${timeoutMs}ms; events=${events.length}`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "subscribe",
        conversation_ids: [conversationId],
      }));
      ws.send(JSON.stringify({
        type: "submit",
        conversation_id: conversationId,
        content,
      }));
    });
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data as string) as OutboundMessage;
      events.push(msg);
      if (
        msg.type === "status"
        && msg.state === "idle"
        && msg.conversation_id === conversationId
      ) {
        clearTimeout(timeout);
        ws.close();
      }
    });
    ws.addEventListener("close", () => resolve());
    ws.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(err as unknown as Error);
    });
  });

  return { events };
}

const calculatorSystem
  = "you are a calculator. respond with only the numeric answer, no words, no punctuation.";

describe.if(SDK_AUTH)("sdk worker — real model", () => {
  it("first turn produces an assistant message containing the answer", async () => {
    const conv = registry.createConversation({
      model: "claude-haiku-4-5",
      system_prompt: calculatorSystem,
    });

    await runOneTurn(conv.id, "what is 7+5", 30_000);

    const msgs = registry.recentMessages(conv.id);
    const assistant = msgs.find((m) => m.role === "assistant");
    expect(assistant).toBeTruthy();
    expect(assistant?.content ?? "").toContain("12");

    // session_id was captured for resume
    const conv2 = registry.getConversation(conv.id);
    expect(conv2?.sdk_session_id).toBeTruthy();
    expect(conv2?.state).toBe("idle");
  }, 35_000);

  it("second turn resumes and answers in context", async () => {
    // build a fresh conversation, take it through two turns
    const conv = registry.createConversation({
      model: "claude-haiku-4-5",
      system_prompt: calculatorSystem,
    });

    await runOneTurn(conv.id, "what is 7+5", 30_000);
    const conv1 = registry.getConversation(conv.id);
    expect(conv1?.sdk_session_id).toBeTruthy();

    await runOneTurn(conv.id, "and times 2", 30_000);
    const msgs = registry.recentMessages(conv.id);
    // last assistant should know 12*2 = 24
    const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
    expect(lastAssistant).toBeTruthy();
    expect(lastAssistant?.content ?? "").toContain("24");
  }, 70_000);
});

describe.if(!SDK_AUTH)("sdk worker — skipped", () => {
  it("noop: no SDK auth present", () => {
    expect(SDK_AUTH).toBe(false);
  });
});
