#!/usr/bin/env -S node --import tsx
/**
 * CLI runner for the `dev.leostera.mcp/managed-agents` conformance suite.
 *
 * Usage:
 *   node --import tsx conformance/cli.ts --stdio "node --import tsx conformance/fake-server.ts"
 *   node --import tsx conformance/cli.ts --http http://127.0.0.1:8787/mcp
 */
import { HttpTransport, McpClient, StdioTransport } from "./client.ts";
import { runConformance } from "./suite.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const stdioIdx = args.indexOf("--stdio");
  const httpIdx = args.indexOf("--http");

  if (stdioIdx < 0 && httpIdx < 0) {
    console.error("Usage: cli.ts (--stdio <command> | --http <url>)");
    process.exit(2);
  }

  const transport =
    stdioIdx >= 0
      ? (() => {
          const parts = (args[stdioIdx + 1] ?? "").split(/\s+/).filter(Boolean);
          if (parts.length === 0) throw new Error("--stdio requires a command");
          return new StdioTransport(parts[0]!, parts.slice(1));
        })()
      : new HttpTransport(args[httpIdx + 1] ?? "");

  const client = new McpClient(transport);
  try {
    const result = await runConformance(client);
    for (const r of result.results) {
      const tag = r.status === "passed" ? "PASS" : r.status === "skipped" ? "SKIP" : "FAIL";
      const detail = r.reason ? ` (${r.reason})` : "";
      console.log(`[${tag}] ${r.name} (${r.durationMs}ms)${detail}`);
    }
    console.log(
      `\nSummary: ${result.passed} passed, ${result.failed} failed, ${result.skipped} skipped`,
    );
    process.exit(result.failed > 0 ? 1 : 0);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
