// usagePoller.ts — pulls the live rate-limit picture from Anthropic.
//
// Why this exists: the SDK's `rate_limit_event` is a partial, transition-
// triggered notification — it often arrives without `utilization` and
// only covers buckets the backend decides to push at that moment. To
// drive a /usage dashboard that matches what claude.ai shows, we hit
// the same OAuth endpoint the official UI hits.
//
//   GET https://api.anthropic.com/api/oauth/usage
//   Authorization: Bearer <oauth.accessToken>
//   anthropic-beta: oauth-2025-04-20
//
// Response shape (verified against live):
//   {
//     "five_hour":             {"utilization": 71.0, "resets_at": "ISO8601"},
//     "seven_day":             {"utilization": 48.0, "resets_at": "ISO8601"},
//     "seven_day_sonnet":      {"utilization":  0.0, "resets_at": null},
//     "seven_day_opus":        null | {...},
//     "seven_day_oauth_apps":  null | {...},
//     "seven_day_cowork":      null | {...},
//     "seven_day_omelette":    null | {...},
//     "tangelo":               null | {...},
//     "iguana_necktie":        null | {...},
//     "omelette_promotional":  null | {...},
//     "extra_usage":           {"is_enabled": bool, "monthly_limit": ?,
//                               "used_credits": ?, "utilization": ?,
//                               "currency": ?}
//   }
//
// Each non-null bucket → `registry.upsertRateLimit`, which already
// dual-writes the current state and an append-only snapshot row when
// utilization changes. So the dashboard's sparklines and derived caps
// fill in automatically as the poller runs.
//
// Auth: we re-read the credentials file on every poll so token
// refreshes performed by the claude CLI in the background pick up
// transparently. We don't refresh tokens ourselves — that's the CLI's
// job. If the token has expired and the CLI hasn't refreshed yet, we
// log the 401 and back off; the next poll will retry with whatever's
// on disk.

import type { LogLevel } from "./config";
import type { Registry } from "./registry";
import { readFileSync } from "node:fs";

interface BucketPayload {
  utilization?: number | null;
  resets_at?: string | null;
}

interface ExtraUsagePayload {
  is_enabled?: boolean;
  monthly_limit?: number | null;
  used_credits?: number | null;
  utilization?: number | null;
  currency?: string | null;
}

interface UsageResponse {
  // standard rate-limit buckets
  five_hour?: BucketPayload | null;
  seven_day?: BucketPayload | null;
  seven_day_sonnet?: BucketPayload | null;
  seven_day_opus?: BucketPayload | null;
  // tier/program-specific buckets that may or may not exist on a given account
  seven_day_oauth_apps?: BucketPayload | null;
  seven_day_cowork?: BucketPayload | null;
  seven_day_omelette?: BucketPayload | null;
  tangelo?: BucketPayload | null;
  iguana_necktie?: BucketPayload | null;
  omelette_promotional?: BucketPayload | null;
  // overage/credit pool — different shape, handled separately
  extra_usage?: ExtraUsagePayload | null;
  [k: string]: BucketPayload | ExtraUsagePayload | null | undefined;
}

export interface UsagePollerOptions {
  /** Path to ~/.claude/.credentials.json (or wherever the OAuth token
   * lives). Re-read on each poll for transparent CLI-driven refresh. */
  credentialsPath: string;
  /** Poll interval in ms. Default 60s. */
  intervalMs?: number;
  /** Back-off interval after a 401 / network error. Default 5min. */
  backoffMs?: number;
  /** Override the API base URL (test injection). */
  apiBase?: string;
  log: (level: LogLevel, ...args: unknown[]) => void;
  registry: Registry;
}

