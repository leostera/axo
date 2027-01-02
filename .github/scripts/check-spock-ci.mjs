#!/usr/bin/env node
// CI-only wrapper around specs/check-spock.mjs with one Spock worker so the
// larger Spock 0.22 models fit hosted runner memory. Still checks every spec
// and validates the same report contract.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSpock } from "../../tools/spock/ensure-spock.mjs";
import { checkReports } from "../../specs/check-spock-reports.mjs";

const binary = ensureSpock();
const cache = join(process.env.TEST_TMPDIR || tmpdir(), "axo-spock-cache");
const output = execFileSync(binary, [
  "check", "--workers", "1", "--cache-dir", cache, "--json", ".",
], { cwd: "specs", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const { total, safe } = checkReports(output);
console.log(`${total} expectations matched: ${safe} safe models checked in full, ${total - safe} expected counterexamples.`);
