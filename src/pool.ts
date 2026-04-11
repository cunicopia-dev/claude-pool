// pool.ts — Pool class managing multiple Claude Code sessions

import { existsSync } from "fs";
import { resolve } from "path";
import type { PoolConfig, LogLevel } from "./config";
import { Session, type SessionSpawnConfig, type SessionInfo } from "./session";

// ── Logging ────────────────────────────────────────────────────────────────

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function log(
  level: LogLevel,
  minLevel: LogLevel,
  ...args: unknown[]
): void {
  if (LOG_PRIORITY[level] >= LOG_PRIORITY[minLevel]) {
    const tag = `[${level.toUpperCase()}] [pool]`;
    if (level === "error") {
      console.error(tag, ...args);
    } else if (level === "warn") {
      console.warn(tag, ...args);
    } else {
      console.log(tag, ...args);
    }
  }
}

// ── State persistence types ────────────────────────────────────────────────

interface PersistedSession {
  id: string;
  name: string;
  status: string;
  keepWarm: boolean;
  config: SessionSpawnConfig;
  restartCount: number;
}

interface PersistedState {
  sessions: PersistedSession[];
  savedAt: number;
}

// ── Pool options for creating sessions ─────────────────────────────────────

export interface CreateSessionOpts {
  name?: string;
  channels?: string[];
  developmentChannels?: string[];
  pluginDirs?: string[];
  workingDirectory?: string;
  dangerouslySkipPermissions?: boolean;
  permissionMode?: string;
  keepWarm?: boolean;
}

// ── Pool ───────────────────────────────────────────────────────────────────

export class Pool {
  private sessions: Map<string, Session> = new Map();
  private config: PoolConfig;
  private idleCheckInterval: Timer | null = null;

  constructor(config: PoolConfig) {
    this.config = config;
    this.loadState();
  }

  private log(level: LogLevel, ...args: unknown[]): void {
    log(level, this.config.logLevel, ...args);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.log("info", "starting pool");

    // Start idle sweep interval (every 60s)
    this.idleCheckInterval = setInterval(() => {
      this.idleSweep();
    }, 60_000);

    // Auto-spawn primary session if configured
    if (this.config.primarySession) {
      const ps = this.config.primarySession;
      this.log("info", `spawning primary session: ${ps.name}`);
      await this.createSession({
        name: ps.name,
        channels: ps.channels,
        developmentChannels: ps.developmentChannels,
        pluginDirs: ps.pluginDirs,
        workingDirectory: ps.workingDirectory,
        dangerouslySkipPermissions: ps.dangerouslySkipPermissions,
        permissionMode: ps.permissionMode,
        keepWarm: ps.keepWarm,
      });
    }
  }

  async stop(): Promise<void> {
    this.log("info", "stopping pool");

    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = null;
    }

    const kills = Array.from(this.sessions.values()).map((s) => s.kill());
    await Promise.allSettled(kills);

