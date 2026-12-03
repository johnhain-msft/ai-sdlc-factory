// SPEC-07 AC13: each of the two custom jobs of a cascade workflow ends with a zero-install fallback. `finalize_poll_state` and `escalate_failure` record the state of the sync and the
// failure with a script of the factory, after a checkout and an install of the factory; when one of those fails the failure was not recorded, and the `[sdlc-failure]` issue is the one
// thing that would have told a person. The step that ends the job runs after any failure (a dry run excepted), needs only `gh` and `jq`, and opens the issue of the workflow for its
// downstream repository, or updates the one that exists. It never touches the sync state. The bash of the step runs here for real, with no node_modules, against a fake `gh api`.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CASCADE_FALLBACK_SCRIPT, CASCADE_FALLBACK_STEP } from "../../src/lib/failure-fallback.mjs";
import { checkRendered, renderFleet } from "../../src/reconcile.mjs";
import { CENTRAL, createFallbackWorld } from "../helpers/fallback-world.mjs";
import { presetManifest } from "../helpers/preset.mjs";
import { frontmatterOf } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest as miniRequest } from "../helpers/mini-fleet.mjs";
import { PRESET_ROOT, readWorkflow, referenceRequest } from "../s1/helpers/fixtures.mjs";

const STATE_WRITE_PHRASES = ["gh variable", "gh secret", "actions/variables"];
const preset = presetManifest();
const EDGES = preset.dependencyEdges.map((edge) => ({ edge, id: `cascade-${edge.mode === "mechanical" ? "mechanical" : "ai"}-${edge.edgeId}` }));
const ENV_KEYS = ["GH_TOKEN", "WORKFLOW_ID", "DOWNSTREAM_REPO", "UPSTREAM_SHA", "CORRELATION_ID", "RUN_URL"];
const JOBS = ["finalize_poll_state", "escalate_failure"];
const jobOf = (id, name) => readWorkflow(`${id}.md`).frontmatter.jobs[name];
const SHA = "0123456789abcdef0123456789abcdef01234567";

// ---------------------------------------------------------------------------------------------------------------------
// What is rendered
// ---------------------------------------------------------------------------------------------------------------------

test("AC13: both custom jobs of every cascade workflow of the preset end with the zero-install fallback, mechanical and AI alike", () => {
  assert.ok(EDGES.length >= 6);
  assert.ok(EDGES.some(({ edge }) => edge.mode === "mechanical") && EDGES.some(({ edge }) => edge.mode === "ai-adaptation"));
  for (const { edge, id } of EDGES) {
    for (const name of JOBS) {
      const steps = jobOf(id, name).steps;
      const fallback = steps.at(-1);
      const label = `${id} ${name}`;
      assert.equal(fallback.name, "Record cascade failure (zero-install fallback)", label);
      assert.equal(fallback.if, "failure() && inputs.dry_run != 'true'", label);
      assert.deepEqual(Object.keys(fallback).sort(), ["env", "if", "name", "run"], label);
      assert.deepEqual(Object.keys(fallback.env).sort(), [...ENV_KEYS].sort(), label);
      assert.deepEqual(fallback.env, {
        GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
        WORKFLOW_ID: id,
        DOWNSTREAM_REPO: edge.downstreamRepo,
        UPSTREAM_SHA: "${{ inputs.upstream_sha }}",
        CORRELATION_ID: "${{ inputs.correlation_id }}",
        RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
      }, label);
      assert.equal(fallback.run, CASCADE_FALLBACK_SCRIPT, label);
      assert.equal(steps.filter((step) => step.name === CASCADE_FALLBACK_STEP).length, 1, `${label}: once`);
    }
    assert.deepEqual(jobOf(id, "finalize_poll_state").steps.at(-1), jobOf(id, "escalate_failure").steps.at(-1), `${id}: the same step in both jobs`);
  }
});

test("AC13: the steps before the fallback are the steps that were there: the prelude and the factory's own script", () => {
  for (const { id } of EDGES) {
    const finalize = jobOf(id, "finalize_poll_state").steps;
    assert.equal(finalize.length, 8, id);
    assert.equal(finalize[6].name, "Update the poll state", id);
    assert.ok(finalize[6].run.includes("update-poll-state.mjs"), id);
    const escalate = jobOf(id, "escalate_failure").steps;
    assert.equal(escalate.length, 6, id);
    assert.equal(escalate[4].name, "Record the failure", id);
    assert.ok(escalate[4].run.includes("--record-failure"), id);
    assert.equal(escalate[0].id, "app_token", id);
    assert.equal(finalize[0].id, "app_token", id);
  }
});

