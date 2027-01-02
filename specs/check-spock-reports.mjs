import { strict as assert } from "node:assert";

function checkExpected(expect, outcome, label) {
  assert.ok(outcome && typeof outcome.kind === "string", `${label} has no outcome kind`);
  if (expect === "ok") {
    if (outcome.kind === "proved") return "proved";
    assert.equal(outcome.kind, "ok", `${label} expected ok but got ${outcome.kind}`);
    return "ok";
  }
  const match = /^([a-z_]+)(?:\((.+)\))?$/.exec(expect);
  assert.ok(match, `${label} has unsupported expectation ${expect}`);
  const [, kind, name] = match;
  assert.equal(outcome.kind, kind, `${label} expected ${expect} but got ${outcome.kind}`);
  if (name !== undefined) assert.equal(outcome.name, name, `${label} violated ${outcome.name}, expected ${name}`);
  return "counterexample";
}

export function checkReports(output) {
  const reports = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(report => report.kind !== "note");
  assert.ok(reports.length > 0, "no Spock models discovered");
  let safe = 0;
  for (const report of reports) {
    const label = `${report.spec}: ${report.model}`;
    assert.equal(report.passed, true, `${label} did not match ${report.expected}`);
    assert.equal(report.expectation_matched, true, `${label} expectation was not checked`);
    assert.ok(Array.isArray(report.unchecked), `${label} is missing unchecked list`);
    assert.deepEqual(report.unchecked, [], `${label} has unchecked obligations`);
    const kind = checkExpected(report.expected, report.outcome, label);
    if (kind === "ok") {
      assert.ok(report.distinct > 0, `${label} explored no states`);
    } else if (kind === "proved") {
      assert.ok(report.obligations > 0, `${label} proved no obligations`);
      assert.equal(report.proved, report.obligations, `${label} did not prove every obligation`);
      assert.equal(report.failed, 0, `${label} has failed proof obligations`);
      assert.equal(report.unknown, 0, `${label} has unknown proof obligations`);
    }
    if (report.expected === "ok") safe++;
  }
  assert.ok(safe > 0, "suite contains no safe models");
  return { total: reports.length, safe };
}
