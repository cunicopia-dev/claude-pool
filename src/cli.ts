#!/usr/bin/env bun
// cli.ts — claude-pool v2 entry point

import { loadConfig } from "./config";

async function main(): Promise<void> {
  const config = loadConfig();
  // Server wiring lands in a later commit; this stub keeps `bun run start`
  // bootable while v1 is gutted and v2 is being built up.
  console.log(
    `claude-pool v2 (skeleton) | port ${config.port} | db ${config.dbPath} | log ${config.logLevel}`,
  );
  console.log(
    "server not wired yet — see README; will boot websocket + rest in next commit",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
