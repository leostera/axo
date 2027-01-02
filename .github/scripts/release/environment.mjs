import { REPO, object, parseSha, parseTag, requireThat } from "./model.mjs";
import { jsonRemote } from "./io.mjs";

export function assertReleaseEnvironment(raw, rawPolicies) {
  const env = object(raw, "release environment");
  requireThat(env.name === "release" && Array.isArray(env.protection_rules), "release environment is missing");
  // No reviewer: a pushed v* tag publishes. The tag-only policy is what gates publication.
  const policy = object(env.deployment_branch_policy, "deployment branch policy");
  requireThat(policy.protected_branches === false && policy.custom_branch_policies === true,
    "custom deployment policies are required");
  const data = object(rawPolicies, "deployment policies");
  requireThat(data.total_count === 1 && Array.isArray(data.branch_policies) && data.branch_policies.length === 1,
    "release environment must allow only one tag policy");
  const only = object(data.branch_policies[0], "tag policy");
  requireThat(only.type === "tag" && only.name === "v*", "release environment must allow only tags v*");
}

export function assertSourceCi(raw, source) {
  parseSha(source);
  const data = object(raw, "CI workflow runs");
  requireThat(Array.isArray(data.workflow_runs) && data.workflow_runs.length > 0, "required CI run is missing");
  const run = object(data.workflow_runs[0], "latest source CI");
  requireThat(run.head_sha === source && run.head_branch === "main" && run.event === "push" &&
    run.path === ".github/workflows/ci.yml" && run.status === "completed" && run.conclusion === "success",
    "latest required source CI is not completed/successful");
  requireThat(object(run.repository, "CI repository").full_name === REPO &&
    object(run.head_repository, "CI head repository").full_name === REPO, "CI source repository differs");
}

export async function checkSourceCi(source) {
  parseSha(source);
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${source}&branch=main&event=push&per_page=100`;
  assertSourceCi(await jsonRemote(url), source);
}

export async function checkReleaseEnvironment(tag) {
  parseTag(tag);
  const api = `https://api.github.com/repos/${REPO}/environments/release`;
  const env = await jsonRemote(api);
  const policies = await jsonRemote(`${api}/deployment-branch-policies?per_page=100`);
  assertReleaseEnvironment(env, policies);
}