test("AC13: the jobs around the fallback are the ones that they were: needs, guards, permissions and detection gate", () => {
  for (const { id } of EDGES) {
    const finalize = jobOf(id, "finalize_poll_state");
    assert.equal(finalize.if, "success() && inputs.dry_run != 'true'", id);
    assert.deepEqual(finalize.needs, ["agent", "detection", "safe_outputs"]);
    assert.deepEqual(finalize.permissions, { issues: "write" });
    assert.equal("detection-gate" in finalize, false);
    const escalate = jobOf(id, "escalate_failure");
    assert.equal(escalate.if, "failure() && inputs.dry_run != 'true'", id);
    assert.equal(escalate["detection-gate"], "status-only");
    assert.deepEqual(escalate.permissions, { issues: "write" });
  }
});

test("AC13: the script needs no installed package, touches no sync state, and names neither the factory's script nor a variable, a secret or the App token", () => {
  const text = CASCADE_FALLBACK_SCRIPT;
  assert.equal(/\bnode\b|\bnpm\b|\bnpx\b|node_modules|\bgit\b|curl|wget|update-poll-state|--record-failure/.test(text), false);
  for (const phrase of STATE_WRITE_PHRASES) assert.equal(text.includes(phrase), false, phrase);
  assert.equal(/SDLC_SYNC_STATE|GH_AW_|app_token|ISSUES_TOKEN|--input/.test(text), false);
  assert.ok(/\bgh api\b/.test(text) && /\bjq\b/.test(text));
  for (const call of text.match(/gh api [^\n]*/g)) assert.ok(/^gh api (?:"repos\/\$\{GITHUB_REPOSITORY\}\/issues[^"]*"|-X (?:PATCH|POST) "repos\/\$\{GITHUB_REPOSITORY\}\/issues[^"]*")/.test(call), `a request of the fallback: ${call}`);
  assert.equal(text.includes("${{"), false, "no expression in the script");
  assert.match(text, /^set -euo pipefail\n/);
});

