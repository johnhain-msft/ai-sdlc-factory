// AC25, AC31 and AC34: contract C5 request, pull request creation (gated by OQ36), blocked pull request creation, and the draft and reviewer
// policy. Once every gate has passed, the pull request is created or updated only through safe-outputs.create-pull-request on branch
// sdlc/<workflowKey>-YYYY-MM-DD with preserve-branch-name: true, recreate-ref: false, close-older-pull-requests: false (an earlier pull request
// stays open: its items are in the next run's baseline) with a distinct close-older-key per drift workflow, which marks its pull requests and auto-merge: false; when the target refuses the push
// (a ruleset, a branch that a run of the same day already pushed), fallback-as-issue: false fails the run, which escalates and is no baseline, and max stays 1. This test asserts the rendered flags only: what a remote-branch collision does is OQ36 and nothing here assumes it.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DRIFT_KEYS, driftPreset, driftWorkflow, driftWorkflowText, abs, implementWorkflow, presetManifest, WORKFLOWS } from "./helpers/fixtures.mjs";

const handler = (key) => driftWorkflow(key).frontmatter["safe-outputs"]["create-pull-request"];
const BRANCH = /^sdlc\/.+-[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

for (const key of DRIFT_KEYS) {
  test(`AC25: drift-${key} creates its pull request only through safe-outputs.create-pull-request, with the branch and close-older policy`, () => {
    const outputs = driftWorkflow(key).frontmatter["safe-outputs"];
    assert.deepEqual(
      Object.keys(outputs).filter((name) => !["github-app", "report-failure-as-issue", "steps", "threat-detection"].includes(name)),
      ["create-pull-request", "create-issue"],
      "the only write handlers: the pull request, and the drift report issue, which creates no pull request (AC44)",
    );
    const flags = handler(key);
    assert.equal(flags["branch-prefix"], "sdlc/");
    assert.equal(flags["preserve-branch-name"], true, "no random suffix");
    assert.equal(flags["recreate-ref"], false, "an earlier pull request's branch is never force-pushed");
    assert.equal(flags["if-no-changes"], "error");
    assert.equal(flags["close-older-pull-requests"], false);
    assert.equal(typeof flags["close-older-key"], "string");
    assert.ok(flags["close-older-key"].length > 0);
    assert.equal(flags["auto-merge"], false);
    assert.equal(flags["exclude-lock-yml"], true);
  });

  test(`AC25: the prompt of drift-${key} tells the agent to name its branch <workflowKey>-YYYY-MM-DD with the current UTC date`, () => {
    const { body } = driftWorkflow(key);
    const expected = presetManifest().dedupe.strategyUpkeep[driftPreset(key).driftAudit.upkeepStrategy];
    assert.match(body, new RegExp(`Name your working branch \`${expected}-YYYY-MM-DD\`, using today's UTC date`), `${key} uses ${expected}`);
    assert.equal(/Name your working branch `[a-z-]+-YYYY-MM-DD`/.test(body.replace(new RegExp(`\`${expected}-YYYY-MM-DD\``), "")), false, "and no other workflow key");
    assert.equal(BRANCH.test(`sdlc/${expected}-2026-11-06`), true, "with the sdlc/ prefix that branch-prefix applies, the branch matches the pattern");
    assert.match(body, /[Tt]he `sdlc\/` prefix is added when the pull request is created[;.]/, `${key}: the agent leaves the prefix to branch-prefix, so the branch is not sdlc/sdlc/...`);
    assert.doesNotMatch(body, /Name your working branch `sdlc\//, "the working branch never repeats the prefix");
  });

  test(`AC31: drift-${key} and implement-${key} render fallback-as-issue: false and max: 1, so a push that the target refuses fails the run`, () => {
    // live runs: a ruleset refused the branch, gh-aw filed the changes as an issue and counted the push as a success
    // (code_push_failure_count 0), and the green run became the baseline of the next one; without the fallback the push fails safe_outputs,
    // escalate_failure opens its issue, and the failed run is never a baseline, so the next run lists the same items again
    assert.equal(handler(key)["fallback-as-issue"], false);
    assert.equal(handler(key).max, 1);
    assert.equal(driftWorkflowText(key).includes("fallback-as-issue: true"), false);
    assert.equal(implementWorkflow(key).frontmatter["safe-outputs"]["create-pull-request"]["fallback-as-issue"], false, "the implementation inherits the policy");
    for (const prefix of ["drift", "implement"]) {
      const lock = fs.readFileSync(abs(WORKFLOWS, `${prefix}-${key}.lock.yml`), "utf8");
      assert.equal(/fallback_as_issue\\?":true/.test(lock), false, `and neither does the compiled lock of ${prefix}-${key}`);
      assert.match(lock, /fallback_as_issue\\?":false/);
    }
  });
}

test("AC25: the three close-older-key values differ, one per drift workflow", () => {
  const keys = DRIFT_KEYS.map((key) => handler(key)["close-older-key"]);
  assert.equal(new Set(keys).size, 3);
  assert.deepEqual(keys, DRIFT_KEYS.map((key) => `sdlc-drift-${key}`));
});

test("AC25: drift-lab-content uses weekly-audit and drift-agent-kit uses self-improve as <workflowKey>, and the pattern accepts both examples", () => {
  assert.match("sdlc/weekly-audit-YYYY-MM-DD".replace("YYYY-MM-DD", "2026-11-01"), BRANCH);
  assert.match("sdlc/self-improve-YYYY-MM-DD".replace("YYYY-MM-DD", "2026-11-02"), BRANCH);
  assert.match(driftWorkflow("lab-content").body, /`weekly-audit-YYYY-MM-DD`/);
  assert.match(driftWorkflow("agent-kit").body, /`self-improve-YYYY-MM-DD`/);
  assert.equal(driftWorkflow("lab-content").body.includes("self-improve-YYYY"), false);
  assert.equal(driftWorkflow("agent-kit").body.includes("weekly-audit-YYYY"), false);
});

test("AC25: workflowKey is not a driftAudit field: the preset has none and the prefix comes from branch-prefix", () => {
  for (const key of DRIFT_KEYS) {
    assert.equal("workflowKey" in driftPreset(key).driftAudit, false);
    assert.equal(handler(key)["branch-prefix"], "sdlc/");
  }
});

test("AC31: no drift workflow or lock files its changes as an issue when its push fails, and max is 1 for each", () => {
  for (const key of DRIFT_KEYS) {
    assert.equal(driftWorkflowText(key).includes("fallback-as-issue: true"), false, key);
    assert.equal(handler(key).max, 1, key);
  }
});

test("AC34: the rendered draft and reviewers of the three preset workflows follow the policy", () => {
  assert.equal(handler("docs-site").draft, false);
  assert.equal(handler("lab-content").draft, false);
  assert.equal(handler("agent-kit").draft, true);
  assert.deepEqual(handler("docs-site").reviewers, driftPreset("docs-site").driftAudit.reviewers);
  assert.ok(handler("docs-site").reviewers.length > 0);
  assert.deepEqual(handler("lab-content").reviewers, []);
  assert.deepEqual(handler("agent-kit").reviewers, []);
});

test("AC34: every pull request still requires explicit human review and merge: nothing merges, approves or enables auto-merge", () => {
  for (const key of DRIFT_KEYS) {
    assert.equal(handler(key)["auto-merge"], false, key);
    assert.match(driftWorkflow(key).body, /never merge/, `${key}: the prompt says never merge`);
  }
});
