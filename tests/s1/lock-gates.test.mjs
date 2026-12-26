// AC29: the compiled lock files keep safe_outputs behind detection and behind a successful agent job, and nothing S1
// renders overrides that.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import YAML from "yaml";
import { renderFleet } from "../../src/reconcile.mjs";
import { evaluateExpression, simulateJobs } from "./helpers/actions-if.mjs";
import { abs, AGENT_SUCCESS_GUARD, fixture, listFiles, mutate, parseWorkflow, PRESET_ROOT, presetManifest, readText, readWorkflow, referenceRequest, toYaml } from "./helpers/fixtures.mjs";
import { createWorkspace } from "./helpers/workspace.mjs";

const W = ".github/workflows";
const request = referenceRequest();
const preset = presetManifest();
const ids = [
  ...preset.projects.filter((project) => project.driftAudit.enabled).flatMap((project) => [`drift-${project.projectKey}`, `implement-${project.projectKey}`]),
  ...preset.dependencyEdges.map((edge) => `cascade-${edge.mode === "mechanical" ? "mechanical" : "ai"}-${edge.edgeId}`),
  "sdlc-onboard",
];
const lockOf = (id) => YAML.parse(readText(abs(W, `${id}.lock.yml`)));
const conditionOf = (job) => String(job.if).replace(/\s+/g, " ").trim();

/** Which jobs of a compiled lock run when the agent, detection and safe_outputs jobs end with the given results. */
function simulateGates(id, lock, { agent = "success", detection = "success", safe_outputs: safeOutputs = "success", dryRun = false }) {
  return simulateJobs(lock.jobs, {
    results: { agent, detection, safe_outputs: safeOutputs },
    outputs: { detection: { detection_success: detection === "success" ? "true" : "false" } },
    inputs: { dry_run: isDrift(id) ? dryRun : String(dryRun) },
  });
}

test("AC29: in every committed lock the safe_outputs job lists detection in needs and only runs after detection succeeded", () => {
  assert.equal(ids.length, 13);
  for (const id of ids) {
    const { safe_outputs: job } = lockOf(id).jobs;
    assert.ok(job, `${id} has a safe_outputs job`);
    assert.ok(Array.isArray(job.needs) && job.needs.includes("detection"), `${id}: needs ${JSON.stringify(job.needs)}`);
    // The pinned compiler publishes detection_success, not a success output.
    assert.ok(conditionOf(job).includes("needs.detection.result == 'success'"), `${id}: if ${conditionOf(job)}`);
  }
});

test("AC29: no committed lock refers to an unpublished detection success output", () => {
  for (const id of ids) assert.equal(readText(abs(W, `${id}.lock.yml`)).includes("needs.detection.outputs.success == 'true'"), false, id);
});

test("AC29: in every committed lock detection and safe_outputs also require the agent job to have succeeded", () => {
  for (const id of ids) {
    const { detection, safe_outputs: safeOutputs } = lockOf(id).jobs;
    for (const job of [detection, safeOutputs]) {
      assert.ok(job.needs.includes("agent"), `${id}: needs ${JSON.stringify(job.needs)}`);
      assert.ok(conditionOf(job).includes(AGENT_SUCCESS_GUARD), `${id}: if ${conditionOf(job)}`);
    }
    if (id.startsWith("drift-")) {
      assert.ok(conditionOf(safeOutputs).includes("inputs.dry_run != true"), `${id}: safe_outputs also guards on inputs.dry_run`);
    }
  }
});

test("AC29: a failed agent job — a failing post-steps gate runs inside it — stops detection and safe_outputs and still escalates", () => {
  for (const id of ids) {
    const lock = lockOf(id);
    for (const result of ["failure", "cancelled"]) {
      const run = simulateGates(id, lock, { agent: result });
      assert.equal(run.ran.includes("detection"), false, `${id}: detection after an agent that ${result}`);
      assert.equal(run.ran.includes("safe_outputs"), false, `${id}: safe_outputs after an agent that ${result}`);
      assert.equal(run.ran.includes("finalize_poll_state"), false, `${id}: the poll state is not finalized`);
      assert.ok(run.ran.includes("conclusion"), `${id}: the conclusion job still reports`);
    }
    if ("escalate_failure" in lock.jobs) assert.ok(simulateGates(id, lock, { agent: "failure" }).ran.includes("escalate_failure"), `${id}: the failure is still recorded`);
  }
});

