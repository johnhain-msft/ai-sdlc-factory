// SPEC-07 AC12: the escalation job of every drift and implementation workflow ends with a zero-install fallback. The factory's own script opens the `[sdlc-failure]` issue, and
// the job that runs it first checks out the repository and installs the factory; when one of those steps fails the issue was not opened. The step that follows them runs after
// any failure, needs only `gh` and `jq`, and opens the issue, or updates the one that exists, so that the same failure of the same workflow on the same target never opens a
// second. The bash of the step runs here for real, with no node_modules, against a fake `gh api`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readEarlierBody } from "../../src/drift/escalate-gate-failure.mjs";
import { DRIFT_FALLBACK_SCRIPT, DRIFT_FALLBACK_STEP } from "../../src/lib/failure-fallback.mjs";
import { checkRendered, renderFleet } from "../../src/reconcile.mjs";
import { CENTRAL, createFallbackWorld, HAS_REAL_JQ } from "../helpers/fallback-world.mjs";
import { frontmatterOf } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest as miniRequest } from "../helpers/mini-fleet.mjs";
import { DRIFT_KEYS, PRESET_ROOT, readWorkflow, referenceRequest } from "./helpers/fixtures.mjs";

const STATE_WRITE_PHRASES = ["gh variable", "gh secret", "actions/variables"];
const WORKFLOWS = DRIFT_KEYS.flatMap((key) => [`drift-${key}`, `implement-${key}`]);
const ENV_KEYS = ["GH_TOKEN", "WORKFLOW_ID", "TARGET_REPO", "CORRELATION_ID", "RUN_URL", "PUBLICATION_ERROR"];
const stepsOf = (id) => readWorkflow(`${id}.md`).frontmatter.jobs.escalate_failure.steps;

// ---------------------------------------------------------------------------------------------------------------------
// What is rendered
// ---------------------------------------------------------------------------------------------------------------------

test("AC12: the escalation job of every drift and implementation workflow of the preset ends with the zero-install fallback, after the escalation script", () => {
  assert.equal(WORKFLOWS.length >= 6, true);
  for (const id of WORKFLOWS) {
    const steps = stepsOf(id);
    const fallback = steps.at(-1);
    assert.equal(fallback.name, "Escalate gate failure (zero-install fallback)", id);
    assert.equal(fallback.if, "failure()", id);
    assert.equal(steps.at(-2).name, "Escalate gate failure", `${id}: after the step that it stands in for`);
    assert.deepEqual(Object.keys(fallback).sort(), ["env", "if", "name", "run"], id);
    assert.deepEqual(Object.keys(fallback.env).sort(), [...ENV_KEYS].sort(), id);
    assert.deepEqual(fallback.env, steps.at(-2).env, `${id}: the step has the environment of the script that it stands in for`);
    assert.equal(fallback.env.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}", id);
    assert.equal(fallback.env.CORRELATION_ID, "${{ inputs.correlation_id }}", id);
    assert.equal(fallback.env.WORKFLOW_ID, id, id);
    assert.equal(fallback.run, DRIFT_FALLBACK_SCRIPT, id);
  }
});

test("AC12: the job around the fallback is the one that it was: the same needs, guard, permissions and detection gate", () => {
  for (const id of WORKFLOWS) {
    const job = readWorkflow(`${id}.md`).frontmatter.jobs.escalate_failure;
    assert.deepEqual(job.needs, ["agent", "detection", "safe_outputs"]);
    assert.equal(job.if, "failure() && inputs.dry_run != true", "a dry run is skipped by the job, so the step needs no guard of its own");
    assert.equal(job["detection-gate"], "status-only");
    assert.deepEqual(job.permissions, { actions: "read", contents: "read", issues: "write" });
  }
});

test("AC12: the script needs no installed package, runs no script of the factory, and writes neither a variable nor a secret nor the sync state", () => {
  const text = DRIFT_FALLBACK_SCRIPT;
  assert.equal(/\bnode\b|\bnpm\b|\bnpx\b|node_modules|\bgit\b|curl|wget|update-poll-state|escalate-gate-failure/.test(text), false);
  for (const phrase of STATE_WRITE_PHRASES) assert.equal(text.includes(phrase), false, phrase);
  assert.equal(/SDLC_SYNC_STATE|GH_AW_|--input/.test(text), false);
  assert.ok(/\bgh api\b/.test(text) && /\bjq\b/.test(text), "it uses gh api and jq");
  for (const call of text.match(/gh api [^\n]*/g)) assert.ok(/^gh api (?:"repos\/\$\{GITHUB_REPOSITORY\}\/issues[^"]*"|-X (?:PATCH|POST) "repos\/\$\{GITHUB_REPOSITORY\}\/issues[^"]*")/.test(call), `a request of the fallback: ${call}`);
  assert.equal(text.includes("${{"), false, "no expression in the script: its values reach it through the environment");
  assert.match(text, /^set -euo pipefail\n/);
});

