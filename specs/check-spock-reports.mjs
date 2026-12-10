import { strict as assert } from "node:assert";

export function checkReports(output) {
  const reports = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.ok(reports.length > 0, "no Spock models discovered");
  let safe = 0;
  for (const report of reports) {
    const label = `${report.spec}: ${report.model}`;
    assert.equal(report.passed, true, `${label} did not match ${report.expected}`);
    assert.equal(report.expectation_matched, true, `${label} expectation was not checked`);
    if (report.expected !== "ok") continue;
    assert.equal(report.outcome.kind, "ok");
    assert.deepEqual(report.unchecked, [], `${label} has unchecked obligations`);
    assert.ok(report.distinct > 0, `${label} explored no states`);
    safe++;
  }
  assert.ok(safe > 0, "suite contains no safe models");
  return { total: reports.length, safe };
}