test("AC13: the fresh render is the committed one, passes checkRendered, and the fallback does not make a job count as writing the poll state", (t) => {
  const result = renderFleet(referenceRequest(), { cwd: PRESET_ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  for (const { id } of EDGES) {
    for (const name of JOBS) assert.deepEqual(frontmatterOf(result.files.get(`.github/workflows/${id}.md`)).jobs[name], jobOf(id, name), `${id} ${name}`);
  }
  const work = createWorkspace(t);
  const mini = renderFleet(miniRequest(), { cwd: work.dir });
  assert.equal(mini.ok, true, JSON.stringify(mini.result));
  assert.deepEqual(checkRendered(mini.files, miniRequest(), miniManifest()).filter((entry) => !entry.valid), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The step, run for real
// ---------------------------------------------------------------------------------------------------------------------

const AI = EDGES.find(({ edge }) => edge.mode === "ai-adaptation");
const MECHANICAL = EDGES.find(({ edge }) => edge.mode === "mechanical");
const titleOf = ({ edge, id }) => `[sdlc-failure] ${id} (${edge.downstreamRepo})`;
const urlOf = (run) => `https://github.com/${CENTRAL}/actions/runs/${run}`;

/** The fallback step of a job of a cascade workflow, run in a world as the runner would run it after the failure of the run `run`. */
function failing(world, { spec = AI, job = "escalate_failure", run = 2001, attempt = 1, correlation = "router-event-1", sha = SHA, fail } = {}) {
  const step = jobOf(spec.id, job).steps.at(-1);
  const env = { ...world.envOf(step, { correlation_id: correlation, upstream_sha: sha }), GITHUB_RUN_ID: String(run), GITHUB_RUN_ATTEMPT: String(attempt), RUN_URL: urlOf(run) };
  return world.run(step, env, { fail });
}

test("AC13 runtime: the first failure opens the issue of the workflow for its downstream repository: the title, the label, the marker, the revision, the run and the router's id", (t) => {
  const world = createFallbackWorld(t);
  const run = failing(world);
  assert.equal(run.status, 0, run.stderr);
  const [issue, ...others] = world.issues();
  assert.equal(others.length, 0);
  assert.equal(issue.title, titleOf(AI));
  assert.match(issue.title, /^\[sdlc-failure\] cascade-ai-[a-z-]+ \(example-org\/hub\)$/);
  assert.deepEqual(issue.labels, [{ name: "sdlc-gate-failure" }]);
  assert.equal(issue.body.split("\n")[0], `<!-- sdlc-failure:v1 workflow=${AI.id} subject=${AI.edge.downstreamRepo} -->`);
  assert.ok(issue.body.includes(`| Workflow | \`${AI.id}\` |`));
  assert.ok(issue.body.includes(`| Downstream repository | \`${AI.edge.downstreamRepo}\` |`));
  assert.ok(issue.body.includes(`| Upstream revision | \`${SHA}\` |`));
  assert.ok(issue.body.includes(`| Run | ${urlOf(2001)} |`));
  assert.ok(issue.body.includes("| Correlation id | `router-event-1` |"));
  assert.ok(issue.body.includes("| Occurrences | 1 |"));
  assert.deepEqual(world.calls().map((call) => `${call.method} ${call.path}`), [`GET repos/${CENTRAL}/issues`, `POST repos/${CENTRAL}/issues`]);
  assert.deepEqual(world.calls()[0].params, { state: "open", labels: "sdlc-gate-failure", per_page: "100", page: "1" });
  assert.ok(world.calls().every((call) => call.token === "ghs_fixturejobtoken"), "the token of the job, and no other");
});

test("AC13 runtime: another failure of the same workflow for the same downstream repository updates the issue: one issue after two failures, in either job", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { job: "escalate_failure", run: 2001 }).status, 0);
  const second = failing(world, { job: "finalize_poll_state", run: 2002, correlation: "router-event-2", sha: "f".repeat(40) });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(world.issues().length, 1);
  const [issue] = world.issues();
  assert.deepEqual(world.calls().map((call) => call.method), ["GET", "POST", "GET", "PATCH"]);
  assert.ok(issue.body.includes("| Occurrences | 2 |"));
  assert.ok(issue.body.includes(`| Upstream revision | \`${"f".repeat(40)}\` |`));
  const history = issue.body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(history.length, 2);
  assert.ok(history[0].includes(urlOf(2001)) && history[0].includes(`upstream revision: \`${SHA}\``));
  assert.ok(history[1].includes(urlOf(2002)) && history[1].includes("router-event-2"));
});

test("AC13 runtime: a run that the issue already names is not recorded again, so that the two jobs of a run, or a script that reported the failure itself, write it once", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { job: "escalate_failure", run: 2001 }).status, 0);
  const again = failing(world, { job: "finalize_poll_state", run: 2001 });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`this run is already recorded in issue ${"#"}1`));
  assert.deepEqual(world.calls().map((call) => call.method), ["GET", "POST", "GET"], "no write the second time");
  assert.ok(world.issues()[0].body.includes("| Occurrences | 1 |"));

  // the factory's own script writes the table of its issue, naming the run, and fails its step: the fallback leaves that issue as it is
  const reported = createFallbackWorld(t);
  const body = ["<!-- sdlc-failure:v1 workflow=x subject=y -->", "| Workflow | `x` |", `| Run | ${urlOf(3001)} |`, "| Reason | `no open pull request records the revision` |", ""].join("\n");
  reported.seed([{ title: titleOf(AI), body }]);
  assert.equal(failing(reported, { run: 3001 }).status, 0);
  assert.equal(reported.issues()[0].body, body);
  assert.deepEqual(reported.calls().map((call) => call.method), ["GET"]);
  // another run of the same issue is recorded
  assert.equal(failing(reported, { run: 3002 }).status, 0);
  assert.ok(reported.issues()[0].body.includes(urlOf(3002)));
  assert.deepEqual(reported.calls().map((call) => call.method), ["GET", "GET", "PATCH"]);
});

test("AC13 runtime: the issue of another workflow or of another downstream repository is another issue, and a mechanical edge has its own", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { spec: AI, run: 1 }).status, 0);
  assert.equal(failing(world, { spec: MECHANICAL, run: 2 }).status, 0);
  const other = EDGES.find(({ id }) => id !== AI.id && id !== MECHANICAL.id && id.startsWith("cascade-ai-"));
  assert.equal(failing(world, { spec: other, run: 3 }).status, 0);
  assert.deepEqual(world.issues().map((issue) => issue.title), [titleOf(AI), titleOf(MECHANICAL), titleOf(other)]);
  assert.equal(world.issues().length, 3);
});