export interface UsagePollerHandle {
  /** Stop the poll loop. Idempotent. */
  stop(): void;
  /** Force one poll attempt now (returns when it finishes). Useful for
   * tests and for an "on boot, do one immediately" pattern. */
  pollOnce(): Promise<{ ok: boolean; status?: number }>;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BACKOFF_MS = 5 * 60_000;
const DEFAULT_API_BASE = "https://api.anthropic.com";

const NON_BUCKET_KEYS = new Set(["extra_usage"]);

/** Start a long-running poll loop. Returns a handle for stop+manual poll. */
export function startUsagePoller(opts: UsagePollerOptions): UsagePollerHandle {
  const interval = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const apiBase = opts.apiBase ?? DEFAULT_API_BASE;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function readToken(): string | null {
    try {
      const raw = readFileSync(opts.credentialsPath, "utf-8");
      const parsed = JSON.parse(raw) as {
        claudeAiOauth?: { accessToken?: string };
      };
      const token = parsed.claudeAiOauth?.accessToken;
      return typeof token === "string" && token.length > 0 ? token : null;
    } catch (e) {
      opts.log(
        "warn",
        "[usagePoller] failed to read credentials:",
        e instanceof Error ? e.message : String(e),
      );
      return null;
    }
  }

  async function pollOnce(): Promise<{ ok: boolean; status?: number }> {
    const token = readToken();
    if (!token) {
      opts.log("warn", "[usagePoller] no OAuth token; skipping poll");
      return { ok: false };
    }

    let res: Response;
    try {
      res = await fetch(`${apiBase}/api/oauth/usage`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
        // 10s timeout via AbortSignal.timeout (Bun + Node 20+)
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      opts.log(
        "warn",
        "[usagePoller] fetch failed:",
        e instanceof Error ? e.message : String(e),
      );
      return { ok: false };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      opts.log(
        "warn",
        `[usagePoller] HTTP ${res.status}: ${body.slice(0, 200)}`,
      );
      return { ok: false, status: res.status };
    }

    let payload: UsageResponse;
    try {
      payload = (await res.json()) as UsageResponse;
    } catch (e) {
      opts.log(
        "warn",
        "[usagePoller] response parse failed:",
        e instanceof Error ? e.message : String(e),
      );
      return { ok: false, status: res.status };
    }

    let recorded = 0;
    for (const [key, value] of Object.entries(payload)) {
      if (value == null) continue;
      if (NON_BUCKET_KEYS.has(key)) continue;
      // structural narrow: only buckets with a numeric utilization
      const bucket = value as BucketPayload;
      if (typeof bucket.utilization !== "number") continue;

      const resetsAtMs = parseIsoToEpochMs(bucket.resets_at ?? null);
      try {
        opts.registry.upsertRateLimit({
          rate_limit_type: key,
          // The OAuth endpoint doesn't include a `status` field per
          // bucket — we synthesize one from utilization to keep the
          // schema's NOT NULL constraint happy and let the dashboard
          // colour-code without special-casing.
          status: statusFromUtilization(bucket.utilization),
          // schema stores 0..1 fraction (matches SDK rate_limit_event)
          utilization: bucket.utilization / 100,
          resets_at: resetsAtMs,
          is_using_overage: false,
          surpassed_threshold: null,
          raw: { source: "oauth_usage_endpoint", ...bucket },
        });
        recorded++;
      } catch (e) {
        opts.log(
          "warn",
          `[usagePoller] upsert ${key} failed:`,
          e instanceof Error ? e.message : String(e),
        );
      }
    }

    // Handle extra_usage / overage as its own pseudo-bucket so the
    // dashboard can show "extra spend enabled" status alongside the
    // others. Skipped when not enabled (utilization is null).
    const extra = payload.extra_usage as ExtraUsagePayload | undefined;
    if (extra && typeof extra.utilization === "number") {
      try {
        opts.registry.upsertRateLimit({
          rate_limit_type: "extra_usage",
          status: statusFromUtilization(extra.utilization),
          utilization: extra.utilization / 100,
          resets_at: null,
          is_using_overage: !!extra.is_enabled,
          surpassed_threshold: null,
          raw: { source: "oauth_usage_endpoint", ...extra },
        });
        recorded++;
      } catch {
        /* ignore — best-effort */
      }
    }

    opts.log(
      "debug",
      `[usagePoller] recorded ${recorded} buckets`,
    );
    return { ok: true, status: res.status };
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    const result = await pollOnce();
    if (stopped) return;
    // Authentication failures get a longer backoff so we don't hammer
    // the endpoint while waiting for the CLI to refresh tokens.
    const next =
      result.ok || (result.status !== 401 && result.status !== 403)
        ? interval
        : backoff;
    timer = setTimeout(tick, next);
  }

  // Kick off the first poll on next-tick so callers don't block on it.
  timer = setTimeout(tick, 0);

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    pollOnce,
  };
}

function parseIsoToEpochMs(iso: string | null): number | null {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
}

/**
 * Map a raw utilization percent (0..100) to a rough status label that
 * matches the SDK's enum (`allowed` / `allowed_warning` / `rejected`).
 * 80% has been the long-standing soft warning threshold on claude.ai;
 * 100% means the bucket is full and traffic should be rejected.
 */
function statusFromUtilization(pct: number): string {
  if (pct >= 100) return "rejected";
  if (pct >= 80) return "allowed_warning";
  return "allowed";
}
