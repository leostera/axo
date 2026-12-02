// Spock 0.7's batch verdict checks expected counterexamples, but its JSON
// omits "unchecked". Inspect each successful model's cached full verdict too.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { strict as assert } from "node:assert";

const binary = resolve("bin/spock.exe");
const cache = join(process.env.TEST_TMPDIR, "spock");
const options = ["--workers", "2", "--cache-dir", cache, "--json"];
function run(args) {
  try {
    return JSON.parse(execFileSync(binary, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    throw error;
  }
}

const paths = process.argv.slice(2);
const suite = run(["test", ...options, ...(paths.length ? paths : ["."])]);
assert.ok(suite.results.length > 0, "no Spock models discovered");
assert.equal(suite.passed, suite.results.length);
assert.equal(suite.failed, 0);
let safe = 0;
for (const result of suite.results) {
  assert.equal(result.passed, true, `${result.spec}: ${result.model} did not match ${result.expected}`);
  if (result.expected !== "ok") continue;
  const report = run(["check", result.spec, "--model", result.model, ...options]);
  assert.equal(report.outcome.kind, "ok");
  assert.deepEqual(report.unchecked, [], `${result.spec}: ${result.model} has unchecked obligations`);
  assert.ok(report.distinct > 0, `${result.spec}: ${result.model} explored no states`);
  safe++;
}
assert.ok(safe > 0, "suite contains no safe models");
console.log(`${suite.passed} expectations matched: ${safe} safe models checked in full, ${suite.passed - safe} expected counterexamples.`);
