// protocol.test.ts — integration smoke for the v2 wire protocol.
//
// boots a real server on a random port, opens a real websocket, drives
// the protocol, and asserts both the message roundtrip and the persisted
// conversation/message state. no mocks.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../src/db";
import { parseInbound, type OutboundMessage } from "../src/protocol";
import { Registry } from "../src/registry";
import { startServer, type ServerHandle } from "../src/server";

let workdir: string;
let dbPath: string;
let handle: ServerHandle;
let registry: Registry;

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), "claude-pool-test-"));
  dbPath = join(workdir, "pool.db");
  const db = openDb(dbPath);
  // port: 0 → bun picks a free one; logLevel: error so the test output is quiet
  handle = startServer({ db, port: 0, logLevel: "error" });
  registry = handle.registry;
});

afterAll(async () => {
  await handle.stop();
  if (existsSync(workdir)) rmSync(workdir, { recursive: true, force: true });
});

interface Recorded {
  events: OutboundMessage[];
  closeCode: number;
}

/**
 * connect, run a script of inbound sends, then collect outbound events
 * until either a status=idle for the watched conversation lands or a
 * timeout trips.
 */
async function runProtocol(
  watchConvId: string,
  sends: object[],
  timeoutMs = 2000,
): Promise<Recorded> {
  const url = `ws://127.0.0.1:${handle.port}/ws`;
  const events: OutboundMessage[] = [];

  return await new Promise<Recorded>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`protocol timeout after ${timeoutMs}ms; events=${JSON.stringify(events)}`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      for (const m of sends) ws.send(JSON.stringify(m));
    });
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data as string) as OutboundMessage;
      events.push(msg);
      if (
        msg.type === "status"
        && msg.state === "idle"
        && msg.conversation_id === watchConvId
      ) {
        clearTimeout(timeout);
        ws.close();
      }
    });
    ws.addEventListener("close", (ev) => {
      clearTimeout(timeout);
      resolve({ events, closeCode: ev.code });
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

describe("v2 protocol", () => {
  it("submit → status running → delta(s) → status idle, with persisted messages", async () => {
    const conv = registry.createConversation({ model: "stub" });

    const { events } = await runProtocol(conv.id, [
      { type: "subscribe", conversation_ids: [conv.id] },
      { type: "submit", conversation_id: conv.id, content: "hello world" },
    ]);

    // first event must be status running
    expect(events[0]).toMatchObject({
      type: "status",
      conversation_id: conv.id,
      state: "running",
    });

    // last event must be status idle
    const last = events[events.length - 1];
    expect(last).toMatchObject({
      type: "status",
      conversation_id: conv.id,
      state: "idle",
    });

    // at least one delta in between
    const deltas = events.filter((e) => e.type === "delta");
    expect(deltas.length).toBeGreaterThan(0);
    // every delta carries the right conversation id
    for (const d of deltas) {
      expect(d.conversation_id).toBe(conv.id);
    }
    // concatenated delta text equals the echo stub's reply
    const reconstituted = deltas.map((d) => (d as { text: string }).text).join("");
    expect(reconstituted).toBe("echo: hello world");

    // persisted state: user + assistant rows
    const msgs = registry.recentMessages(conv.id);
    expect(msgs.length).toBe(2);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[0]?.content).toBe("hello world");
    expect(msgs[1]?.role).toBe("assistant");
    expect(msgs[1]?.content).toBe("echo: hello world");

    // conversation should be back to idle in the registry too
    const conv2 = registry.getConversation(conv.id);
    expect(conv2?.state).toBe("idle");
  });

  it("parses interrupt messages; rejects malformed ones", () => {
    expect(parseInbound(JSON.stringify({ type: "interrupt", conversation_id: "abc" })))
      .toEqual({ type: "interrupt", conversation_id: "abc" });
    expect(parseInbound(JSON.stringify({ type: "interrupt" }))).toBeNull();
    expect(parseInbound(JSON.stringify({ type: "interrupt", conversation_id: 42 }))).toBeNull();
  });

  it("interrupt for an unknown / not-in-flight conversation is a silent no-op", async () => {
    const url = `ws://127.0.0.1:${handle.port}/ws`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "interrupt", conversation_id: "no-such-conv" }));
        // No reply is expected — give the server a tick, then close cleanly.
        setTimeout(() => { ws.close(); resolve(); }, 100);
      });
      ws.addEventListener("error", reject);
    });
    // Daemon is still healthy: a regular submit still completes.
    const conv = registry.createConversation({ model: "stub" });
    const { events } = await runProtocol(conv.id, [
      { type: "subscribe", conversation_ids: [conv.id] },
      { type: "submit", conversation_id: conv.id, content: "after-interrupt" },
    ]);
    expect(events.some((e) => e.type === "status" && e.state === "idle")).toBe(true);
  });

  it("submit for unknown conversation is dropped without crashing the daemon", async () => {
    // fire the unknown submit and don't wait for an idle that will never come
    const url = `ws://127.0.0.1:${handle.port}/ws`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", conversation_ids: ["does-not-exist"] }));
        ws.send(JSON.stringify({ type: "submit", conversation_id: "does-not-exist", content: "x" }));
        // give the server a moment to log/ignore the bad submit, then close
        setTimeout(() => { ws.close(); resolve(); }, 100);
      });
      ws.addEventListener("error", reject);
    });

    // and the daemon is still healthy: a real conversation still works
    const conv = registry.createConversation({ model: "stub" });
    const { events } = await runProtocol(conv.id, [
      { type: "subscribe", conversation_ids: [conv.id] },
      { type: "submit", conversation_id: conv.id, content: "ping" },
    ]);
    expect(events.some((e) => e.type === "status" && e.state === "idle")).toBe(true);
  });
});
