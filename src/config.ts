// config.ts — environment-driven config for claude-pool v2

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface PoolConfig {
  port: number;
  dbPath: string;
  logLevel: LogLevel;
  /** max concurrent SDK workers across all conversations */
  workers: number;
  /** seconds to wait for a permission_response before auto-denying */
  permissionTimeoutSecs: number;
  /** OAuth-backed /api/oauth/usage poller (drives the /usage dashboard). */
  usagePoller: {
    enabled: boolean;
    credentialsPath: string;
    intervalMs: number;
  };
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

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1) return fallback;
  return n;
}

export function loadConfig(): PoolConfig {
  const home = process.env.HOME ?? "/root";
  return {
    port: parsePort(process.env.POOL_PORT, 3200),
    dbPath: process.env.POOL_DB ?? "./pool.db",
    logLevel: parseLogLevel(process.env.POOL_LOG_LEVEL),
    workers: parsePositiveInt(process.env.POOL_WORKERS, 4),
    permissionTimeoutSecs: parsePositiveInt(
      process.env.POOL_PERMISSION_TIMEOUT_SECS,
      300,
    ),
    usagePoller: {
      // Disabled if the credentials file is missing at boot or if
      // POOL_USAGE_POLLER=0 is set explicitly. Default on.
      enabled: process.env.POOL_USAGE_POLLER !== "0",
      credentialsPath:
        process.env.CLAUDE_CREDENTIALS_PATH
        ?? `${home}/.claude/.credentials.json`,
      intervalMs: parsePositiveInt(
        process.env.POOL_USAGE_POLL_INTERVAL_MS,
        60_000,
      ),
    },
  };
}
