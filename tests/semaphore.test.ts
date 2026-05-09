// semaphore.test.ts — verify the semaphore actually queues work.
//
// Boots a server with POOL_WORKERS=1, fires two submits back-to-back, and
// asserts the second one transitions through `queued` before `running`.
// Uses the echo worker so we don't pay SDK costs.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../src/db";
import type { OutboundMessage } from "../src/protocol";
import { Registry } from "../src/registry";
import { startServer, type ServerHandle } from "../src/server";
import { createSemaphore } from "../src/semaphore";

let workdir: string;
let dbPath: string;
let handle: ServerHandle;
let registry: Registry;

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), "claude-pool-sem-"));
  dbPath = join(workdir, "pool.db");
  const db = openDb(dbPath);
  handle = startServer({
    db,
    port: 0,
    logLevel: "error",
    workers: 1,
  });
  registry = handle.registry;
});

afterAll(async () => {
  await handle.stop();
  if (existsSync(workdir)) rmSync(workdir, { recursive: true, force: true });
});

describe("semaphore primitive", () => {
  it("queues acquire calls past size and releases FIFO", async () => {
    const s = createSemaphore(2);
    const r1 = await s.acquire();
    const r2 = await s.acquire();
    expect(s.inUse).toBe(2);

    const order: number[] = [];
    const p3 = s.acquire().then((rel) => {
      order.push(3);
      return rel;
    });
    const p4 = s.acquire().then((rel) => {
      order.push(4);
      return rel;
    });

    expect(s.waiting).toBe(2);
    r1();
    const r3 = await p3;
    expect(order).toEqual([3]);
    r2();
    const r4 = await p4;
    expect(order).toEqual([3, 4]);

    r3();
    r4();
    expect(s.inUse).toBe(0);
  });

  it("rejects invalid sizes", () => {
    expect(() => createSemaphore(0)).toThrow();
    expect(() => createSemaphore(-1)).toThrow();
    expect(() => createSemaphore(1.5)).toThrow();
  });
});

describe("server with POOL_WORKERS=1", () => {
  it("second concurrent submit lands in `queued` before `running`", async () => {
    const convA = registry.createConversation({ model: "stub" });
    const convB = registry.createConversation({ model: "stub" });

    const url = `ws://127.0.0.1:${handle.port}/ws`;

    // record everything for both conversations from a single subscriber
    const events: OutboundMessage[] = [];
    let idleCount = 0;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error(`timeout; events=${JSON.stringify(events)}`));
      }, 4000);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({
          type: "subscribe",
          conversation_ids: [convA.id, convB.id],
        }));
        // submit both in the same tick so the semaphore actually contends
        ws.send(JSON.stringify({
          type: "submit",
          conversation_id: convA.id,
          content: "first",
        }));
        ws.send(JSON.stringify({
          type: "submit",
          conversation_id: convB.id,
          content: "second",
        }));
      });

      ws.addEventListener("message", (e) => {
        const msg = JSON.parse(e.data as string) as OutboundMessage;
        events.push(msg);
        if (msg.type === "status" && msg.state === "idle") {
          idleCount++;
          if (idleCount === 2) {
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        }
      });

      ws.addEventListener("error", (err) => {
        clearTimeout(timeout);
        reject(err as unknown as Error);
      });
    });

    // Per-conversation status sequence
    const statesFor = (id: string) =>
      events
        .filter(
          (e): e is Extract<OutboundMessage, { type: "status" }> =>
            e.type === "status" && e.conversation_id === id,
        )
        .map((e) => e.state);

    const aStates = statesFor(convA.id);
    const bStates = statesFor(convB.id);

    // first conversation: never queued (slot was free), runs then idles
    expect(aStates).toEqual(["running", "idle"]);

    // second conversation: queued before running, then idle
    expect(bStates[0]).toBe("queued");
    expect(bStates).toContain("running");
    expect(bStates[bStates.length - 1]).toBe("idle");
    // queued must precede running
    expect(bStates.indexOf("queued")).toBeLessThan(bStates.indexOf("running"));
  });
});
