// search.test.ts — full-text message search (schema v4, fts5 trigram).
//
// Two layers:
//   1) registry.searchMessages — the SQL/snippet/rank surface
//   2) GET /api/search — the REST sidecar that exposes it
//
// We use an in-memory db for the registry tests (fast, isolated) and
// spin up a real HTTP server for the REST test (proves wiring). Neither
// layer touches the SDK.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "../src/db";
import { Registry } from "../src/registry";
import { startServer, type ServerHandle, type WorkerFn } from "../src/server";

const noopWorker: WorkerFn = async (ctx) => {
  // tests here don't drive turns; supply a no-op so server boots
  ctx.setState("idle");
};

describe("registry.searchMessages", () => {
  const db = openDb(":memory:");
  const reg = new Registry(db);

  // Two conversations. One archived. Mix of roles. Substrings to verify
  // the trigram tokenizer (default fts5 word-tokenizer wouldn't match
  // `backup` against `backups`).
  const c1 = reg.createConversation({ model: "test", title: "litestream" });
  const c2 = reg.createConversation({ model: "test", title: "old archived chat" });

  reg.appendMessage({
    conversation_id: c1.id,
    role: "user",
    content: "should we use litestream for backups?",
  });
  reg.appendMessage({
    conversation_id: c1.id,
    role: "assistant",
    content: "litestream replicates WAL frames; great for sqlite",
  });
  reg.appendMessage({
    conversation_id: c1.id,
    role: "user",
    content: "what about postgres pgbackrest?",
  });
  reg.appendMessage({
    conversation_id: c2.id,
    role: "user",
    content: "old note about litestream from a deleted thread",
  });
  reg.patchConversation(c2.id, { archived: true });

  it("finds substring matches via trigram tokenizer", () => {
    const hits = reg.searchMessages("litestream");
    // 2 from c1 (active); c2 archived skipped by default
    expect(hits.length).toBe(2);
    for (const h of hits) {
      expect(h.conversation_id).toBe(c1.id);
      expect(h.content.toLowerCase()).toContain("litestream");
    }
  });

  it("trigram matches partial words (backup ⊂ backups)", () => {
    const hits = reg.searchMessages("backup");
    expect(hits.length).toBeGreaterThan(0);
    const found = hits.some((h) => h.content.includes("backups"));
    expect(found).toBe(true);
  });

  it("ranks better matches first (smaller bm25 = better)", () => {
    const hits = reg.searchMessages("litestream WAL");
    expect(hits.length).toBeGreaterThan(0);
    // assistant message has both terms; user only has 'litestream'.
    expect(hits[0].role).toBe("assistant");
    // bm25 returns negative — rank should be ascending
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i].rank).toBeGreaterThanOrEqual(hits[i - 1].rank);
    }
  });

  it("snippet wraps matches in « » markers", () => {
    const [hit] = reg.searchMessages("postgres");
    expect(hit.snippet).toContain("«postgres»");
  });

  it("includes conversation_title on every hit", () => {
    const hits = reg.searchMessages("litestream");
    for (const h of hits) expect(h.conversation_title).toBe("litestream");
  });

  it("respects role filter", () => {
    const hits = reg.searchMessages("litestream", { role: "user" });
    expect(hits.every((h) => h.role === "user")).toBe(true);
  });

  it("respects conversationId filter", () => {
    const hits = reg.searchMessages("litestream", { conversationId: c1.id });
    expect(hits.every((h) => h.conversation_id === c1.id)).toBe(true);
  });

  it("respects archived flag", () => {
    const skip = reg.searchMessages("litestream").length;
    const include = reg.searchMessages("litestream", { includeArchived: true }).length;
    expect(include).toBe(skip + 1);
  });

  it("respects since/until time bounds", () => {
    const all = reg.searchMessages("litestream");
    const earliest = Math.min(...all.map((h) => h.created_at));
    const future = reg.searchMessages("litestream", { since: earliest + 1_000_000_000 });
    expect(future.length).toBe(0);
  });

  it("clamps limit to [1, 200]", () => {
    expect(reg.searchMessages("litestream", { limit: 0 }).length).toBeLessThanOrEqual(1);
    expect(reg.searchMessages("litestream", { limit: 999 }).length).toBeLessThanOrEqual(200);
  });

  it("returns [] for empty query", () => {
    expect(reg.searchMessages("").length).toBe(0);
    expect(reg.searchMessages("   ").length).toBe(0);
  });

  it("returns [] (not throws) for malformed FTS5 expression", () => {
    expect(() => reg.searchMessages('"unterminated')).not.toThrow();
    expect(reg.searchMessages('"unterminated').length).toBe(0);
  });

  it("keeps the index live on insert", () => {
    const before = reg.searchMessages("ephemeral").length;
    reg.appendMessage({
      conversation_id: c1.id,
      role: "user",
      content: "ephemeral one-off mention",
    });
    expect(reg.searchMessages("ephemeral").length).toBe(before + 1);
  });

  it("keeps the index live on delete", () => {
    const target = reg.appendMessage({
      conversation_id: c1.id,
      role: "user",
      content: "transient throwaway content",
    });
    expect(reg.searchMessages("transient").length).toBeGreaterThan(0);
    db.run("DELETE FROM messages WHERE id = ?", [target.id]);
    expect(reg.searchMessages("transient").length).toBe(0);
  });

  it("keeps the index live on update", () => {
    const target = reg.appendMessage({
      conversation_id: c1.id,
      role: "user",
      content: "alpha placeholder",
    });
    expect(reg.searchMessages("alpha").length).toBeGreaterThan(0);
    reg.updateMessage(target.id, { content: "beta placeholder" });
    expect(reg.searchMessages("alpha").length).toBe(0);
    expect(reg.searchMessages("beta").length).toBeGreaterThan(0);
  });
});

