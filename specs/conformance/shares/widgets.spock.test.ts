import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const spec = "specs/shares/widgets.spock";
const options = { model: "publication" };

// Protocol witnesses, not a substitute for the Worker and client integration tests.
test("lost publication receipts reconcile without another publication", async () => {
  const trace = createTrace({ publications: 0 }).step("approve").step("copy_chart").step("copy_image").step("copy_video")
    .step("commit", { publications: 1, uncertain: true }).step("lose_reply")
    .step("retry_same_id", { publications: 1, shown: true }).step("lose_reply")
    .step("lookup", { publications: 1, shown: true, uncertain: false });
  await expect(trace).toConformTo(spec, options);
});

test("snapshot visibility requires consent and all widget, image and video copies", async () => {
  const premature = createTrace({ publications: 0 }).step("approve").step("commit");
  expect((await checkTrace(premature, spec, options)).outcome.kind).toBe("diverges");
  const noImage = createTrace({ publications: 0 }).step("approve").step("copy_chart").step("copy_video").step("commit");
  expect((await checkTrace(noImage, spec, options)).outcome.kind).toBe("diverges");
  const noWidget = createTrace({ publications: 0 }).step("approve").step("copy_image").step("copy_video").step("commit");
  expect((await checkTrace(noWidget, spec, options)).outcome.kind).toBe("diverges");
  const noVideo = createTrace({ publications: 0 }).step("approve").step("copy_chart").step("copy_image").step("commit");
  expect((await checkTrace(noVideo, spec, options)).outcome.kind).toBe("diverges");
  const noConsent = createTrace({ publications: 0 }).step("commit");
  expect((await checkTrace(noConsent, spec, options)).outcome.kind).toBe("diverges");
});

test("revocation hides share-owned media even if copied bytes remain", async () => {
  const trace = createTrace({ publications: 0 }).step("approve").step("copy_chart").step("copy_image").step("copy_video").step("commit")
    .step("fetch_foreign_video_range", { leaked_video_range: false })
    .step("revoke").step("fetch_revoked", { leaked_after_delete: false })
    .step("fetch_revoked_video_range", { leaked_video_range: false });
  await expect(trace).toConformTo(spec, options);
});