test("AC29: a successful agent job and a passed detection still let safe_outputs run, and a failed detection still stops it", () => {
  for (const id of ids) {
    const lock = lockOf(id);
    const passed = simulateGates(id, lock, {});
    assert.ok(passed.ran.includes("detection") && passed.ran.includes("safe_outputs"), `${id}: ${passed.ran}`);
    assert.equal(passed.ran.includes("escalate_failure"), false, `${id}: nothing failed`);
    if ("finalize_poll_state" in lock.jobs) assert.ok(passed.ran.includes("finalize_poll_state"), `${id}: the poll state is finalized`);
    const flagged = simulateGates(id, lock, { detection: "failure" });
    assert.ok(flagged.ran.includes("detection"), id);
    assert.equal(flagged.ran.includes("safe_outputs"), false, `${id}: safe_outputs after a failed detection`);
    if ("escalate_failure" in lock.jobs) assert.ok(flagged.ran.includes("escalate_failure"), id);
  }
});

test("AC29: the conditions gh-aw compiled without the guard ran detection and safe_outputs after a failed agent job (the defect)", () => {
  const jobs = {
    activation: {},
    agent: { needs: "activation" },
    detection: { needs: ["activation", "agent"], if: "always() && needs.agent.result != 'skipped'" },
    safe_outputs: {
      needs: ["activation", "agent", "detection"],
      if: "(!cancelled()) && needs.agent.result != 'skipped' && needs.detection.result == 'success'",
    },
  };
  const run = simulateJobs(jobs, { results: { agent: "failure" } });
  assert.deepEqual(run.ran, ["activation", "agent", "detection", "safe_outputs"]);
  const guarded = structuredClone(jobs);
  guarded.detection.if = `(${guarded.detection.if}) && (${AGENT_SUCCESS_GUARD})`;
  guarded.safe_outputs.if = `(${guarded.safe_outputs.if}) && (${AGENT_SUCCESS_GUARD})`;
  assert.deepEqual(simulateJobs(guarded, { results: { agent: "failure" } }).ran, ["activation", "agent"]);
});

test("AC29: the condition evaluator follows the Actions expression semantics that the compiled conditions rely on", () => {
  const holds = (text, options) => evaluateExpression(text, options);
  assert.equal(holds("'Success' == 'success'"), true, "strings compare case-insensitively");
  assert.equal(holds("true == 1"), true, "operands of different types compare as numbers");
  assert.equal(holds("needs.a.outputs.missing != 'true'", { context: { needs: { a: { outputs: {} } } } }), true);
  assert.equal(holds("needs.a.result == 'success'", { context: { needs: { a: { result: "failure" } } } }), false);
  assert.equal(holds("true || false && false"), true, "&& binds tighter than ||");
  assert.equal(holds("(true || false) && false"), false);
  assert.equal(holds("!cancelled() && failure()", { failure: true }), true);
  assert.equal(holds("${{ success() && inputs.dry_run != 'true' }}", { context: { inputs: { dry_run: "false" } } }), true);
  assert.equal(holds("contains(needs.agent.outputs.output_types, 'create_pull_request')", { context: { needs: { agent: { outputs: { output_types: "noop,create_pull_request" } } } } }), true);
});

/** A workflow of the drift automation: a drift workflow or the implementation workflow of its reports (SPEC-02 AC45), both with a boolean dry_run. */
const isDrift = (name) => /^(?:drift|implement)-/.test(name.split("/").pop());
/** A cascade workflow, whose dry_run is the string "", "true" or "false". */
const isCascade = (name) => /^cascade-(?:mechanical|ai)-/.test(name.split("/").pop());
/** The condition that keeps a dry run out of a job that writes; null for a workflow that has no dry run. */
const dryRunGuardOf = (name) => (isDrift(name) ? "inputs.dry_run != true" : isCascade(name) ? "inputs.dry_run != 'true'" : null);
const expectedSafeOutputsGuard = (name) => (dryRunGuardOf(name) === null ? AGENT_SUCCESS_GUARD : `${AGENT_SUCCESS_GUARD} && ${dryRunGuardOf(name)}`);

