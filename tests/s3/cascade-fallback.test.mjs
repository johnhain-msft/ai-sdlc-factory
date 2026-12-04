// SPEC-07 AC13: each of the two custom jobs of a cascade workflow ends with a zero-install fallback. `finalize_poll_state` and `escalate_failure` record the state of the sync and the
// failure with a script of the factory, after a checkout and an install of the factory; when one of those fails the failure was not recorded, and the `[sdlc-failure]` issue is the one
// thing that would have told a person. The step that ends the job runs after any failure (a dry run excepted), needs only `gh` and `jq`, and opens the issue of the workflow for its
// downstream repository, or updates the one that exists. It never touches the sync state. The bash of the step runs here for real, with no node_modules, against a fake `gh api`.
// The issue is shared with the script of the factory, which writes the body of the issue that it opens and records every later failure of it as a comment (the state that these tests
// start from is made by that script's own upsert): the step does not record a run that the script recorded, in the body or in a comment, and does not rewrite a body that it did not write.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CASCADE_FALLBACK_SCRIPT, CASCADE_FALLBACK_STEP } from "../../src/lib/failure-fallback.mjs";
import { checkRendered, renderFleet } from "../../src/reconcile.mjs";
import { composeFailureBody, composeFailureComment, failureTitle, upsertFailureIssue } from "../../src/routing/failure-issue.mjs";
import { createRestClient } from "../../src/routing/rest.mjs";
import { CENTRAL, createFallbackWorld } from "../helpers/fallback-world.mjs";
import { presetManifest } from "../helpers/preset.mjs";
import { frontmatterOf } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest as miniRequest } from "../helpers/mini-fleet.mjs";
import { createClock } from "../s2/helpers/stub-server.mjs";
import { PRESET_ROOT, readWorkflow, referenceRequest } from "../s1/helpers/fixtures.mjs";
import { NOW, TOKENS } from "./helpers/fixtures.mjs";
import { createGitHubStub } from "./helpers/github-stub.mjs";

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

/**
 * What the factory's own script leaves on the central repository when it records a failure of `spec` in each of `runs`, in turn: its real upsert, through its real REST client,
 * against the stub of the REST API (`existing` are the issues that are open before the first of them). The first failure of a title opens the issue, with the body that the script
 * writes, and every later one is a comment, so that the state is the one that the script makes and not one that a test imagines. The result is in the form that `seed` takes:
 * every issue that exists afterwards, with the comments that it carries, oldest first.
 */
async function factoryRecords(spec, runs, existing = []) {
  const stub = createGitHubStub({
    central: CENTRAL,
    acceptTokens: [TOKENS.issues],
    repos: {},
    issues: existing.map((issue) => ({ number: issue.number, title: issue.title, body: issue.body, state: issue.state, labels: issue.labels.map((label) => label.name), html_url: `https://github.com/${CENTRAL}/issues/${issue.number}` })),
  });
  const clock = createClock(NOW);
  const client = createRestClient({ baseUrl: "https://api.github.com", token: TOKENS.issues, fetch: stub.fetch, sleep: clock.sleep, now: clock.now });
  for (const run of runs) {
    const input = {
      workflowId: spec.id,
      subject: spec.edge.downstreamRepo,
      correlationId: `router-${run}`,
      targetSha: SHA,
      reason: `no open pull request of ${spec.edge.downstreamRepo} on its branch records ${SHA} in its provenance file (failure 1 of 2 for ${SHA})`,
      runUrl: urlOf(run),
      nowIso: new Date(NOW).toISOString(),
    };
    await upsertFailureIssue({ client, central: CENTRAL, title: failureTitle(spec.id, spec.edge.downstreamRepo), body: composeFailureBody(input), comment: composeFailureComment(input) });
  }
  return stub.issues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body,
    labels: issue.labels,
    comments: stub.world.comments.filter((comment) => comment.issue === issue.number).map((comment) => comment.body),
  }));
}

