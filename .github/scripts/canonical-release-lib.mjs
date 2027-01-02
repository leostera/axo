// Testable pieces of the canonical-release promotion flow. The CLI in
// canonical-release.mjs does the CDN/GitHub I/O; everything that parses
// signatures lives here so it can be exercised on Linux CI with fixtures.
import { spawnSync } from "node:child_process";
import { requireThat } from "./release/model.mjs";

/**
 * Parses `codesign -dv --verbose=4` output. On macOS codesign writes this
 * identity block to stderr, so callers pass stderr (never just stdout).
 * Ad-hoc signatures report `TeamIdentifier=not set`, which is not a team.
 */
export function parseCodesignDetails(text) {
  const lines = String(text ?? "").split("\n");
  const teamLine = lines.find((line) => line.startsWith("TeamIdentifier="));
  const rawTeam = teamLine === undefined ? undefined : teamLine.slice("TeamIdentifier=".length).trim();
  return {
    team: rawTeam === "not set" ? undefined : rawTeam,
    developerIdApplication: /Authority=Developer ID Application: /.test(String(text ?? "")),
  };
}

/** config.json apple.team must be present; never let an undefined team fail open. */
export function requireAppleTeam(team) {
  requireThat(typeof team === "string" && team.length > 0, "config.json apple.team is missing");
  return team;
}

/**
 * Reads signing identity with one `codesign -dv --verbose=4` call and fails
 * closed unless the app carries the expected team and a Developer ID
 * Application authority.
 */
export function verifyCodesignIdentity(app, team, run = spawnSync) {
  requireAppleTeam(team);
  const result = run("/usr/bin/codesign", ["-dv", "--verbose=4", app], { encoding: "utf8" });
  requireThat(!result.error, `codesign details failed: ${result.error?.message ?? "unknown error"}`);
  requireThat(result.status === 0,
    `codesign details failed: ${(result.stderr || result.stdout || "").trim() || `exit ${result.status}`}`);
  const details = parseCodesignDetails(result.stderr);
  requireThat(typeof details.team === "string" && details.team.length > 0,
    "canonical app has no signing team");
  requireThat(details.team === team, `canonical app team differs: ${details.team}`);
  requireThat(details.developerIdApplication,
    "canonical app lacks Developer ID Application signature");
  return details;
}
