// session.ts — Session class wrapping a single Claude Code process

import type { Subprocess } from "bun";
import { existsSync } from "fs";
import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { LogLevel } from "./config";

// ── Types ──────────────────────────────────────────────────────────────────

export type SessionStatus =
  | "starting"
  | "running"
  | "idle"
  | "stopping"
  | "stopped"
  | "crashed";

export interface SessionSpawnConfig {
  channels: string[];
  developmentChannels: string[];
  pluginDirs: string[];
  workingDirectory: string;
  dangerouslySkipPermissions: boolean;
  permissionMode?: string;
  resumeSessionId?: string;
}

export interface SessionInfo {
  id: string;
  name: string;
  status: SessionStatus;
  pid?: number;
  claudeSessionId?: string;
  startedAt?: number;
  lastActivity: number;
  restartCount: number;
  keepWarm: boolean;
  config: SessionSpawnConfig;
}

export interface SessionOptions {
  keepWarm?: boolean;
  claudePath?: string;
  logLevel?: LogLevel;
}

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
  prefix: string,
  ...args: unknown[]
): void {
  if (LOG_PRIORITY[level] >= LOG_PRIORITY[minLevel]) {
    const tag = `[${level.toUpperCase()}] [${prefix}]`;
    if (level === "error") {
      console.error(tag, ...args);
    } else if (level === "warn") {
      console.warn(tag, ...args);
    } else {
      console.log(tag, ...args);
    }
  }
}

// ── Session ────────────────────────────────────────────────────────────────

export class Session {
  readonly id: string;
  readonly name: string;
  readonly config: SessionSpawnConfig;
  readonly keepWarm: boolean;

  private _status: SessionStatus = "stopped";
  private _pid: number | undefined;
  private _startedAt: number | undefined;
  private _lastActivity: number = Date.now();
  private _restartCount: number = 0;
  private _restartTimestamps: number[] = [];
  private _proc: Subprocess | null = null;
  private _claudeSessionId: string | undefined;
  private _claudePath: string;
  private _logLevel: LogLevel;

  // Callbacks
  onStatusChange?: (session: Session, status: SessionStatus) => void;
  onOutput?: (session: Session, data: string, stream: "stdout" | "stderr") => void;
  onExit?: (session: Session, code: number | null) => void;

  constructor(
    id: string,
    name: string,
    config: SessionSpawnConfig,
    options: SessionOptions = {},
  ) {
    this.id = id;
    this.name = name;
    this.config = config;
    this.keepWarm = options.keepWarm ?? false;
    this._claudePath = options.claudePath ?? "claude";
    this._logLevel = options.logLevel ?? "info";
  }

  get status(): SessionStatus {
    return this._status;
  }

  private setStatus(status: SessionStatus): void {
    this._status = status;
    this.log("debug", `status → ${status}`);
    this.onStatusChange?.(this, status);
  }

  private log(level: LogLevel, ...args: unknown[]): void {
    log(level, this._logLevel, `session:${this.name}`, ...args);
  }

  // ── Spawn ──────────────────────────────────────────────────────────────