/** The requests of a world, as `<method> <path>`. */
const requestsOf = (world) => world.calls().map((call) => `${call.method} ${call.path}`);
/** The requests of a world with the page of each list that was read: `GET issues p2`, `POST issues/100/comments`. */
const pagesOf = (world) => world.calls().map((call) => `${call.method} ${call.path.replace(`repos/${CENTRAL}/`, "")}${call.params?.page ? ` p${call.params.page}` : ""}`);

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
  // the issue is the fallback's own (it opened it): it reads the comments of the issue, to see whether the run is named there, and then edits the body
  assert.deepEqual(requestsOf(world), [
    `GET repos/${CENTRAL}/issues`,
    `POST repos/${CENTRAL}/issues`,
    `GET repos/${CENTRAL}/issues`,
    `GET repos/${CENTRAL}/issues/${issue.number}/comments`,
    `PATCH repos/${CENTRAL}/issues/${issue.number}`,
  ]);
  assert.deepEqual(world.comments(), [], "no comment: the body of its own issue is what it edits");
  assert.ok(issue.body.includes("| Occurrences | 2 |"));
  assert.ok(issue.body.includes(`| Upstream revision | \`${"f".repeat(40)}\` |`));
  const history = issue.body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(history.length, 2);
  assert.ok(history[0].includes(urlOf(2001)) && history[0].includes(`upstream revision: \`${SHA}\``));
  assert.ok(history[1].includes(urlOf(2002)) && history[1].includes("router-event-2"));
});

test("AC13 runtime: a run that the issue already names is not recorded again, so that the two jobs of a run, or a script that reported the failure itself, write it once", async (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { job: "escalate_failure", run: 2001 }).status, 0);
  const again = failing(world, { job: "finalize_poll_state", run: 2001 });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`this run is already recorded in issue ${"#"}1`));
  assert.deepEqual(world.calls().map((call) => call.method), ["GET", "POST", "GET"], "no write the second time");
  assert.ok(world.issues()[0].body.includes("| Occurrences | 1 |"));

  // the factory's own script opens the issue, with the table of the run in its body, and fails its step: the fallback leaves that issue as it is
  const reported = createFallbackWorld(t);
  const [written] = await factoryRecords(AI, [3001]);
  reported.seed([written]);
  assert.equal(failing(reported, { run: 3001 }).status, 0);
  assert.equal(reported.issues()[0].body, written.body);
  assert.deepEqual(reported.calls().map((call) => call.method), ["GET"]);
  // another run is another failure. The script records one on an issue that exists by a comment, and leaves the body that it wrote alone; the step does the same (it is not its own
  // issue to rewrite), and the run that it records is named in the comment
  assert.equal(failing(reported, { run: 3002 }).status, 0);
  assert.equal(reported.issues()[0].body, written.body, "the body that the script of the factory wrote is not rewritten");
  assert.deepEqual(reported.comments().map((comment) => comment.body.includes(`| Run | ${urlOf(3002)} |`)), [true]);
  assert.deepEqual(requestsOf(reported), [`GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues/${written.number}/comments`, `POST repos/${CENTRAL}/issues/${written.number}/comments`]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The issue is shared with the factory's own script
//
// The script opens the issue with the table of the run in its BODY, and records every later failure of it by a COMMENT, leaving the body as it wrote it (SPEC-03 AC51). The step
// runs after a failure of the job, and the script itself may have recorded the failure of the run before it failed its step: it reports a failure that it has recorded and exits 1.
// ---------------------------------------------------------------------------------------------------------------------

const SHA2 = "f".repeat(40);

test("AC13 runtime: a failure that the factory's script recorded by a comment is not recorded again, in either job of either kind of edge: the issue is left as the script left it", async (t) => {
  // the production trigger: an edge whose pull request cannot be verified on two dispatches of the router in a row, while the issue of the first is open. The script of the first run
  // opened the issue, the script of the second found it, added a comment, and failed its step with the exit code that reports a recorded failure; the step runs after it
  for (const [spec, job] of [[AI, "finalize_poll_state"], [AI, "escalate_failure"], [MECHANICAL, "finalize_poll_state"]]) {
    const label = `${spec.id} ${job}`;
    const world = createFallbackWorld(t);
    const [issue] = await factoryRecords(spec, [1000, 2001]);
    assert.equal(issue.comments.length, 1, `${label}: the script opened the issue once, and commented once`);
    assert.ok(issue.body.includes(urlOf(1000)) && !issue.body.includes(urlOf(2001)), `${label}: the body names the run that opened the issue, and the comment the other`);
    world.seed([issue]);
    const run = failing(world, { spec, job, run: 2001 });
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    assert.match(run.stdout, new RegExp(`this run is already recorded in issue #${issue.number}`), label);
    assert.deepEqual(requestsOf(world), [`GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues/${issue.number}/comments`], `${label}: it reads, and writes nothing`);
    assert.equal(world.issues()[0].body, issue.body, `${label}: the body is the one that the script wrote, with the reason of the first failure`);
    assert.deepEqual(world.comments().map((comment) => comment.body), issue.comments, label);
  }
});

test("AC13 runtime: a failure that the factory's script did not record, on the issue that it opened, is a comment: the body stays as the script wrote it", async (t) => {
  // the install of the factory failed, so its script did not run, and nothing in the issue names the run
  const [issue] = await factoryRecords(AI, [1000]);
  const [other] = await factoryRecords(AI, [1000, 4000]);
  const rows = (text) => text.split("\n").filter((line) => /^\| [A-Z]/.test(line)).map((line) => line.split("|")[1].trim());
  for (const job of JOBS) {
    const world = createFallbackWorld(t);
    world.seed([issue]);
    const run = failing(world, { job, run: 2001, correlation: "router-event-2", sha: SHA2 });
    assert.equal(run.status, 0, `${job}: ${run.stderr}`);
    assert.match(run.stdout, new RegExp(`commented on issue #${issue.number}`), job);
    assert.deepEqual(requestsOf(world), [`GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues/${issue.number}/comments`, `POST repos/${CENTRAL}/issues/${issue.number}/comments`], job);
    assert.equal(world.issues().length, 1, `${job}: no second issue`);
    assert.equal(world.issues()[0].body, issue.body, `${job}: the body is not rewritten`);
    assert.ok(world.issues()[0].body.includes("(failure 1 of 2 for"), `${job}: the reason of the first failure is in it still`);
    const [comment, ...more] = world.comments(issue.number);
    assert.equal(more.length, 0, job);
    for (const text of [`| Workflow | \`${AI.id}\` |`, `| Subject | \`${AI.edge.downstreamRepo}\` |`, "| Correlation id | `router-event-2` |", `| Target | \`${SHA2}\` |`, `| Run | ${urlOf(2001)} |`, "zero-install fallback"]) {
      assert.ok(comment.body.includes(text), `${job}: ${text}`);
    }
    assert.equal(comment.body.includes("Occurrences"), false, `${job}: a comment does not count`);
    assert.deepEqual(rows(comment.body), rows(other.comments[0]), `${job}: the rows are those of the comment that the script of the factory adds, so that the issue reads as one thread`);
  }
});

test("AC13 runtime: the comment of the step is the record of its run: the same run is not recorded twice, another run is, and the body stays as it was", async (t) => {
  const world = createFallbackWorld(t);
  const [issue] = await factoryRecords(AI, [1000]);
  world.seed([issue]);
  assert.equal(failing(world, { job: "escalate_failure", run: 2001 }).status, 0);
  assert.equal(world.comments().length, 1);
  // the same run, from its other job or from another attempt
  const again = failing(world, { job: "finalize_poll_state", run: 2001, attempt: 2 });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`this run is already recorded in issue #${issue.number}`));
  assert.equal(world.comments().length, 1, "the run is recorded once");
  assert.equal(failing(world, { run: 2002, correlation: "router-event-3" }).status, 0);
  assert.equal(world.comments().length, 2);
  assert.ok(world.comments()[1].body.includes(`| Run | ${urlOf(2002)} |`) && world.comments()[1].body.includes("router-event-3"));
  assert.equal(world.issues().length, 1);
  assert.equal(world.issues()[0].body, issue.body);
});

