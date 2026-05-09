// config.ts — environment-driven config for claude-pool v2

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface PoolConfig {
  port: number;
  dbPath: string;
  logLevel: LogLevel;
}

const LOG_LEVELS: ReadonlySet<LogLevel> = new Set([
  "debug",
  "info",
  "warn",
  "error",
]);

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw && LOG_LEVELS.has(raw as LogLevel)) return raw as LogLevel;
  return "info";
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n <= 0 || n > 65535) return fallback;
  return n;
}

export function loadConfig(): PoolConfig {
  return {
    port: parsePort(process.env.POOL_PORT, 3200),
    dbPath: process.env.POOL_DB ?? "./pool.db",
    logLevel: parseLogLevel(process.env.POOL_LOG_LEVEL),
  };
}