test("AC29: detection and safe_outputs are rendered as the agent-success guard alone (with dry_run on the safe_outputs of a workflow that has a dry run): nothing widens when they run", () => {
  for (const id of ids) {
    const { jobs } = readWorkflow(`${id}.md`).frontmatter;
    assert.deepEqual(jobs.detection, { if: AGENT_SUCCESS_GUARD }, `${id}.detection`);
    assert.deepEqual(jobs.safe_outputs, { if: expectedSafeOutputsGuard(`${id}.md`) }, `${id}.safe_outputs`);
  }
  for (const [name, text] of renderFleet(request, { cwd: PRESET_ROOT }).files) {
    if (name.endsWith(".md")) assert.ok(text.includes(`  safe_outputs:\n    if: ${expectedSafeOutputsGuard(name)}\n`), name);
  }
});

test("AC29: the conclusion job is rendered as a dry-run guard in a workflow that has a dry run and left to the compiler in every other workflow", () => {
  for (const id of ids) {
    const { jobs } = readWorkflow(`${id}.md`).frontmatter;
    if (dryRunGuardOf(id) !== null) assert.deepEqual(jobs.conclusion, { if: dryRunGuardOf(id) }, `${id}.conclusion`);
    else assert.equal("conclusion" in jobs, false, `${id} has no conclusion section`);
  }
  for (const [name, text] of renderFleet(request, { cwd: PRESET_ROOT }).files) {
    if (name.endsWith(".md") && dryRunGuardOf(name) !== null) assert.ok(text.includes(`  conclusion:\n    if: ${dryRunGuardOf(name)}\n`), name);
  }
});

test("AC29: in every committed lock with a dry run the conclusion job also requires that this is none, and keeps the compiler's own condition", () => {
  for (const id of ids.filter((name) => dryRunGuardOf(name) !== null)) {
    const { conclusion } = lockOf(id).jobs;
    assert.ok(conclusion, `${id} has a conclusion job`);
    const condition = conditionOf(conclusion);
    assert.ok(condition.endsWith(` && (${dryRunGuardOf(id)})`), `${id}: if ${condition}`);
    assert.ok(condition.includes("needs.agent.result != 'skipped'"), `${id}: the compiler's condition is still there, the guard only narrows it`);
  }
});

test("AC8: a dry run reaches no job that writes (safe_outputs, conclusion, escalate_failure, finalize_poll_state), whatever the agent job ended with", () => {
  const guarded = ids.filter((name) => dryRunGuardOf(name) !== null);
  assert.ok(guarded.some((id) => id.startsWith("cascade-mechanical-")) && guarded.some((id) => id.startsWith("cascade-ai-")) && guarded.some(isDrift), "both kinds of cascade and the drift workflows have a dry run");
  for (const id of guarded) {
    const lock = lockOf(id);
    for (const agent of ["success", "failure", "cancelled"]) {
      const run = simulateGates(id, lock, { agent, dryRun: true });
      for (const name of ["safe_outputs", "conclusion", "escalate_failure", "finalize_poll_state"]) assert.equal(run.ran.includes(name), false, `${id}: ${name} in a dry run after an agent that ended ${agent}`);
    }
    assert.ok(simulateGates(id, lock, { agent: "failure", dryRun: true }).ran.includes("agent"), `${id}: the dry run itself still runs the agent`);
    assert.ok(simulateGates(id, lock, { agent: "failure" }).ran.includes("conclusion"), `${id}: outside a dry run the failure is still reported`);
  }
});