    this.saveState();
    this.log("info", "pool stopped");
  }

  // ── Session management ─────────────────────────────────────────────────

  async createSession(opts: CreateSessionOpts = {}): Promise<SessionInfo> {
    // Enforce max sessions (only count non-stopped)
    const active = Array.from(this.sessions.values()).filter(
      (s) => s.status !== "stopped" && s.status !== "crashed",
    );
    if (active.length >= this.config.maxSessions) {
      throw new Error(
        `Max sessions reached (${this.config.maxSessions}). Kill an existing session first.`,
      );
    }

    const id = crypto.randomUUID();
    const name = opts.name ?? `session-${id.slice(0, 8)}`;
    const defaults = this.config.defaults;

    const spawnConfig: SessionSpawnConfig = {
      channels: opts.channels ?? defaults.channels,
      developmentChannels: opts.developmentChannels ?? defaults.developmentChannels,
      pluginDirs: opts.pluginDirs ?? defaults.pluginDirs,
      workingDirectory: opts.workingDirectory ?? defaults.workingDirectory,
      dangerouslySkipPermissions:
        opts.dangerouslySkipPermissions ?? defaults.dangerouslySkipPermissions,
      permissionMode: opts.permissionMode ?? defaults.permissionMode,
    };

    const session = new Session(id, name, spawnConfig, {
      keepWarm: opts.keepWarm,
      claudePath: this.config.claudePath,
      logLevel: this.config.logLevel,
    });

    // Wire up crash handler
    session.onExit = (_s, code) => {
      if (code !== 0 && code !== null) {
        this.handleCrash(session);
      }
      this.saveState();
    };

    this.sessions.set(id, session);
    await session.spawn();
    this.saveState();

    return session.getInfo();
  }

  getSession(id: string): SessionInfo | null {
    const session = this.sessions.get(id);
    return session ? session.getInfo() : null;
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => s.getInfo());
  }

  async killSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    await session.kill();
    this.sessions.delete(id);
    this.saveState();
    this.log("info", `killed session ${session.name} (${id})`);
  }

  async resumeSession(id: string): Promise<SessionInfo> {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    if (session.status !== "stopped" && session.status !== "crashed") {
      throw new Error(
        `Session ${session.name} is ${session.status}, cannot resume`,
      );
    }

    // Enforce max sessions
    const active = Array.from(this.sessions.values()).filter(
      (s) => s.status !== "stopped" && s.status !== "crashed",
    );
    if (active.length >= this.config.maxSessions) {
      throw new Error(
        `Max sessions reached (${this.config.maxSessions}). Kill an existing session first.`,
      );
    }

    // Use claude's native session ID for resume (captured from lockfile)
    const info = session.getInfo();
    const claudeId = info.claudeSessionId ?? id;
    const resumeConfig: SessionSpawnConfig = {
      ...session.config,
      resumeSessionId: claudeId,
    };

    const newId = crypto.randomUUID();
    const resumed = new Session(newId, session.name, resumeConfig, {
      keepWarm: session.keepWarm,
      claudePath: this.config.claudePath,
      logLevel: this.config.logLevel,
    });

    resumed.onExit = (_s, code) => {
      if (code !== 0 && code !== null) {
        this.handleCrash(resumed);
      }
      this.saveState();
    };

    // Replace old session entry
    this.sessions.delete(id);
    this.sessions.set(newId, resumed);

    await resumed.spawn();
    this.saveState();

    this.log("info", `resumed session ${resumed.name} (${id} → ${newId})`);
    return resumed.getInfo();
  }

  // ── Idle sweep ─────────────────────────────────────────────────────────

  private idleSweep(): void {
    const timeoutMs = this.config.idleTimeoutMinutes * 60 * 1000;

    for (const session of this.sessions.values()) {
      if (session.keepWarm) continue;
      if (session.isIdle(timeoutMs)) {
        const idleMin = Math.round(session.timeSinceLastActivity() / 60_000);
        this.log(
          "info",
          `killing idle session ${session.name} (idle ${idleMin}m)`,
        );
        session.kill().catch((err) => {
          this.log("error", `error killing idle session ${session.name}:`, err);
        });
      }
    }
  }

  // ── Crash handler ──────────────────────────────────────────────────────

  private handleCrash(session: Session): void {
    session.recordRestart();
    const recentCrashes = session.recentRestartCount();

    if (recentCrashes < 3) {
      this.log(
        "warn",
        `session ${session.name} crashed (${recentCrashes}/3 in 5min), auto-restarting`,
      );
      session.spawn().catch((err) => {
        this.log(
          "error",
          `failed to restart crashed session ${session.name}:`,
          err,
        );
      });
    } else {
      this.log(
        "error",
        `session ${session.name} crashed ${recentCrashes} times in 5min, leaving as crashed`,
      );
    }
  }

  // ── State persistence ──────────────────────────────────────────────────

  private saveState(): void {
    const state: PersistedState = {
      sessions: Array.from(this.sessions.values()).map((s) => {
        const info = s.getInfo();
        return {
          id: info.id,
          name: info.name,
          status: info.status,
          keepWarm: info.keepWarm,
          config: info.config,
          restartCount: info.restartCount,
        };
      }),
      savedAt: Date.now(),
    };

    const path = resolve(this.config.stateFile);
    try {
      Bun.write(path, JSON.stringify(state, null, 2));
      this.log("debug", `state saved to ${path}`);
    } catch (err) {
      this.log("error", "failed to save state:", err);
    }
  }

  private loadState(): void {
    const path = resolve(this.config.stateFile);
    if (!existsSync(path)) {
      this.log("debug", "no state file found, starting fresh");
      return;
    }

    try {
      const raw = require("fs").readFileSync(path, "utf-8");
      const state = JSON.parse(raw) as PersistedState;

      for (const ps of state.sessions) {
        // Register all persisted sessions as stopped (available for resume)
        const session = new Session(ps.id, ps.name, ps.config, {
          keepWarm: ps.keepWarm,
          claudePath: this.config.claudePath,
          logLevel: this.config.logLevel,
        });

        this.sessions.set(ps.id, session);
        this.log("debug", `loaded persisted session: ${ps.name} (${ps.id})`);
      }

      this.log(
        "info",
        `loaded ${state.sessions.length} session(s) from state file`,
      );
    } catch (err) {
      this.log("error", "failed to load state file:", err);
    }
  }
}
