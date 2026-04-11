// config.ts — Types and config loading for claude-pool

import { existsSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

// ── Types ──────────────────────────────────────────────────────────────────

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface SessionDefaults {
  pluginDirs: string[];
  channels: string[];
  developmentChannels: string[];
  dangerouslySkipPermissions: boolean;
  workingDirectory: string;
  permissionMode?: string;
}

export interface PrimarySessionConfig {
  name: string;
  keepWarm: boolean;
  channels: string[];
  developmentChannels: string[];
  pluginDirs: string[];
  workingDirectory: string;
  dangerouslySkipPermissions: boolean;
  permissionMode?: string;
}

export interface PoolConfig {
  maxSessions: number;
  idleTimeoutMinutes: number;
  apiPort: number;
  primarySession?: PrimarySessionConfig;
  defaults: SessionDefaults;
  claudePath: string;
  stateFile: string;
  logLevel: LogLevel;
}

// ── Defaults ───────────────────────────────────────────────────────────────

export const DEFAULT_CONFIG: PoolConfig = {
  maxSessions: 5,
  idleTimeoutMinutes: 30,
  apiPort: 3200,
  defaults: {
    pluginDirs: [],
    channels: [],
    developmentChannels: [],
    dangerouslySkipPermissions: false,
    workingDirectory: process.cwd(),
  },
  claudePath: "claude",
  stateFile: process.env.CLAUDE_POOL_STATE_FILE ?? "pool.state.json",
  logLevel: "info",
};

// ── Deep merge ─────────────────────────────────────────────────────────────

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override: Record<string, unknown>,
): T {
  const result = { ...base } as Record<string, unknown>;
  for (const key of Object.keys(override)) {
    const baseVal = result[key];
    const overVal = override[key];
    if (isPlainObject(baseVal) && isPlainObject(overVal)) {
      result[key] = deepMerge(
        baseVal as Record<string, unknown>,
        overVal as Record<string, unknown>,
      );
    } else if (overVal !== undefined) {
      result[key] = overVal;
    }
  }
  return result as T;
}

// ── Config loading ─────────────────────────────────────────────────────────

const CONFIG_CANDIDATES = [
  join(process.cwd(), "pool.config.json"),
  join(homedir(), ".config", "claude-pool", "config.json"),
];

export async function loadConfig(path?: string): Promise<PoolConfig> {
  let filePath: string | null = null;

  if (path) {
    filePath = resolve(path);
    if (!existsSync(filePath)) {
      throw new Error(`Config file not found: ${filePath}`);
    }
  } else {
    for (const candidate of CONFIG_CANDIDATES) {
      if (existsSync(candidate)) {
        filePath = candidate;
        break;
      }
    }
  }

  if (!filePath) {
    return { ...DEFAULT_CONFIG, defaults: { ...DEFAULT_CONFIG.defaults } };
  }

  const raw = await Bun.file(filePath).text();
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return deepMerge(
    { ...DEFAULT_CONFIG, defaults: { ...DEFAULT_CONFIG.defaults } },
    parsed,
  );
}