describe("GET /api/search", () => {
  let workdir: string;
  let dbPath: string;
  let handle: ServerHandle;
  let baseUrl: string;

  beforeAll(async () => {
    workdir = mkdtempSync(join(tmpdir(), "claude-pool-search-"));
    dbPath = join(workdir, "pool.db");
    const db = openDb(dbPath);

    handle = startServer({
      port: 0, // ephemeral
      db,
      logLevel: "error",
      worker: noopWorker,
      workers: 1,
      permissionTimeoutSecs: 60,
    });
    baseUrl = `http://127.0.0.1:${handle.port}`;

    const c = handle.registry.createConversation({ model: "test", title: "search rest" });
    handle.registry.appendMessage({
      conversation_id: c.id,
      role: "user",
      content: "looking for the litestream config",
    });
    handle.registry.appendMessage({
      conversation_id: c.id,
      role: "assistant",
      content: "litestream replicates WAL frames",
    });
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(workdir, { recursive: true, force: true });
  });

  it("returns hits as JSON", async () => {
    const r = await fetch(`${baseUrl}/api/search?q=litestream`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { query: string; count: number; hits: unknown[] };
    expect(body.query).toBe("litestream");
    expect(body.count).toBe(2);
    expect(body.hits.length).toBe(2);
  });

  it("400s on missing q", async () => {
    const r = await fetch(`${baseUrl}/api/search`);
    expect(r.status).toBe(400);
  });

  it("respects role filter via query string", async () => {
    const r = await fetch(`${baseUrl}/api/search?q=litestream&role=assistant`);
    const body = (await r.json()) as { hits: { role: string }[] };
    expect(body.hits.every((h) => h.role === "assistant")).toBe(true);
  });

  it("returns empty hits, not 400, on malformed FTS expression", async () => {
    const r = await fetch(`${baseUrl}/api/search?q=%22unterminated`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { count: number };
    expect(body.count).toBe(0);
  });
});
