#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Logger, LogFields } from "./core/log.js";
import { createServer } from "./core/server.js";
import { localProvider } from "./providers/local.js";

/** JSON lines on stderr; stdout belongs to the MCP transport. Metadata only. */
const logger: Logger = {
  info: (event, fields) => write("info", event, fields),
  error: (event, fields) => write("error", event, fields),
};
function write(level: string, event: string, fields?: LogFields) {
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }) + "\n");
}

const provider = localProvider(process.env);
const server = createServer({ provider, logger });

const shutdown = async () => {
  provider.dispose?.();
  await server.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);

await server.connect(new StdioServerTransport());
logger.info("server.start", { transport: "stdio", provider: process.env.GPT_PROVIDER || "codex", model: provider.modelLabel });