test("AC13 runtime: a revision that is not 40 lower-case hexadecimal characters is not recorded, and a correlation id that is not one is replaced by the id of the run", (t) => {
  const world = createFallbackWorld(t);
  for (const [index, sha] of ["", "ABC", SHA.toUpperCase(), `${SHA}0`, "$(touch PWNED)", "`touch PWNED`"].entries()) {
    const run = failing(world, { run: 100 + index, sha, correlation: "$(touch PWNED)" });
    assert.equal(run.status, 0, `${JSON.stringify(sha)}: ${run.stderr}`);
    assert.ok(world.issues()[0].body.includes("| Upstream revision | not determined |"), JSON.stringify(sha));
    assert.ok(world.issues()[0].body.includes(`| Correlation id | \`run-${100 + index}-1\` |`), JSON.stringify(sha));
  }
  assert.equal(fs.existsSync(world.box.path("PWNED")), false);
  const ok = failing(world, { run: 900, attempt: 4, sha: SHA, correlation: "" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(world.issues()[0].body.includes("| Correlation id | `run-900-4` |"));
  assert.ok(world.issues()[0].body.includes(`| Upstream revision | \`${SHA}\` |`));
});

test("AC13 runtime: the issue is found on a later page, and only an open labelled issue that is not a pull request is the issue", (t) => {
  const world = createFallbackWorld(t);
  world.seed([
    { title: titleOf(AI), body: "closed", state: "closed" },
    { title: titleOf(AI), body: "another label", labels: ["bug"] },
    { title: titleOf(AI), body: "a pull request", pull_request: {} },
    ...Array.from({ length: 100 }, (_, index) => ({ title: `[sdlc-failure] other-${index} (example-org/x)` })),
    { title: titleOf(AI), body: "the one" },
  ]);
  assert.equal(failing(world, { run: 12 }).status, 0);
  assert.deepEqual(world.calls().map((call) => `${call.method}${call.params?.page ? `?page=${call.params.page}` : ""}`), ["GET?page=1", "GET?page=2", "PATCH"]);
  assert.deepEqual(world.issues().map((issue) => issue.body).slice(0, 3), ["closed", "another label", "a pull request"]);
  assert.ok(world.issues().at(-1).body.includes(urlOf(12)));
});

test("AC13 runtime: a request that fails fails the step, and nothing is written", (t) => {
  for (const kind of ["list", "create"]) {
    const world = createFallbackWorld(t);
    assert.notEqual(failing(world, { fail: kind }).status, 0, kind);
    assert.equal(world.issues().length, 0, kind);
  }
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  assert.notEqual(failing(world, { run: 2, fail: "update" }).status, 0);
  assert.ok(world.issues()[0].body.includes("| Occurrences | 1 |"));
});

test("AC13 runtime: it writes the issue and nothing else: no variable, no secret, and not one request outside the issues of the repository of the workflow", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  assert.equal(failing(world, { run: 2 }).status, 0);
  for (const call of world.calls()) assert.match(call.path, new RegExp(`^repos/${CENTRAL}/issues(?:/\\d+)?$`), `${call.method} ${call.path}`);
  assert.equal(world.calls().every((call) => !/variables|secrets|actions/.test(call.path)), true);
});

test("AC13: the fallback ends both jobs of a cascade workflow, whatever the factory block", (t) => {
  for (const factory of [{ package: "ai-sdlc-factory", source: "github:example-org/ai-sdlc-factory", private: true }, { package: "ai-sdlc-factory", private: false }, null]) {
    const work = createWorkspace(t, { mutate: (manifest) => (factory === null ? undefined : (manifest.factory = structuredClone(factory))), files: { "package.json": JSON.stringify({ name: "x", dependencies: { "ai-sdlc-factory": "1.0.0" } }) } });
    const result = renderFleet(miniRequest(), { cwd: work.dir });
    assert.equal(result.ok, true, JSON.stringify(result.result));
    for (const id of ["cascade-mechanical-docs-to-hub", "cascade-ai-lab-to-hub"]) {
      for (const name of JOBS) {
        const steps = frontmatterOf(result.files.get(`.github/workflows/${id}.md`)).jobs[name].steps;
        assert.equal(steps.at(-1).name, CASCADE_FALLBACK_STEP, `${id} ${name}`);
        assert.equal(steps.at(-1).if, "failure() && inputs.dry_run != 'true'");
      }
    }
  }
});
