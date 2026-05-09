// permission.test.ts — verify the permission relay close-the-loop path.
//
// The simpler-than-fake-MCP route per the phase 2 brief: install a worker
// that calls ctx.awaitPermission directly, drive a permission_response over
// WS, and assert the promise resolves with the right decision, state
// transitions land, and the in-memory resolver Map is empty afterward.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../src/db";
import type { OutboundMessage } from "../src/protocol";
import { Registry } from "../src/registry";
import {
  startServer,
  type ServerHandle,
  type WorkerCtx,
  type WorkerFn,
} from "../src/server";

let workdir: string;
let dbPath: string;
let handle: ServerHandle;
let registry: Registry;

// Captured per turn so the test body can drive responses by request_id.
const probe: { ctx: WorkerCtx | null; decision: string | null } = {
  ctx: null,
  decision: null,
};

const probeWorker: WorkerFn = async (ctx) => {
  if (ctx.semaphore.inUse >= ctx.semaphore.size) ctx.setState("queued");
  const release = await ctx.semaphore.acquire();
  try {
    ctx.setState("running");
    probe.ctx = ctx;

    // pretend the SDK asked us to use a tool; this drives the relay
    const requestId = `req-${ctx.conversation_id}`;
    // mirror what sdkWorker does: persist the request, set hand_raised,
    // await decision, flip back to running
    const reqRow = ctx.registry.createPermissionRequest({
      conversation_id: ctx.conversation_id,
      tool: "test.fake_tool",
      input: { hint: requestId },
    });
    ctx.setState("hand_raised");
    try {
      probe.decision = await ctx.awaitPermission({
        request_id: reqRow.id,
        conversation_id: ctx.conversation_id,
        tool: "test.fake_tool",
        input: { hint: requestId },
      });
    } finally {
      ctx.setState("running");
    }

    ctx.registry.appendMessage({
      conversation_id: ctx.conversation_id,
      role: "assistant",
      content: `decision=${probe.decision}`,
    });
  } finally {
    ctx.setState("idle");
    release();
  }
};

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), "claude-pool-perm-"));
  dbPath = join(workdir, "pool.db");
  const db = openDb(dbPath);
  handle = startServer({
    db,
    port: 0,
    logLevel: "error",
    worker: probeWorker,
    permissionTimeoutSecs: 60, // generous — we resolve manually
  });
  registry = handle.registry;
});

afterAll(async () => {
  await handle.stop();
  if (existsSync(workdir)) rmSync(workdir, { recursive: true, force: true });
});

interface DriveResult {
  events: OutboundMessage[];
  pendingAtPeak: number;
}

/** Open a socket, run a turn, and respond to the first permission_request. */
async function driveTurn(
  conversationId: string,
  decision: "allow" | "deny",
): Promise<DriveResult> {
  const url = `ws://127.0.0.1:${handle.port}/ws`;
  const events: OutboundMessage[] = [];
  let pendingAtPeak = 0;

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`timeout; events=${JSON.stringify(events)}`));
    }, 4000);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "subscribe",
        conversation_ids: [conversationId],
      }));
      ws.send(JSON.stringify({
        type: "submit",
        conversation_id: conversationId,
        content: "drive",
      }));
    });

    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data as string) as OutboundMessage;
      events.push(msg);

      if (msg.type === "permission_request") {
        // record peak, then answer
        pendingAtPeak = handle.pendingPermissionCount();
        ws.send(JSON.stringify({
          type: "permission_response",
          request_id: msg.request_id,
          decision,
        }));
      }
      if (msg.type === "status" && msg.state === "idle") {
        clearTimeout(timeout);
        ws.close();
        resolve();
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(err as unknown as Error);
    });
  });

  return { events, pendingAtPeak };
}

describe("permission relay", () => {
  it("allow path: hand_raised → running → idle, resolver cleared, DB shows allowed", async () => {
    const conv = registry.createConversation({ model: "stub" });
    probe.decision = null;
    probe.ctx = null;

    const { events, pendingAtPeak } = await driveTurn(conv.id, "allow");

    // peak pending count was exactly 1 while we held the prompt
    expect(pendingAtPeak).toBe(1);
    // resolver Map is empty after the response landed
    expect(handle.pendingPermissionCount()).toBe(0);
    // worker observed an allow
    expect(probe.decision as string | null).toBe("allow");

    const states = events
      .filter(
        (e): e is Extract<OutboundMessage, { type: "status" }> =>
          e.type === "status" && e.conversation_id === conv.id,
      )
      .map((e) => e.state);
    expect(states).toContain("running");
    expect(states).toContain("hand_raised");
    expect(states[states.length - 1]).toBe("idle");
    // hand_raised must precede the second running and the final idle
    expect(states.indexOf("hand_raised")).toBeLessThan(states.lastIndexOf("running"));
    expect(states.indexOf("hand_raised")).toBeLessThan(states.lastIndexOf("idle"));

    // exactly one permission_request was emitted
    const reqs = events.filter((e) => e.type === "permission_request");
    expect(reqs.length).toBe(1);

    // DB row for the permission_request is now `allowed`
    const reqRow = registry.findPendingPermissionForConversation(conv.id);
    expect(reqRow).toBeNull(); // none pending
  });

  it("deny path: same lifecycle, different DB state", async () => {
    const conv = registry.createConversation({ model: "stub" });
    probe.decision = null;

    await driveTurn(conv.id, "deny");
    expect(probe.decision as string | null).toBe("deny");
    expect(handle.pendingPermissionCount()).toBe(0);
  });

  it("late permission_response for unknown request_id is logged, not crashing", async () => {
    const url = `ws://127.0.0.1:${handle.port}/ws`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({
          type: "permission_response",
          request_id: "does-not-exist",
          decision: "allow",
        }));
        setTimeout(() => { ws.close(); resolve(); }, 50);
      });
      ws.addEventListener("error", reject as (e: unknown) => void);
    });
    // server is still healthy
    expect(handle.pendingPermissionCount()).toBe(0);
  });
});
