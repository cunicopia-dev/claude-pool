#!/usr/bin/env bun
// cli.ts — CLI entry point for claude-pool

import { loadConfig } from "./config";
import { Pool } from "./pool";
import { startApi } from "./api";

// ── Arg parsing ───────────────────────────────────────────────────────────

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function getPort(args: string[]): number {
  const raw = getFlag(args, "--port");
  return raw ? parseInt(raw, 10) : 3200;
}

// ── Client helpers ────────────────────────────────────────────────────────

async function apiCall(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<any> {
  const url = `http://localhost:${port}${path}`;
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return await res.json();
  } catch (err: any) {
    if (
      err?.code === "ECONNREFUSED" ||
      err?.message?.includes("ECONNREFUSED") ||
      err?.message?.includes("Unable to connect") ||
      err?.message?.includes("fetch failed")
    ) {
      console.error(
        "claude-pool is not running. Start it with: claude-pool start",
      );
      process.exit(1);
    }
    throw err;
  }
}

// ── Subcommands ───────────────────────────────────────────────────────────

async function cmdStart(args: string[]): Promise<void> {
  const configPath = getFlag(args, "--config");
  const config = await loadConfig(configPath);
  const port = config.apiPort;

  const pool = new Pool(config);
  const { server } = startApi(pool, port, config);

  console.log(
    `claude-pool v0.1.0 | port ${port} | max ${config.maxSessions} sessions`,
  );

  await pool.start();

  const shutdown = async () => {
    console.log("\nshutting down...");
    await pool.stop();
    server.stop(true);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdStatus(args: string[]): Promise<void> {
  const port = getPort(args);
  const [health, sessionsRes] = await Promise.all([
    apiCall(port, "GET", "/health"),
    apiCall(port, "GET", "/sessions"),
  ]);

  console.log(
    `claude-pool | status: ${health.status} | uptime: ${health.uptime}s | active: ${health.activeSessionCount}/${health.maxSessions} | mem: ${health.memoryUsageMb}MB`,
  );
  console.log("");

  const sessions = sessionsRes.sessions ?? [];
  if (sessions.length === 0) {
    console.log("  No sessions.");
    return;
  }

  // Table header
  const header = padRow("ID", "Name", "Status", "PID", "Idle Time", "Keep Warm");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const s of sessions) {
    const idleMs = Date.now() - s.lastActivity;
    const idleStr = formatIdle(idleMs);
    console.log(
      padRow(
        s.id.slice(0, 8),
        s.name,
        s.status,
        s.pid?.toString() ?? "-",
        idleStr,
        s.keepWarm ? "yes" : "no",
      ),
    );
  }
}

function padRow(
  id: string,
  name: string,
  status: string,
  pid: string,
  idle: string,
  warm: string,
): string {
  return [
    id.padEnd(10),
    name.padEnd(24),
    status.padEnd(10),
    pid.padEnd(8),
    idle.padEnd(12),
    warm,
  ].join("  ");
}

function formatIdle(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  return `${hr}h`;
}

async function cmdSpawn(args: string[]): Promise<void> {
  const port = getPort(args);
  const name = getFlag(args, "--name");
  const body: Record<string, unknown> = {};
  if (name) body.name = name;

  const info = await apiCall(port, "POST", "/sessions", body);
  if (info.error) {
    console.error(`Error: ${info.error}`);
    process.exit(1);
  }
  console.log(`Created session: ${info.name} (${info.id})`);
  console.log(`  Status: ${info.status} | PID: ${info.pid ?? "-"}`);
}

async function cmdKill(args: string[]): Promise<void> {
  const port = getPort(args);
  // First positional arg after "kill"
  const id = args.find((a) => !a.startsWith("--") && a !== "kill");
  if (!id) {
    console.error("Usage: claude-pool kill <session-id>");
    process.exit(1);
  }

  const result = await apiCall(port, "DELETE", `/sessions/${id}`);
  if (result.error) {
    console.error(`Error: ${result.error}`);
    process.exit(1);
  }
  console.log(`Killed session ${id}`);
}

async function cmdResume(args: string[]): Promise<void> {
  const port = getPort(args);
  const id = args.find((a) => !a.startsWith("--") && a !== "resume");
  if (!id) {
    console.error("Usage: claude-pool resume <session-id>");
    process.exit(1);
  }

  const info = await apiCall(port, "POST", `/sessions/${id}/resume`);
  if (info.error) {
    console.error(`Error: ${info.error}`);
    process.exit(1);
  }
  console.log(`Resumed session: ${info.name} (${info.id})`);
  console.log(`  Status: ${info.status} | PID: ${info.pid ?? "-"}`);
}

async function cmdConfig(args: string[]): Promise<void> {
  const configPath = getFlag(args, "--config");
  const config = await loadConfig(configPath);
  console.log(JSON.stringify(config, null, 2));
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  const restArgs = subcommand === args[0] ? args.slice(1) : args;

  switch (subcommand) {
    case "start":
      return cmdStart(restArgs);
    case "status":
      return cmdStatus(restArgs);
    case "spawn":
      return cmdSpawn(restArgs);
    case "kill":
      return cmdKill(restArgs);
    case "resume":
      return cmdResume(restArgs);
    case "config":
      return cmdConfig(restArgs);
    default:
      console.error(`Unknown command: ${subcommand}`);
      console.error(
        "Usage: claude-pool [start|status|spawn|kill|resume|config]",
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