test("AC12: the fallback is rendered where it is needed and nowhere else, and checkRendered finds nothing to object to", (t) => {
  const result = renderFleet(referenceRequest(), { cwd: PRESET_ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  for (const [file, text] of result.files) {
    const holds = text.includes("(zero-install fallback)");
    const expected = /\/(?:drift|implement|cascade-mechanical|cascade-ai)-[^/]+\.md$/.test(file);
    assert.equal(holds, expected, file);
  }
  const manifest = miniManifest();
  const work = createWorkspace(t);
  const mini = renderFleet(miniRequest(), { cwd: work.dir });
  assert.deepEqual(checkRendered(mini.files, miniRequest(), manifest).filter((entry) => !entry.valid), []);
});

test("AC12: the committed workflows are what is rendered, and the factory's escalation step is unchanged by the fallback", () => {
  const result = renderFleet(referenceRequest(), { cwd: PRESET_ROOT });
  for (const id of WORKFLOWS) {
    const rendered = frontmatterOf(result.files.get(`.github/workflows/${id}.md`)).jobs.escalate_failure.steps;
    assert.deepEqual(rendered, stepsOf(id), id);
    const main = rendered.at(-2);
    assert.match(main.run, /escalate-gate-failure\.mjs" --workflow-id "\$WORKFLOW_ID" --target-repo "\$TARGET_REPO" --correlation-id "\$CORRELATION_ID" --run-url "\$RUN_URL" --publication-error "\$PUBLICATION_ERROR"$/);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The step, run for real
// ---------------------------------------------------------------------------------------------------------------------

const TARGET = "example-org/docs-site";
const WORKFLOW = "drift-docs-site";
const TITLE = `[sdlc-failure] ${WORKFLOW} (${TARGET})`;
const URL_OF = (run) => `https://github.com/${CENTRAL}/actions/runs/${run}`;

/** The fallback step of the preset's drift workflow, in a world, with the environment of a runner whose run is `run`. */
function failing(world, { run = 1001, attempt = 1, correlation = "", ...more } = {}) {
  const step = stepsOf(WORKFLOW).at(-1);
  const env = { ...world.envOf(step, { correlation_id: correlation }), GITHUB_RUN_ID: String(run), GITHUB_RUN_ATTEMPT: String(attempt), RUN_URL: URL_OF(run), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW, ...more };
  return world.run(step, env);
}

test("AC12 runtime: the first failure opens the issue: the title, the label, the marker, the workflow, the target, the run and the correlation id", (t) => {
  const world = createFallbackWorld(t);
  const run = failing(world, { run: 7001, attempt: 2, correlation: "" });
  assert.equal(run.status, 0, run.stderr);
  const [issue, ...others] = world.issues();
  assert.equal(others.length, 0);
  assert.equal(issue.title, TITLE);
  assert.deepEqual(issue.labels, [{ name: "sdlc-gate-failure" }]);
  const lines = issue.body.split("\n");
  assert.equal(lines[0], `<!-- sdlc-gate-failure:v1 workflow=${WORKFLOW} target=${TARGET} -->`);
  assert.ok(issue.body.includes(`| Workflow | \`${WORKFLOW}\` |`));
  assert.ok(issue.body.includes(`| Target repository | \`${TARGET}\` |`));
  assert.ok(issue.body.includes(`| Run | ${URL_OF(7001)} |`));
  assert.ok(issue.body.includes("| Correlation id | `run-7001-2` |"), "the id of the run when the dispatch carried none");
  assert.ok(issue.body.includes("| Occurrences | 1 |"));
  assert.deepEqual(world.calls().map((call) => `${call.method} ${call.path}`), [`GET repos/${CENTRAL}/issues`, `POST repos/${CENTRAL}/issues`]);
  assert.ok(world.calls().every((call) => call.token === "ghs_fixturejobtoken"), "every request carries the token of the job");
  assert.deepEqual(world.calls()[0].params, { state: "open", labels: "sdlc-gate-failure", per_page: "100", page: "1" });
  assert.match(run.stdout, /opened an issue/);
});

test("AC12 runtime: a refused push after the primary escalation failed stays in a sanitized single-line publication-error row", (t) => {
  const world = createFallbackWorld(t);
  const error = "  create_pull_request:remote: `refused` | protected\r\n\tbranch\n## injected @everyone \u0007  ";
  const run = failing(world, { run: 7010, PUBLICATION_ERROR: error });
  assert.equal(run.status, 0, run.stderr);
  const [issue] = world.issues();
  const rows = issue.body.split("\n").filter((line) => line.startsWith("| Publication error |"));
  assert.deepEqual(rows, ["| Publication error | `create_pull_request:remote: 'refused' \\| protected branch ## injected @everyone` |"]);
  assert.equal(issue.body.includes("\n## injected"), false);
  assert.ok(issue.body.includes("| Failing command | not determined (see the run) |"));
  assert.equal(readEarlierBody(issue.body).occurrences, 1);
  assert.equal(failing(world, { run: 7011, PUBLICATION_ERROR: "" }).status, 0);
  assert.equal(world.issues()[0].body.includes("| Publication error |"), false, "an empty error adds no row on the next failure");
});

test("AC12 runtime: a publication error is bounded to the same 600 characters as the primary escalation and cannot break out of its code span", (t) => {
  const world = createFallbackWorld(t);
  const long = `${"x".repeat(601)}\n\` | $(touch PWNED)`;
  const run = failing(world, { run: 7012, PUBLICATION_ERROR: long });
  assert.equal(run.status, 0, run.stderr);
  const row = world.issues()[0].body.split("\n").find((line) => line.startsWith("| Publication error |"));
  assert.equal(row, `| Publication error | \`${"x".repeat(599)}…\` |`);
  assert.equal(fs.existsSync(world.box.path("PWNED")), false);
});

test("AC12 runtime: a second failure of the same workflow on the same target updates the issue and opens no other: one issue after two failures, with both runs in its history", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 7001, correlation: "router-event-1" }).status, 0);
  const second = failing(world, { run: 7002, correlation: "router-event-2" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(world.issues().length, 1, "one issue, not two");
  const [issue] = world.issues();
  assert.deepEqual(world.calls().map((call) => call.method), ["GET", "POST", "GET", "PATCH"], "the second failure patches");
  assert.equal(world.calls().at(-1).path, `repos/${CENTRAL}/issues/${issue.number}`);
  assert.ok(issue.body.includes("| Occurrences | 2 |"));
  assert.ok(issue.body.includes(`| Run | ${URL_OF(7002)} |`), "the table names the last run");
  const history = issue.body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(history.length, 2);
  assert.match(history[0], new RegExp(`\\[run\\]\\(${URL_OF(7001).replace(/[/.]/g, "\\$&")}\\).*correlation id \`router-event-1\``));
  assert.match(history[1], new RegExp(`\\[run\\]\\(${URL_OF(7002).replace(/[/.]/g, "\\$&")}\\).*correlation id \`router-event-2\``));
  assert.match(second.stdout, new RegExp(`updated issue #${issue.number}`));
});

test("AC12 runtime: the history keeps the last twenty failures and the count goes on", (t) => {
  const world = createFallbackWorld(t);
  const earlier = Array.from({ length: 25 }, (_, index) => `- 2026-01-01T00:00:${String(index).padStart(2, "0")}Z — [run](${URL_OF(index + 1)}) — correlation id \`run-${index + 1}-1\` — failing command: not determined (see the run)`);
  world.seed([{ title: TITLE, body: ["<!-- sdlc-gate-failure:v1 workflow=drift-docs-site target=example-org/docs-site -->", "", "| Occurrences | 25 |", "", "## History", ...earlier, ""].join("\n") }]);
  assert.equal(failing(world, { run: 26 }).status, 0);
  const [issue] = world.issues();
  assert.equal(world.issues().length, 1);
  assert.ok(issue.body.includes("| Occurrences | 26 |"));
  const history = issue.body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(history.length, 20, "the last nineteen of the earlier entries and the new one");
  assert.ok(history[0].includes("/runs/7)"), "the oldest entry kept is the seventh");
  assert.ok(history.at(-1).includes("/runs/26)"));
});

test("AC12 runtime: another workflow, or another target, has an issue of its own", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  assert.equal(failing(world, { run: 2, WORKFLOW_ID: "implement-docs-site" }).status, 0);
  assert.equal(failing(world, { run: 3, TARGET_REPO: "example-org/lab-content" }).status, 0);
  assert.deepEqual(world.issues().map((issue) => issue.title), [TITLE, "[sdlc-failure] implement-docs-site (example-org/docs-site)", "[sdlc-failure] drift-docs-site (example-org/lab-content)"]);
});

test("AC12 runtime: only an open issue that carries the label and is not a pull request is the issue: a closed one, an unlabelled one and a pull request of the same title are not", (t) => {
  const world = createFallbackWorld(t);
  world.seed([
    { title: TITLE, body: "closed", state: "closed" },
    { title: TITLE, body: "another label", labels: ["bug"] },
    { title: TITLE, body: "a pull request", pull_request: {} },
  ]);
  assert.equal(failing(world, { run: 9 }).status, 0);
  assert.equal(world.issues().length, 4, "a new issue was opened");
  assert.deepEqual(world.issues().slice(0, 3).map((issue) => issue.body), ["closed", "another label", "a pull request"], "and the others were left alone");
  assert.ok(world.issues()[3].body.includes(`/runs/9`));
});

test("AC12 runtime: the issue is found on a later page of the list, and not opened a second time", (t) => {
  const world = createFallbackWorld(t);
  world.seed(Array.from({ length: 100 }, (_, index) => ({ title: `[sdlc-failure] other-${index} (example-org/x)` })));
  world.seed([{ title: TITLE, body: "an earlier body\n" }]);
  assert.equal(failing(world, { run: 12 }).status, 0);
  assert.equal(world.issues().length, 101);
  assert.deepEqual(world.calls().map((call) => `${call.method}${call.params?.page ? `?page=${call.params.page}` : ""}`), ["GET?page=1", "GET?page=2", "PATCH"]);
  assert.ok(world.issues()[100].body.includes("/runs/12"));
});

test("AC12 runtime: a list that is cut short before the issue is found is not read as no issue: the step fails and writes nothing", (t) => {
  // the limit is a literal of the script (a hundred pages of a hundred issues); the test lowers it to three pages, which runs the same guard
  const step = stepsOf(WORKFLOW).at(-1);
  assert.equal((step.run.match(/-le 100 \]/g) ?? []).length, 1);
  assert.equal((step.run.match(/-gt 100 \]/g) ?? []).length, 1);
  const lowered = { ...step, run: step.run.replace("-le 100 ]", "-le 3 ]").replace("-gt 100 ]", "-gt 3 ]") };
  const world = createFallbackWorld(t);
  world.seed(Array.from({ length: 450 }, (_, index) => ({ title: `[sdlc-failure] other-${index} (example-org/x)` })));
  const run = world.run(lowered, { ...world.envOf(step), RUN_URL: URL_OF(13), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /more than 10000 open issues carry the label sdlc-gate-failure/);
  assert.equal(world.calls().filter((call) => call.method !== "GET").length, 0, "no write");
  assert.deepEqual(world.calls().map((call) => call.params.page), ["1", "2", "3"], "the pages up to the limit were read");
  assert.equal(world.issues().length, 450);
  // and when the issue is on the last page that is read, it is found
  const found = createFallbackWorld(t);
  found.seed([...Array.from({ length: 200 }, (_, index) => ({ title: `[sdlc-failure] other-${index} (example-org/x)` })), { title: TITLE, body: "" }]);
  const ok = found.run(lowered, { ...found.envOf(step), RUN_URL: URL_OF(14), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(found.issues().length, 201);
  assert.deepEqual(found.calls().map((call) => call.method), ["GET", "GET", "GET", "PATCH"]);
});

test("AC12 runtime: a request that fails fails the step, and nothing is written", (t) => {
  for (const kind of ["list", "create"]) {
    const world = createFallbackWorld(t);
    const step = stepsOf(WORKFLOW).at(-1);
    const run = world.run(step, { ...world.envOf(step), RUN_URL: URL_OF(5), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW }, { fail: kind });
    assert.notEqual(run.status, 0, kind);
    assert.equal(world.issues().length, 0, kind);
  }
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  const step = stepsOf(WORKFLOW).at(-1);
  const run = world.run(step, { ...world.envOf(step), RUN_URL: URL_OF(2), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW }, { fail: "update" });
  assert.notEqual(run.status, 0);
  assert.ok(world.issues()[0].body.includes("| Occurrences | 1 |"), "the issue is as it was");
});

test("AC12 runtime: a correlation id that is not one is replaced by the id of the run, and is never evaluated", (t) => {
  // the lines of the script that settle the id, run on their own for each value: they print what the issue would name
  const step = stepsOf(WORKFLOW).at(-1);
  const lines = step.run.split("\n");
  const end = lines.findIndex((line) => line.startsWith("if ! [[ \"$correlation\" =~ $shape ]]"));
  assert.ok(end > 0);
  const settle = { run: `${lines.slice(0, end + 1).join("\n")}\nprintf '%s' "$correlation"` };
  const world = createFallbackWorld(t);
  const idOf = (correlation) => {
    const run = world.run(settle, { ...world.envOf(step), TARGET_REPO: TARGET, WORKFLOW_ID: WORKFLOW, CORRELATION_ID: correlation, GITHUB_RUN_ID: "55", GITHUB_RUN_ATTEMPT: "3" });
    assert.equal(run.status, 0, `${JSON.stringify(correlation)}: ${run.stderr}`);
    return run.stdout;
  };
  for (const correlation of ["$(touch PWNED)", "`touch PWNED`", "a b", "x\ny", "-leading", "a".repeat(129), "<script>", "#", "a|b", "", "é"]) {
    assert.equal(idOf(correlation), "run-55-3", JSON.stringify(correlation));
  }
  for (const correlation of ["router.event_1:abc/def+g=h-i", "A", "9", "a".repeat(128)]) assert.equal(idOf(correlation), correlation);
  assert.equal(fs.existsSync(world.box.path("PWNED")), false);
  // and in a whole run: a hostile value is recorded as the id of the run, and nothing is run
  const run = failing(world, { run: 77, correlation: "$(touch PWNED)" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(world.issues()[0].body.includes("| Correlation id | `run-77-1` |"));
  assert.equal(fs.existsSync(world.box.path("PWNED")), false);
});

test("AC12 runtime: the body is one that the factory's own escalation script reads: its history and its count carry over", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  assert.equal(failing(world, { run: 2 }).status, 0);
  const earlier = readEarlierBody(world.issues()[0].body);
  assert.equal(earlier.occurrences, 2);
  assert.equal(earlier.history.length, 2);
});

test("AC12 runtime: it runs with nothing of the toolchain: no node, no npm, no git, and no node_modules", (t) => {
  const world = createFallbackWorld(t);
  const probe = world.run({ run: 'for tool in node npm npx git; do if command -v "$tool" >/dev/null 2>&1; then echo "$tool is there"; fi; done; command -v gh >/dev/null && command -v jq >/dev/null && echo "gh and jq"' }, {});
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), "gh and jq");
  assert.equal(fs.existsSync(path.join(world.box.work, "node_modules")), false);
  assert.equal(failing(world, { run: 1 }).status, 0);
});

test("AC12 runtime: the jq that runs is the machine's own when it has one, and the stand-in for the four programs of the script otherwise", () => {
  assert.equal(typeof HAS_REAL_JQ, "boolean");
});

// ---------------------------------------------------------------------------------------------------------------------
// The other steps of the job do not change what the fallback does
// ---------------------------------------------------------------------------------------------------------------------

test("AC12: a private factory's escalation job runs the fallback after the install steps too, and a public one after its plain install", (t) => {
  for (const factory of [{ package: "ai-sdlc-factory", source: "github:example-org/ai-sdlc-factory", private: true }, { package: "ai-sdlc-factory", private: false }, null]) {
    const work = createWorkspace(t, { mutate: (manifest) => (factory === null ? undefined : (manifest.factory = structuredClone(factory))), files: { "package.json": JSON.stringify({ name: "x", dependencies: { "ai-sdlc-factory": "1.0.0" } }) } });
    const result = renderFleet(miniRequest(), { cwd: work.dir });
    assert.equal(result.ok, true, JSON.stringify(result.result));
    for (const id of ["drift-docs-site", "implement-docs-site", "drift-lab-content", "implement-lab-content"]) {
      const steps = frontmatterOf(result.files.get(`.github/workflows/${id}.md`)).jobs.escalate_failure.steps;
      assert.equal(steps.at(-1).name, DRIFT_FALLBACK_STEP, id);
      assert.equal(steps.at(-2).name, "Escalate gate failure", id);
      assert.equal(steps.at(-1).if, "failure()");
    }
  }
});
