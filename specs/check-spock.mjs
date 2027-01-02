// Spock checks expectations and emits one full verdict per model. This gate runs:
//   spock check  (all models and expected counterexamples)
//   spock prove  (unbounded proof models and every new safety model's inductive invariants)
//   spock test --mode dst   (deterministic simulation against real Axo code)
//   spock test --mode drive (model-driven closed-loop tests with ddmin shrinking)
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSpock } from "../tools/spock/ensure-spock.mjs";
import { checkReports } from "./check-spock-reports.mjs";

const specsDir = dirname(fileURLToPath(import.meta.url));
const binary = ensureSpock();
const cache = join(process.env.TEST_TMPDIR || tmpdir(), `axo-spock-cache-${process.getuid?.() ?? "user"}`);

const PROOF_MODEL_SPECS = [
  ["proof/tokens-proof.spock", "proof_tokens"],
  ["proof/auth-proof.spock", "proof_auth"],
  ["proof/storage-proof.spock", "proof_storage"],
  ["proof/mcpfs-proof.spock", "proof_mcpfs"],
];

const PROOF_SAFE_MODELS = [
  "cloud/model-tokens.spock",
  "cloud/model-gateway.spock",
  "cloud/provider-oauth.spock",
  "cloud/provider-accounts.spock",
  "cloud/cloud-agent.spock",
  "api/auth-sessions.spock",
  "api/http-routes.spock",
  "api/projects.spock",
  "api/key-rotation.spock",
  "api/push-registration.spock",
  "mcp/mcp-oauth.spock",
  "mcp/mcp-tools.spock",
  "mcp/mcpfs-connection.spock",
  "cli/commands.spock",
  "cli/cloud-setup.spock",
  "storage/session-store.spock",
  "storage/do-lifecycle.spock",
  "shares/share-media.spock",
  "agents/supervision.spock",
];

function spock(args, { cwd = specsDir } = {}) {
  try {
    return execFileSync(binary, args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw error;
  }
}

function parseJsonLines(output) {
  return output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(report => report.kind !== "note");
}

function proveSummary(output, label, expected = null) {
  const reports = parseJsonLines(output);
  if (reports.length === 0) throw new Error(`${label}: no proof models discovered`);
  if (expected) {
    for (const [specSuffix, model] of expected) {
      if (!reports.some(report => report.model === model && String(report.spec).replaceAll("\\", "/").endsWith(specSuffix))) {
        throw new Error(`${label}: missing proof report for ${specSuffix} (${model})`);
      }
    }
  }
  for (const report of reports) {
    const id = `${report.spec}: ${report.model}`;
    if (report.passed !== true || report.expectation_matched !== true) {
      throw new Error(`${id} did not prove (${report.outcome?.kind ?? "unknown"})`);
    }
    if (report.outcome?.kind !== "proved") throw new Error(`${id} outcome was ${report.outcome?.kind}`);
    if (report.failed !== 0 || report.unknown !== 0) throw new Error(`${id} had failed/unknown obligations`);
    if ((report.unchecked?.length ?? 0) !== 0) throw new Error(`${id} had unchecked obligations`);
    if (!(report.obligations > 0) || report.proved !== report.obligations) {
      throw new Error(`${id} did not prove every obligation`);
    }
  }
  return reports.length;
}

function testSummary(output, mode, expectedNames) {
  const results = JSON.parse(output);
  if (!Array.isArray(results) || results.length === 0) throw new Error(`no ${mode} tests discovered`);
  for (const name of expectedNames) {
    if (!results.some(result => result.name === name)) throw new Error(`${mode}: missing expected test ${name}`);
  }
  for (const result of results) {
    if (result.passed !== true) {
      throw new Error(`${result.spec}: ${result.name} (${mode}) failed: ${result.detail ?? result.actual}`);
    }
    if (!(result.seeds_run > 0)) throw new Error(`${result.name} ran no seeds`);
    if (result.actions_covered !== result.actions_total || (result.missing_actions?.length ?? 0) > 0) {
      throw new Error(`${result.name} missed actions: ${(result.missing_actions ?? []).join(", ")}`);
    }
    if (result.fields_covered !== result.fields_total || (result.missing_fields?.length ?? 0) > 0) {
      throw new Error(`${result.name} missed fields: ${(result.missing_fields ?? []).join(", ")}`);
    }
  }
  const seeds = results.reduce((sum, result) => sum + (result.seeds_run ?? 0), 0);
  const actions = results.reduce((sum, result) => sum + (result.actions_covered ?? 0), 0);
  const totalActions = results.reduce((sum, result) => sum + (result.actions_total ?? 0), 0);
  const fields = results.reduce((sum, result) => sum + (result.fields_covered ?? 0), 0);
  const totalFields = results.reduce((sum, result) => sum + (result.fields_total ?? 0), 0);
  return { tests: results.length, seeds, actions, totalActions, fields, totalFields };
}

const checkOutput = spock(["check", "--workers", "2", "--cache-dir", cache, "--json", "."]);
const { total, safe } = checkReports(checkOutput);
console.log(`${total} expectations matched: ${safe} safe models checked in full, ${total - safe} expected counterexamples.`);

const proofModels = proveSummary(
  spock(["prove", "--workers", "2", "--cache-dir", cache, "--json", "proof"]),
  "proof models",
  PROOF_MODEL_SPECS,
);
const inductiveModels = proveSummary(
  spock(["prove", "--workers", "2", "--cache-dir", cache, "--json", "--model", "safe", ...PROOF_SAFE_MODELS]),
  "inductive safe models",
  PROOF_SAFE_MODELS.map(file => [file, "safe"]),
);
const framingModels = proveSummary(
  spock(["prove", "--workers", "2", "--cache-dir", cache, "--json", "--model", "framing_safe", "mcp/mcpfs-framing.spock"]),
  "framing proof",
  [["mcp/mcpfs-framing.spock", "framing_safe"]],
);
console.log(`${proofModels + inductiveModels + framingModels} models proved by induction.`);

const dst = testSummary(
  spock(["test", "--local", "--mode", "dst", "--json", "."]),
  "dst",
  ["model_tokens_dst_run", "mcpfs_events_dst_run"],
);
const drive = testSummary(
  spock(["test", "--local", "--mode", "drive", "--json", "."]),
  "drive",
  ["projects_drive_run", "mcpfs_subscriptions_drive_run"],
);
console.log(`DST: ${dst.tests} tests, ${dst.seeds} seeds, ${dst.actions}/${dst.totalActions} actions, ${dst.fields}/${dst.totalFields} fields covered.`);
console.log(`DRIVE: ${drive.tests} tests, ${drive.seeds} seeds, ${drive.actions}/${drive.totalActions} actions, ${drive.fields}/${drive.totalFields} fields covered.`);
