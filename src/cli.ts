#!/usr/bin/env bun
// cli.ts — claude-pool v2 entry point

import { existsSync } from "node:fs";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { startServer } from "./server";
import { startUsagePoller, type UsagePollerHandle } from "./usagePoller";
import { sdkWorker } from "./worker";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  const handle = startServer({
    db,
    port: config.port,
    logLevel: config.logLevel,
    worker: sdkWorker,
    workers: config.workers,
    permissionTimeoutSecs: config.permissionTimeoutSecs,
  });

  // Start the OAuth-backed usage poller so /api/oauth/usage data lands
  // in rate_limit_state + rate_limit_snapshots without depending on
  // the SDK's flaky rate_limit_event push. Skip silently if creds file
  // doesn't exist (dev box without claude CLI installed).
  let usagePoller: UsagePollerHandle | null = null;
  if (config.usagePoller.enabled && existsSync(config.usagePoller.credentialsPath)) {
    usagePoller = startUsagePoller({
      credentialsPath: config.usagePoller.credentialsPath,
      intervalMs: config.usagePoller.intervalMs,
      log: (level, ...args) => {
        // server's log routes by level; mirror it minimally here
        const fn =
          level === "error" ? console.error
          : level === "warn" ? console.warn
          : level === "debug" ? console.debug
          : console.log;
        fn(...args);
      },
      registry: handle.registry,
    });
  }

  console.log(
    `claude-pool v2 | port ${handle.port} | db ${config.dbPath}`
    + ` | workers ${config.workers}`
    + ` | log ${config.logLevel}`
    + ` | usage-poller ${usagePoller ? `every ${config.usagePoller.intervalMs}ms` : "off"}`,
  );

  const shutdown = async () => {
    console.log("shutting down…");
    if (usagePoller) usagePoller.stop();
    await handle.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
