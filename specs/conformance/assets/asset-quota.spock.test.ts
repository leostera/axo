import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

test("three uploads contend before any commits; two are stored and one refused", async () => {
  const trace = createTrace({});
  const requests = ["first", "second", "third"];
  requests.forEach((request, i) => trace.step("upload", [request, `h${i + 1}`]));
  for (const request of requests) trace.step("receive_put", [request]).step("reserve", [request]);
  for (const request of ["first", "second"]) trace.step("store", [request]).step("commit", [request]);
  for (const request of requests) trace.step("answer", [request]);
  trace.step("release", {
    assets: [["h1", "Ready"], ["h2", "Ready"], ["h3", "Absent"]],
    uploads: requests.map((request, i) => [request, { hash: { Some: `h${i + 1}` }, stage: { Answered: i < 2 } }]),
  });
  await expect(trace).toConformTo("specs/assets/asset-quota.spock", { model: "quota" });
});
