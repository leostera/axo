// Spock 0.15 checks expectations and emits one full verdict per model.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { checkReports } from "./check-spock-reports.mjs";

const binary = resolve("bin/spock.exe");
const cache = join(process.env.TEST_TMPDIR, "spock");
const paths = process.argv.slice(2);
let output;
try {
  output = execFileSync(binary, [
    "check", "--workers", "2", "--cache-dir", cache, "--json",
    ...(paths.length ? paths : ["."]),
  ], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  throw error;
}

const { total, safe } = checkReports(output);
console.log(`${total} expectations matched: ${safe} safe models checked in full, ${total - safe} expected counterexamples.`);