test("AC13 runtime: the issue that the fallback opened is its own to edit only while nothing else has been written to it: a failure that the factory's script recorded on it by a comment is left alone, and after that comment the step adds comments of its own", async (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1000 }).status, 0, "the install failed: the step opened the issue");
  const opened = world.issues()[0];
  // the next run installs, its script finds the issue and comments on it (it does not write the body of an issue that exists), and it fails its step
  const [commented] = await factoryRecords(AI, [2001], world.issues());
  assert.equal(commented.body, opened.body, "the script leaves the body that it found");
  assert.equal(commented.comments.length, 1);
  world.comment(commented.number, commented.comments[0]);
  const before = requestsOf(world).length;
  const left = failing(world, { run: 2001 });
  assert.equal(left.status, 0, left.stderr);
  assert.match(left.stdout, new RegExp(`this run is already recorded in issue ${"#"}${opened.number}`));
  assert.deepEqual(requestsOf(world).slice(before), [`GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues/${opened.number}/comments`]);
  assert.equal(world.issues()[0].body, opened.body, "its own body is not rewritten for a run that the script recorded");
  // a run that nothing recorded: the script has recorded a failure that the count in the body does not hold, so an edit of the body would write a count that is not the count of
  // the issue (here one failure less than the issue records), and the step does what the script does: it adds a comment
  const added = failing(world, { run: 3001, correlation: "router-event-3" });
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, new RegExp(`commented on issue ${"#"}${opened.number}`));
  assert.deepEqual(requestsOf(world).slice(before + 2), [`GET repos/${CENTRAL}/issues`, `GET repos/${CENTRAL}/issues/${opened.number}/comments`, `POST repos/${CENTRAL}/issues/${opened.number}/comments`]);
  assert.equal(world.issues()[0].body, opened.body, "the body is the one that the step wrote when it opened the issue");
  assert.deepEqual(world.comments().map((comment) => /\| Run \| \S+\/runs\/(\d+) \|/.exec(comment.body)[1]), ["2001", "3001"], "the thread records every failure after the first, in order");
});