test("SPEC-02 AC46: in every committed drift lock implement_report runs only after safe_outputs succeeded and filed a report: never without one, in a dry run or after a failure", () => {
  for (const id of ids.filter((name) => name.startsWith("drift-"))) {
    const lock = lockOf(id);
    assert.ok("implement_report" in lock.jobs, `${id} has the job`);
    assert.deepEqual([].concat(lock.jobs.implement_report.needs).sort(), ["detection", "safe_outputs"], `${id}: the compiler adds the detection gate to its needs`);
    const run = ({ agent = "success", detection = "success", safeOutputs = "success", dryRun = false } = {}, issue) =>
      simulateJobs(lock.jobs, {
        results: { agent, detection, safe_outputs: safeOutputs },
        outputs: { detection: { detection_success: detection === "success" ? "true" : "false" }, safe_outputs: issue === undefined ? {} : { created_issue_number: issue } },
        inputs: { dry_run: dryRun },
      }).ran.includes("implement_report");
    assert.equal(run({}, "41"), true, `${id}: a filed report starts its implementation`);
    assert.equal(run({}, ""), false, `${id}: a run that filed no report starts nothing`);
    assert.equal(run({}, undefined), false, `${id}: nor one whose safe_outputs reported no issue`);
    assert.equal(run({ dryRun: true }, "41"), false, `${id}: a dry run`);
    assert.equal(run({ safeOutputs: "failure" }, "41"), false, `${id}: a failed publication`);
    assert.equal(run({ agent: "failure" }, "41"), false, `${id}: a failed agent`);
    assert.equal(run({ detection: "failure" }, "41"), false, `${id}: a flagged detection`);
  }
  for (const id of ids.filter((name) => !name.startsWith("drift-"))) assert.equal("implement_report" in lockOf(id).jobs, false, `${id} starts no implementation`);
});

test("AC8: the conclusion condition that the compiler writes on its own ran in a dry run after a failed agent job (the defect)", () => {
  for (const id of ids.filter(isDrift)) {
    const lock = structuredClone(lockOf(id));
    const guarded = conditionOf(lock.jobs.conclusion);
    const unguarded = /^\((.*)\) && \(inputs\.dry_run != true\)$/.exec(guarded)?.[1];
    assert.ok(unguarded, `${id}: the compiled condition is the compiler's own, joined with the guard: ${guarded}`);
    assert.equal(simulateGates(id, lock, { agent: "failure", dryRun: true }).ran.includes("conclusion"), false, `${id}: guarded`);
    lock.jobs.conclusion.if = unguarded;
    assert.equal(simulateGates(id, lock, { agent: "failure", dryRun: true }).ran.includes("conclusion"), true, `${id}: without the guard the failure issue is opened in a dry run`);
  }
});

test("AC29: the guard is rendered for any manifest, not only for the preset: every workflow of the minimal fixture carries it", () => {
  const workspace = createWorkspace({ manifestText: readText(fixture("manifest.minimal.yaml")) });
  try {
    const result = renderFleet(request, { cwd: workspace.dir });
    assert.ok(result.ok, JSON.stringify(result.result));
    const sources = [...result.files].filter(([name]) => name.endsWith(".md"));
    assert.deepEqual(sources.map(([name]) => name.split("/").pop()), ["cascade-mechanical-alpha-to-beta.md", "drift-alpha-service.md", "implement-alpha-service.md", "sdlc-onboard.md"]);
    for (const [name, text] of sources) {
      const { jobs } = parseWorkflow(text).frontmatter;
      assert.deepEqual(jobs.detection, { if: AGENT_SUCCESS_GUARD }, `${name}.detection`);
      assert.deepEqual(jobs.safe_outputs, { if: expectedSafeOutputsGuard(name) }, `${name}.safe_outputs`);
      if (dryRunGuardOf(name) !== null) assert.deepEqual(jobs.conclusion, { if: dryRunGuardOf(name) }, `${name}.conclusion`);
      else assert.equal("conclusion" in jobs, false, `${name} has no conclusion section`);
    }
  } finally {
    workspace.cleanup();
  }
});

test("AC29: the detection job itself is never allowed to fail open", () => {
  for (const id of ids) {
    const { detection } = lockOf(id).jobs;
    assert.ok(detection, `${id} has a detection job`);
    assert.notEqual(detection["continue-on-error"], true, id);
    assert.equal(JSON.stringify(detection).includes("continue-on-error: true"), false, id);
  }
});

test("AC29: threat-detection is rendered as { continue-on-error: false } and no if, needs or continue-on-error true overrides safe_outputs", () => {
  for (const id of ids) {
    const outputs = readWorkflow(`${id}.md`).frontmatter["safe-outputs"];
    assert.deepEqual(outputs["threat-detection"], { "continue-on-error": false }, id);
    assert.equal("if" in outputs || "needs" in outputs, false, id);
    for (const [name, value] of Object.entries(outputs)) {
      if (value && typeof value === "object") {
        assert.equal("if" in value, false, `${id}.${name}`);
        assert.equal("needs" in value, false, `${id}.${name}`);
        assert.notEqual(value["continue-on-error"], true, `${id}.${name}`);
      }
    }
  }
});

