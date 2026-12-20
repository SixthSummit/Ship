#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createShipMcpServer, parseCliConfig } from "./server.js";

function readPackageVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { readonly version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

try {
  const config = parseCliConfig(process.argv.slice(2), process.env);
  const version = readPackageVersion();
  serveStdio(() => createShipMcpServer({ ...config, version }), {
    onerror: (error) => {
      process.stderr.write(`ship-mcp-server: ${error.message}\n`);
    },
  });
} catch (error) {
  process.stderr.write(
    `ship-mcp-server: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 2;
}
