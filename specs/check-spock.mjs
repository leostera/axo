// Spock checks expectations and emits one full verdict per model.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSpock } from "../tools/spock/ensure-spock.mjs";
import { checkReports } from "./check-spock-reports.mjs";

const specsDir = dirname(fileURLToPath(import.meta.url));
const binary = ensureSpock();
const cache = join(process.env.TEST_TMPDIR || tmpdir(), "axo-spock-cache");
const paths = process.argv.slice(2);
let output;
try {
  output = execFileSync(binary, [
    "check", "--workers", "2", "--cache-dir", cache, "--json",
    ...(paths.length ? paths : ["."]),
  ], { cwd: specsDir, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  throw error;
}

const { total, safe } = checkReports(output);
console.log(`${total} expectations matched: ${safe} safe models checked in full, ${total - safe} expected counterexamples.`);