test("AC29: no rendered gh-aw source or the router contains continue-on-error: true", () => {
  const rendered = renderFleet(request, { cwd: PRESET_ROOT }).files;
  for (const [name, text] of rendered) {
    if (name.endsWith(".md") || name.endsWith("cascade-router.yml")) assert.equal(text.includes("continue-on-error: true"), false, name);
  }
  for (const file of listFiles(PRESET_ROOT, W).filter((name) => name.endsWith(".md") || name.endsWith("cascade-router.yml"))) {
    assert.equal(readText(abs(file)).includes("continue-on-error: true"), false, file);
  }
});

test("AC29: the engine never names the repository that runs the workflows (it comes from the Actions context); only the manifest names it, as the upstream of the self-cascade edge", () => {
  const selfEdge = preset.dependencyEdges.find((edge) => edge.edgeId === "orchestrator-to-hub");
  assert.equal(readText(abs("src", "reconcile.mjs")).includes(selfEdge.upstreamRepo), false);
  const withoutSelfCascade = mutate(presetManifest(), (copy) => {
    copy.projects = copy.projects.filter((project) => project.projectKey !== selfEdge.upstreamKey);
    copy.dependencyEdges = copy.dependencyEdges.filter((edge) => edge.edgeId !== selfEdge.edgeId);
  });
  const workspace = createWorkspace({ manifestText: toYaml(withoutSelfCascade), instructions: true });
  try {
    const result = renderFleet(request, { cwd: workspace.dir });
    assert.ok(result.ok, JSON.stringify(result.result));
    for (const [name, text] of result.files) assert.equal(text.includes(selfEdge.upstreamRepo), false, name);
  } finally {
    workspace.cleanup();
  }
  const named = [...renderFleet(request, { cwd: PRESET_ROOT }).files].filter(([, text]) => text.includes(selfEdge.upstreamRepo)).map(([name]) => name);
  assert.deepEqual(named, [`${W}/cascade-mechanical-${selfEdge.edgeId}.md`, `${W}/cascade-router.yml`], "the edge's workflow and the router carry it as data of the edge");
});

test("AC29: failure escalation stays in the repository that runs the workflow: escalate_failure runs after a failed agent", () => {
  for (const id of ids.filter((name) => !name.startsWith("sdlc-"))) {
    const { escalate_failure: job } = lockOf(id).jobs;
    assert.ok(job, `${id} has escalate_failure`);
    assert.deepEqual(job.needs, ["agent", "detection", "safe_outputs"], id);
    const expected = isDrift(id) ? "failure() && inputs.dry_run != true" : "failure() && inputs.dry_run != 'true'";
    assert.equal(job.if, expected, `${id}: the compiler left the guard unwrapped, so it still fires after a failed agent`);
  }
});

test("AC29: finalize_poll_state stays behind the detection result", () => {
  for (const id of ids.filter((name) => name.startsWith("cascade-"))) {
    const { finalize_poll_state: job } = lockOf(id).jobs;
    assert.ok(String(job.if).includes("needs.detection.result == 'success'"), id);
    assert.ok(String(job.if).includes("success() && inputs.dry_run != 'true'"), id);
  }
});

test("AC29: every rendered source has a compiled lock in the repository and every lock has a source", () => {
  const files = listFiles(PRESET_ROOT, W);
  for (const id of ids) {
    assert.ok(files.includes(`${W}/${id}.md`), `${id}.md`);
    assert.ok(files.includes(`${W}/${id}.lock.yml`), `${id}.lock.yml`);
  }
  const locks = files.filter((name) => name.endsWith(".lock.yml")).map((name) => name.split("/").pop().replace(".lock.yml", ""));
  assert.deepEqual(locks.sort(), [...ids].sort());
  assert.equal(fs.existsSync(abs(".github", "aw", "actions-lock.json")), true, "the compiler's pin cache is committed");
});