test("AC13 runtime: a comment of a person on the issue that the step opened ends the edits of its body too: the next failure is a comment", (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1000 }).status, 0);
  const opened = world.issues()[0];
  world.comment(opened.number, "looking into the install of the factory");
  const run = failing(world, { run: 2001 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /commented on issue #/);
  assert.equal(world.calls().filter((call) => call.method === "PATCH").length, 0, "no edit of the body");
  assert.equal(world.issues()[0].body, opened.body);
  assert.deepEqual(world.comments().map((comment) => comment.body.includes(`| Run | ${urlOf(2001)} |`)), [false, true]);
});

test("AC13 runtime: a run is named by its whole number: an issue that names the runs 20011 and 20012 does not name the run 2001", async (t) => {
  const world = createFallbackWorld(t);
  const [issue] = await factoryRecords(AI, [20011, 20012]);
  assert.ok(issue.body.includes(urlOf(20011)) && issue.comments[0].includes(urlOf(20012)));
  world.seed([issue]);
  // the number of the run is the start of the numbers that the body and the comment name: neither is this run, which is recorded
  const run = failing(world, { run: 2001 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /commented on issue #/);
  assert.equal(world.comments().length, 2);
  assert.ok(world.comments()[1].body.includes(`| Run | ${urlOf(2001)} |`));
  // and the runs that the issue names are found, whichever place names them
  for (const named of [20011, 20012, 2001]) {
    const again = failing(world, { run: named });
    assert.equal(again.status, 0, `${named}: ${again.stderr}`);
    assert.match(again.stdout, /this run is already recorded in issue #/, String(named));
  }
  assert.equal(world.comments().length, 2, "none of them was recorded again");
});

test("AC13 runtime: the comments of the issue are read to their end: a run that a comment on the second page names is found, and one that none names is recorded", async (t) => {
  const [issue] = await factoryRecords(AI, [1000, 2001]);
  const crowded = { ...issue, comments: [...Array.from({ length: 100 }, (_, index) => `a comment of someone else, number ${index}`), ...issue.comments] };
  const found = createFallbackWorld(t);
  found.seed([crowded]);
  assert.equal(failing(found, { run: 2001 }).status, 0);
  assert.deepEqual(pagesOf(found), ["GET issues p1", `GET issues/${issue.number}/comments p1`, `GET issues/${issue.number}/comments p2`]);
  assert.equal(found.comments().length, 101, "the run was found, and nothing was written");
  const absent = createFallbackWorld(t);
  absent.seed([crowded]);
  assert.equal(failing(absent, { run: 2002 }).status, 0);
  assert.deepEqual(pagesOf(absent), ["GET issues p1", `GET issues/${issue.number}/comments p1`, `GET issues/${issue.number}/comments p2`, `POST issues/${issue.number}/comments`]);
  assert.equal(absent.comments().length, 102);
  assert.ok(absent.comments().at(-1).body.includes(urlOf(2002)));
});

test("AC13 runtime: exactly one full page of comments ends on an empty page, and the next run is recorded once without changing the existing thread", async (t) => {
  // An open failure issue has exactly 100 human comments when an install fails. The empty page after them is a real REST pagination boundary, not a missing issue.
  const [issue] = await factoryRecords(AI, [1000]);
  const comments = Array.from({ length: 100 }, (_, index) => `Investigation note ${index + 1}: checking the factory install.`);
  const world = createFallbackWorld(t);
  world.seed([{ ...issue, comments }]);
  const before = world.comments();
  const run = failing(world, { job: "finalize_poll_state", run: 2001 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(world.issues().length, 1);
  assert.equal(world.issues()[0].body, issue.body, "the first failure and its reason survive");
  assert.deepEqual(world.comments().slice(0, 100), before, "the existing thread survives byte for byte");
  assert.equal(world.comments().length, 101);
  assert.ok(world.comments()[100].body.includes(`| Run | ${urlOf(2001)} |`));
  assert.deepEqual(pagesOf(world), ["GET issues p1", `GET issues/${issue.number}/comments p1`, `GET issues/${issue.number}/comments p2`, `POST issues/${issue.number}/comments`]);

  const recorded = world.comments();
  const again = failing(world, { job: "escalate_failure", run: 2001, attempt: 2 });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(world.comments(), recorded, "the record on the formerly empty page prevents a second write");
  assert.equal(world.issues()[0].body, issue.body);
  assert.deepEqual(pagesOf(world).slice(4), ["GET issues p1", `GET issues/${issue.number}/comments p1`, `GET issues/${issue.number}/comments p2`]);
});

test("AC13 runtime: a 403 after a readable first comments page fails closed without rewriting the issue or appending a duplicate record", async (t) => {
  // The token loses access, or GitHub refuses a later request. The script must not treat a partially read thread as proof that the run was not already recorded.
  const [issue] = await factoryRecords(AI, [1000, 2001]);
  const comments = [...Array.from({ length: 100 }, (_, index) => `Investigation note ${index + 1}.`), ...issue.comments];
  const world = createFallbackWorld(t);
  world.seed([{ ...issue, comments }]);
  const beforeIssues = world.issues();
  const beforeComments = world.comments();
  const run = failing(world, { run: 2001, fail: "comments:2" });
  assert.notEqual(run.status, 0, "an unread second page cannot be treated as an empty page");
  assert.match(run.stderr, /HTTP 403/);
  assert.deepEqual(world.issues(), beforeIssues);
  assert.deepEqual(world.comments(), beforeComments, "the run already exists on the unread page and must not be recorded again");
  assert.deepEqual(pagesOf(world), ["GET issues p1", `GET issues/${issue.number}/comments p1`, `GET issues/${issue.number}/comments p2`]);
  assert.equal(world.calls().some((call) => call.method !== "GET"), false, "no write follows a partial read");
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
  const found = world.issues().at(-1);
  assert.deepEqual(pagesOf(world), ["GET issues p1", "GET issues p2", `GET issues/${found.number}/comments p1`, `POST issues/${found.number}/comments`], "the comment is on the issue that was found, and on none of the others");
  assert.deepEqual(world.issues().map((issue) => issue.body).slice(0, 3), ["closed", "another label", "a pull request"]);
  assert.equal(found.body, "the one", "a body that the step did not write is not rewritten");
  assert.ok(world.comments(found.number)[0].body.includes(urlOf(12)));
  assert.equal(world.comments().length, 1);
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

test("AC13 runtime: when the comments of the issue cannot be read, or the comment cannot be added, the step fails, and the issue is as it was", async (t) => {
  for (const kind of ["comments", "comment"]) {
    const world = createFallbackWorld(t);
    const [issue] = await factoryRecords(AI, [1000]);
    world.seed([issue]);
    const run = failing(world, { run: 2001, fail: kind });
    assert.notEqual(run.status, 0, kind);
    assert.equal(world.issues().length, 1, kind);
    assert.equal(world.issues()[0].body, issue.body, kind);
    assert.deepEqual(world.comments(), [], kind);
    assert.equal(world.calls().filter((call) => call.method === "PATCH").length, 0, `${kind}: the body is not the step's to edit`);
  }
});

test("AC13 runtime: it writes the issue and nothing else: no variable, no secret, and not one request outside the issues of the repository of the workflow and their comments", async (t) => {
  const world = createFallbackWorld(t);
  assert.equal(failing(world, { run: 1 }).status, 0);
  assert.equal(failing(world, { run: 2 }).status, 0);
  // and the issue that the factory's script opened, which the step adds a comment to
  world.seed(await factoryRecords(MECHANICAL, [3]));
  assert.equal(failing(world, { spec: MECHANICAL, run: 4 }).status, 0);
  assert.equal(world.comments().length, 1);
  for (const call of world.calls()) assert.match(call.path, new RegExp(`^repos/${CENTRAL}/issues(?:/\\d+(?:/comments)?)?$`), `${call.method} ${call.path}`);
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
