#!/usr/bin/env bun
// cli.ts — claude-pool v2 entry point

import { loadConfig } from "./config";
import { openDb } from "./db";
import { startServer } from "./server";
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

  console.log(
    `claude-pool v2 | port ${handle.port} | db ${config.dbPath}`
    + ` | workers ${config.workers}`
    + ` | log ${config.logLevel}`,
  );

  const shutdown = async () => {
    console.log("shutting down…");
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
