// The report must not become an orphan when gh-aw processes both safe outputs and the pull-request push fails (review T3).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { renderFleet } from "../../src/reconcile.mjs";
import { createWorkspace, referenceRequest } from "../helpers/mini-fleet.mjs";
import { frontmatterOf } from "../helpers/rendered.mjs";
import { findBash } from "../s3/helpers/git-world.mjs";
import { driftLock } from "./helpers/fixtures.mjs";

const pull = (id = "so_PR0000000001") => ({ type: "create_pull_request", output_id: id, title: "Changes", body: "Applied changes", branch: "sdlc/example-2026-12-24" });
const report = (extra = {}) => ({ type: "create_issue", output_id: "so_Issue0000001", title: "Drift report: docs-site 2026-12-24", body: "Remaining changes", ...extra });

function rendered(t) {
  const work = createWorkspace(t);
  const result = renderFleet(referenceRequest(), { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  return { work, result, front: frontmatterOf(result.files.get(".github/workflows/drift-docs-site.md")) };
}

function stepOf(front) {
  const step = front["safe-outputs"].steps?.find((candidate) => candidate.name === "Sequence the drift report after its pull request");
  assert.ok(step, "drift safe outputs have a pre-handler step that makes a report depend on every requested pull request");
  assert.deepEqual(step.env, { GH_AW_AGENT_OUTPUT: "${{ steps.setup-agent-output-env.outputs.GH_AW_AGENT_OUTPUT }}" });
  return step;
}

function execute(work, step, file) {
  return spawnSync(findBash(), ["--noprofile", "--norc", "-c", step.run], { cwd: work.dir, env: { ...process.env, GH_AW_AGENT_OUTPUT: file.replace(/\\/g, "/") }, encoding: "utf8" });
}

function apply(work, step, output) {
  const file = work.path("agent-output.json");
  if (output !== undefined) fs.writeFileSync(file, JSON.stringify(output));
  const execution = execute(work, step, file);
  assert.equal(execution.status, 0, execution.stderr);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

/** The gh-aw dependency contract: an issue with a failed prerequisite is not invoked, independent outputs are. */
function published(items, failed) {
  const results = new Map();
  const byId = new Map(items.map((item) => [item.output_id, item]));
  const visit = (id) => {
    if (results.has(id)) return results.get(id);
    const item = byId.get(id);
    if (item === undefined) return false;
    const dependencies = item["depends-on"] ?? item.depends_on;
    const list = dependencies === undefined ? [] : Array.isArray(dependencies) ? dependencies : [dependencies];
    results.set(id, list.every(visit) && !failed.has(id));
    return results.get(id);
  };
  for (const item of items) visit(item.output_id);
  return results;
}

test("T3: the pre-handler step makes a report wait for PR publication; a refused push never publishes the report, even when gh-aw receives them in reverse order", (t) => {
  const { work, front } = rendered(t);
  const step = stepOf(front);
  for (const items of [[report(), pull()], [pull(), report()]]) {
    const output = apply(work, step, { items, metadata: "preserved" });
    assert.equal(output.metadata, "preserved");
    const reportItem = output.items.find((item) => item.type === "create_issue");
    assert.equal(reportItem["depends-on"], pull().output_id);
    assert.equal(published(output.items, new Set([pull().output_id])).get(report().output_id), false, "gh-aw skips the dependent report when the push fails");
    assert.equal(published(output.items, new Set()).get(report().output_id), true, "a successful PR allows the report");
    const again = apply(work, step, output);
    assert.deepEqual(again, output, "an existing dependency is not duplicated");
  }
});

test("T3: report-only and PR-only runs are unchanged; explicit prerequisites survive and every PR is required when several were requested", (t) => {
  const { work, front } = rendered(t);
  const step = stepOf(front);
  for (const output of [{ items: [report()] }, { items: [pull()] }, { items: [] }]) assert.deepEqual(apply(work, step, output), output);
  const existing = "so_Existing0001";
  const second = pull("so_PR0000000002");
  const output = apply(work, step, { items: [report({ "depends-on": [existing, pull().output_id] }), pull(), second] });
  assert.deepEqual(output.items[0]["depends-on"], [existing, pull().output_id, second.output_id]);
  assert.equal(published([...output.items, { type: "add_comment", output_id: existing }], new Set([second.output_id])).get(report().output_id), false);
  assert.deepEqual(apply(work, step, { items: [report({ depends_on: existing }), pull()] }).items[0]["depends-on"], [existing, pull().output_id]);
});

test("T3: a missing or malformed PR output ID fails the pre-handler step before either write; an absent artifact is left for gh-aw to handle", (t) => {
  const { work, front } = rendered(t);
  const step = stepOf(front);
  assert.equal(apply(work, step), undefined);
  const file = work.path("agent-output.json");
  for (const id of [undefined, "not-an-output-id"]) {
    const input = { items: [id === undefined ? { ...pull(), output_id: undefined } : pull(id), report()] };
    fs.writeFileSync(file, JSON.stringify(input));
    const execution = execute(work, step, file);
    assert.notEqual(execution.status, 0);
    assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(input), "a failure leaves the artifact untouched, and gh-aw's handler step does not run");
  }
});

test("T3: the embedded step refuses an unparseable artifact before publication and leaves the original bytes alone", (t) => {
  const { work, front } = rendered(t);
  const step = stepOf(front);
  const file = work.path("agent-output.json");
  const incompleteDownload = '{"items":[';
  fs.writeFileSync(file, incompleteDownload);
  const run = execute(work, step, file);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /SyntaxError/);
  assert.equal(fs.readFileSync(file, "utf8"), incompleteDownload);
  assert.equal(fs.existsSync(`${file}.sdlc-report-dependency.tmp`), false);
});

test("T3: replaying the embedded step does not rewrite an already sequenced artifact", (t) => {
  const { work, front } = rendered(t);
  const step = stepOf(front);
  const file = work.path("agent-output.json");
  const text = `${JSON.stringify({ items: [report({ "depends-on": pull().output_id }), pull()] }, null, 2)}\n`;
  fs.writeFileSync(file, text);
  const run = execute(work, step, file);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(fs.existsSync(`${file}.sdlc-report-dependency.tmp`), false);
});

test("T3: the agent is also told to pass the PR output ID, and the implementation workflow needs no sequencing step", (t) => {
  const { result, front } = rendered(t);
  const text = result.files.get(".github/workflows/drift-docs-site.md");
  assert.match(text, /pass that call's `output_id` as `depends-on` to `create_issue`/);
  assert.ok(front["safe-outputs"].steps.length > 0);
  assert.equal(frontmatterOf(result.files.get(".github/workflows/implement-docs-site.md"))["safe-outputs"].steps, undefined);
});

test("T3: every committed lock runs the sequencing step after downloading the artifact and before gh-aw's Process Safe Outputs handler", () => {
  for (const key of ["docs-site", "lab-content", "agent-kit"]) {
    const steps = driftLock(key).workflow.jobs.safe_outputs.steps;
    const download = steps.findIndex((step) => step.id === "setup-agent-output-env");
    const sequence = steps.findIndex((step) => step.name === "Sequence the drift report after its pull request");
    const process = steps.findIndex((step) => step.id === "process_safe_outputs");
    assert.ok(download >= 0 && sequence > download && process > sequence, key);
    assert.equal(steps[sequence].env.GH_AW_AGENT_OUTPUT, steps[process].env.GH_AW_AGENT_OUTPUT, key);
    assert.equal(steps[sequence].run.includes("sequenceDriftReportFile(process.env.GH_AW_AGENT_OUTPUT)"), true, key);
  }
});
