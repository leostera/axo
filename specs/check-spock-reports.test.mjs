import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkReports } from "./check-spock-reports.mjs";

const safe = {
  spec: "fixture.spock", model: "safe", expected: "ok",
  outcome: { kind: "ok" }, distinct: 1, unchecked: [],
  passed: true, expectation_matched: true,
};
const lines = (...reports) => reports.map(report => JSON.stringify(report)).join("\n") + "\n";

test("grades every JSON-lines verdict, including expected counterexamples", () => {
  const broken = { ...safe, model: "broken", expected: "invariant(State::guard)",
    outcome: { kind: "invariant", name: "State::guard" } };
  assert.deepEqual(checkReports(lines(safe, broken)), { total: 2, safe: 1 });
});

test("rejects empty, unexpected, unchecked and unexplored results", () => {
  assert.throws(() => checkReports(""));
  for (const patch of [
    { passed: false }, { expectation_matched: false },
    { unchecked: ["progress"] }, { distinct: 0 }, { outcome: { kind: "bound" } },
  ]) assert.throws(() => checkReports(lines({ ...safe, ...patch })));
  assert.throws(() => checkReports(lines(safe, { ...safe, passed: false })));
  assert.throws(() => checkReports(lines({ ...safe, expected: "invariant(State::guard)" })));
});