  async spawn(): Promise<void> {
    if (this._status === "running" || this._status === "starting") {
      this.log("warn", "already running, ignoring spawn()");
      return;
    }

    this.setStatus("starting");

    const args = this.buildArgs();
    const claudeCmd = `${this._claudePath} ${args.join(" ")}`;
    this.log("info", `spawning: ${claudeCmd}`);

    // Wrap in `script` to provide a pseudo-TTY — claude requires a TTY
    // for interactive/continuous mode (otherwise it falls into print mode)
    // Fall back to /tmp if the configured working directory doesn't exist (e.g. in Docker)
    const cwd = existsSync(this.config.workingDirectory) ? this.config.workingDirectory : process.cwd();
    const proc = Bun.spawn(["script", "-qc", claudeCmd, "/dev/null"], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    this._proc = proc;
    this._pid = proc.pid;
    this._startedAt = Date.now();
    this._lastActivity = Date.now();
    this.setStatus("running");

    // Try to read claude's session ID from its lockfile (may take a moment to appear)
    this.detectClaudeSessionId(proc.pid);

    // Read stdout
    this.pipeStream(proc.stdout, "stdout");
    // Read stderr
    this.pipeStream(proc.stderr, "stderr");

    // Wait for exit
    proc.exited
      .then((code) => {
        this._proc = null;
        if (this._status === "stopping") {
          this.setStatus("stopped");
        } else if (code === 0) {
          this.setStatus("stopped");
        } else {
          this.log("warn", `exited with code ${code}`);
          this.setStatus("crashed");
        }
        this.onExit?.(this, code);
      })
      .catch((err) => {
        this.log("error", "process error:", err);
        this._proc = null;
        this.setStatus("crashed");
        this.onExit?.(this, null);
      });
  }

  private async pipeStream(
    stream: ReadableStream<Uint8Array> | null,
    name: "stdout" | "stderr",
  ): Promise<void> {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this._lastActivity = Date.now();
        const text = decoder.decode(value, { stream: true });
        if (name === "stderr" && text.trim()) {
          this.log("debug", `[${name}] ${text.trim()}`);
        }
        this.onOutput?.(this, text, name);
      }
    } catch {
      // Stream closed — expected on kill
    }
  }

  private buildArgs(): string[] {
    const args: string[] = [];

    if (this.config.resumeSessionId) {
      // Resume an existing claude session
      args.push("--resume", this.config.resumeSessionId);
    }
    // For new sessions, just start fresh — no -c, no --session-id

    args.push("--name", this.name);

    // Channels
    for (const ch of this.config.channels) {
      args.push("--channels", ch);
    }

    // Development channels
    for (const ch of this.config.developmentChannels) {
      args.push("--dangerously-load-development-channels", ch);
    }

    // Plugin dirs
    for (const dir of this.config.pluginDirs) {
      args.push("--plugin-dir", dir);
    }

    // Permissions
    if (this.config.dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }

    if (this.config.permissionMode) {
      args.push("--permission-mode", this.config.permissionMode);
    }

    return args;
  }

  // ── Claude session ID detection ────────────────────────────────────────

  private detectClaudeSessionId(pid: number): void {
    const lockFile = join(homedir(), ".claude", "sessions", `${pid}.json`);

    // Poll for the lockfile (claude writes it shortly after startup)
    let attempts = 0;
    const check = () => {
      attempts++;
      if (existsSync(lockFile)) {
        try {
          const data = JSON.parse(readFileSync(lockFile, "utf-8"));
          this._claudeSessionId = data.sessionId;
          this.log("info", `claude session ID: ${this._claudeSessionId}`);
        } catch {
          this.log("warn", "failed to read claude session lockfile");
        }
      } else if (attempts < 10 && this._status === "running") {
        setTimeout(check, 500);
      }
    };
    setTimeout(check, 500);
  }

  // ── Kill ───────────────────────────────────────────────────────────────

  async kill(): Promise<void> {
    if (!this._proc) {
      this.setStatus("stopped");
      return;
    }

    this.setStatus("stopping");
    this.log("info", "sending SIGTERM");
    this._proc.kill("SIGTERM");

    const proc = this._proc;
    const timeout = setTimeout(() => {
      if (this._proc === proc) {
        this.log("warn", "SIGTERM timeout, sending SIGKILL");
        try {
          proc.kill("SIGKILL");
        } catch {
          // Already dead
        }
      }
    }, 5000);

    await proc.exited;
    clearTimeout(timeout);
  }

  // ── Info ───────────────────────────────────────────────────────────────

  getInfo(): SessionInfo {
    return {
      id: this.id,
      name: this.name,
      status: this._status,
      pid: this._pid,
      claudeSessionId: this._claudeSessionId,
      startedAt: this._startedAt,
      lastActivity: this._lastActivity,
      restartCount: this._restartCount,
      keepWarm: this.keepWarm,
      config: { ...this.config },
    };
  }

  isIdle(timeoutMs: number): boolean {
    return (
      this._status === "running" &&
      Date.now() - this._lastActivity > timeoutMs
    );
  }

  timeSinceLastActivity(): number {
    return Date.now() - this._lastActivity;
  }

  // ── Restart tracking ──────────────────────────────────────────────────

  recordRestart(): void {
    this._restartCount++;
    this._restartTimestamps.push(Date.now());
    // Prune timestamps older than 5 minutes
    const fiveMinAgo = Date.now() - 5 * 60 * 1000;
    this._restartTimestamps = this._restartTimestamps.filter(
      (t) => t > fiveMinAgo,
    );
  }

  recentRestartCount(): number {
    const fiveMinAgo = Date.now() - 5 * 60 * 1000;
    return this._restartTimestamps.filter((t) => t > fiveMinAgo).length;
  }
}
