// AC30: contract C5 error handoff, failure escalation. The escalate_failure job of the orchestrator repository opens, or updates when
// it already exists, one deduplicated issue labelled sdlc-gate-failure and titled "[sdlc-failure] <workflowId> (<targetRepo>)",
// whose body names the failing command, the run URL and the correlation id; a second failure of the same workflow on the same
// target updates it; nothing is written outside /repos/<central repository>/. The job itself is rendered by SPEC-01 and parsed here.
// The failing command comes from the jobs of the run, which the private central repository lets the job's token read only with
// actions: read: the stub below enforces that rule with the permissions of the compiled job, so a job that loses the permission fails here.
//
// The compile-time question of §4 (does gh aw compile --strict accept a custom job with permissions: { issues: write }?) is
// answered by the real compiler: tests/s2/c2-frontmatter.test.mjs run with SDLC_REAL_GH_AW=1 compiles the three workflows,
// escalate_failure included, with --strict, so failure reporting does not fall back to safe-outputs issue reporting.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runCorrelationId } from "../../src/drift/lib/correlation.mjs";
import { run as prepare } from "../../src/drift/prepare-run.mjs";
import { composeBody, DEFAULT_LABEL, MAX_ISSUE_PAGES, readEarlierBody, run, TITLE } from "../../src/drift/escalate-gate-failure.mjs";
import { DRIFT_KEYS, driftLock, driftPreset, driftWorkflow, factoryScriptPath, implementWorkflow, presetManifest, script, stepWith, tempDir } from "./helpers/fixtures.mjs";
import { BASH_SKIP, createGateWorkspace } from "./helpers/gate-harness.mjs";
import { createRepo } from "./helpers/git-fixture.mjs";
import { invoke } from "./helpers/run-script.mjs";
import { cleanEnv, createClock, createFakeFetch, json, runNode, startStubServer } from "./helpers/stub-server.mjs";

const CENTRAL = presetManifest().projects.find((project) => project.projectKey === "orchestrator").repo;
const TARGET = driftPreset("lab-content").repo;
const RUN_URL = `https://github.com/${CENTRAL}/actions/runs/4242`;
const base = `/repos/${CENTRAL}`;

/**
 * A stateful stand-in for the issues of the central repository (and the jobs of one run). With `permissions` it also enforces what the
 * API enforces for a repository that is private: the job's GITHUB_TOKEN reads the jobs of a run only with actions: read (or write) and
 * writes issues only with issues: write, and is refused otherwise with "Resource not accessible by integration".
 */
function tracker({ jobs = null, permissions = null } = {}) {
  const issues = [];
  const refused = () => json(403, { message: "Resource not accessible by integration" });
  const may = (scope, levels) => permissions === null || levels.includes(permissions[scope]);
  const handler = (entry) => {
    if (entry.method === "GET" && entry.path === `${base}/issues`) {
      if (!may("issues", ["read", "write"])) return refused();
      const params = new URLSearchParams(entry.search);
      const wanted = params.get("labels");
      return json(200, issues.filter((issue) => issue.state === (params.get("state") ?? "open") && (wanted === null || issue.labels.some((label) => label.name === wanted))));
    }
    if (entry.method === "POST" && entry.path === `${base}/issues`) {
      if (!may("issues", ["write"])) return refused();
      const payload = JSON.parse(entry.body);
      const issue = { number: issues.length + 1, title: payload.title, body: payload.body, state: "open", labels: payload.labels.map((name) => ({ name })), html_url: `https://github.com${base}/issues/${issues.length + 1}` };
      issues.push(issue);
      return json(201, issue);
    }
    const patch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(entry.path);
    if (entry.method === "PATCH" && patch) {
      if (!may("issues", ["write"])) return refused();
      const issue = issues.find((candidate) => candidate.number === Number(patch[1]));
      Object.assign(issue, JSON.parse(entry.body));
      return json(200, issue);
    }
    if (entry.method === "GET" && /\/actions\/runs\/\d+\/jobs$/.test(entry.path)) return jobs && may("actions", ["read", "write"]) ? json(200, jobs) : refused();
    return json(404, { message: "Not Found" });
  };
  return { issues, handler };
}

const env = (extra = {}) => cleanEnv({ GH_TOKEN: "ghs_jobtoken", GITHUB_REPOSITORY: CENTRAL, ...extra });
const args = (extra = []) => ["--workflow-id", "drift-lab-content", "--target-repo", TARGET, "--correlation-id", "corr-7", "--run-url", RUN_URL, ...extra];
const writes = (fake) => fake.requests.filter((request) => request.method !== "GET");

test("AC30: two failures of the same workflow on the same target give one issue create and then one update, never a second create", async () => {
  const { issues, handler } = tracker();
  const fake = createFakeFetch(handler);
  const first = await invoke(run, args(["--failing-command", "npm run test:links"]), { env: env(), fetch: fake });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].title, `[sdlc-failure] drift-lab-content (${TARGET})`);
  assert.deepEqual(issues[0].labels.map((label) => label.name), ["sdlc-gate-failure"]);
  const second = await invoke(run, args(["--correlation-id", "corr-8", "--failing-command", "npm test"]), { env: env(), fetch: fake });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(issues.length, 1, "no second issue");
  assert.deepEqual(writes(fake).map((request) => `${request.method} ${request.path}`), [`POST ${base}/issues`, `PATCH ${base}/issues/1`], "one create, then one update");
  assert.ok(fake.requests.every((request) => request.path.startsWith(`${base}/`)), "no request outside /repos/<central repository>/");
  assert.ok(fake.requests.every((request) => request.headers.authorization === "Bearer ghs_jobtoken"));
  assert.match(first.stdout, new RegExp(`opened issue #${issues[0].number}\\b`));
  assert.match(second.stdout, new RegExp(`updated issue #${issues[0].number}\\b`));
  assert.match(issues[0].body, /\| Failing command \| `npm test` \|/, "the update shows the latest failure");
  assert.match(issues[0].body, /\| Occurrences \| 2 \|/);
  assert.match(issues[0].body, /correlation id `corr-7` — failing command: `npm run test:links`/, "and keeps the earlier one in its history");
  assert.match(issues[0].body, /correlation id `corr-8` — failing command: `npm test`/);
});

test("AC30: the body names the failing command, the run URL and the correlation_id", async () => {
  const { issues, handler } = tracker();
  const result = await invoke(run, args(["--failing-command", "node scripts/build.mjs"]), { env: env(), fetch: createFakeFetch(handler) });
  assert.equal(result.code, 0, result.stderr);
  const [{ body }] = issues;
  assert.ok(body.includes("`node scripts/build.mjs`"), "the failing command");
  assert.ok(body.includes(RUN_URL), "the run URL");
  assert.ok(body.includes("`corr-7`"), "the correlation id");
  assert.ok(body.includes("`drift-lab-content`") && body.includes(`\`${TARGET}\``));
  assert.equal(body.split("\n")[0], `<!-- sdlc-gate-failure:v1 workflow=drift-lab-content target=${TARGET} -->`);
});

test("AC30: a different workflow or a different target repository is a different issue", async () => {
  const { issues, handler } = tracker();
  const fake = createFakeFetch(handler);
  for (const extra of [[], ["--workflow-id", "drift-agent-kit"], ["--target-repo", driftPreset("docs-site").repo]]) {
    assert.equal((await invoke(run, [...args(), ...extra], { env: env(), fetch: fake })).code, 0);
  }
  assert.equal(issues.length, 3);
  assert.equal(new Set(issues.map((issue) => issue.title)).size, 3);
  assert.deepEqual(writes(fake).map((request) => request.method), ["POST", "POST", "POST"]);
});

test("AC30: only an open issue with the label is updated: a closed one, a pull request and a title that differs are not", async () => {
  const { issues, handler } = tracker();
  const title = TITLE("drift-lab-content", TARGET);
  issues.push({ number: 10, title, body: "old", state: "closed", labels: [{ name: DEFAULT_LABEL }], html_url: "x" });
  issues.push({ number: 11, title, body: "pr", state: "open", labels: [{ name: DEFAULT_LABEL }], pull_request: {}, html_url: "x" });
  issues.push({ number: 12, title: `${title} extra`, body: "other", state: "open", labels: [{ name: DEFAULT_LABEL }], html_url: "x" });
  issues.push({ number: 13, title, body: "no label", state: "open", labels: [{ name: "other" }], html_url: "x" });
  const fake = createFakeFetch(handler);
  assert.equal((await invoke(run, args(), { env: env(), fetch: fake })).code, 0);
  assert.deepEqual(writes(fake).map((request) => `${request.method} ${request.path}`), [`POST ${base}/issues`], "a new issue is opened");
  const read = fake.requests.find((request) => request.method === "GET" && request.path === `${base}/issues`);
  assert.equal(read.search, `?state=open&labels=${DEFAULT_LABEL}&per_page=100`, "the read asks for open issues with the label");
  assert.deepEqual(issues.slice(0, 4).map((issue) => issue.body), ["old", "pr", "other", "no label"], "none of the four was touched");
});

/**
 * The open issues that carry the label as the API pages them: `listed` (newest first) a hundred to a page, with the rel="next" link of every page but the last.
 * It records the pages that were asked for, the issues that were created and the numbers of those that were updated.
 */
function paged(listed) {
  const record = { pages: [], creates: 0, updates: [] };
  const handler = (entry) => {
    if (entry.method === "GET" && entry.path === `${base}/issues`) {
      const page = Number(new URLSearchParams(entry.search).get("page") ?? 1);
      record.pages.push(page);
      const start = (page - 1) * 100;
      const next = start + 100 < listed.length ? { link: `<https://api.github.com${base}/issues?state=open&labels=${DEFAULT_LABEL}&per_page=100&page=${page + 1}>; rel="next"` } : {};
      return json(200, listed.slice(start, start + 100), next);
    }
    if (entry.method === "POST" && entry.path === `${base}/issues`) {
      record.creates += 1;
      return json(201, { number: listed.length + 1, ...JSON.parse(entry.body) });
    }
    const patch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(entry.path);
    if (entry.method === "PATCH" && patch) {
      record.updates.push(Number(patch[1]));
      return json(200, { number: Number(patch[1]), ...JSON.parse(entry.body) });
    }
    return json(404, { message: "Not Found" });
  };
  return { record, handler };
}

const labelled = (number, title, extra = {}) => ({ number, title, body: "", state: "open", labels: [{ name: DEFAULT_LABEL }], ...extra });
const otherIssues = (count) => Array.from({ length: count }, (_, index) => labelled(index + 1, `[sdlc-failure] other-${index + 1} (example/other)`));
const escalateTo = (listed) => {
  const { record, handler } = paged(listed);
  const clock = createClock();
  const attempt = () => invoke(run, args(["--failing-command", "npm test"]), { env: env(), fetch: createFakeFetch(handler), sleep: clock.sleep, now: clock.now });
  return { record, attempt };
};

test("AC30: the issue of the workflow and target is found however far down the open issues with the label it lies: it is updated, and no duplicate is opened", async () => {
  const title = TITLE("drift-lab-content", TARGET);
  const body = composeBody({ workflowId: "drift-lab-content", targetRepo: TARGET, failingCommand: "npm ci", runUrl: RUN_URL, correlationId: "earlier", nowMs: Date.UTC(2026, 10, 6, 12, 0, 0), earlier: null });
  // 500 other issues put it on the sixth page, which the script used to give up before: it read five pages, saw no issue of its own and opened a second one
  for (const before of [0, 99, 100, 500, 2500]) {
    const listed = [...otherIssues(before), labelled(9000, title, { body })];
    const { record, attempt } = escalateTo(listed);
    const result = await attempt();
    const page = Math.ceil(listed.length / 100);
    assert.equal(result.code, 0, `${before} other issues: ${result.stderr}`);
    assert.ok(record.pages.includes(page), `${before} other issues: the page that holds the issue (${page}) was read, the pages read were ${record.pages.join(", ")}`);
    assert.equal(record.creates, 0, `${before} other issues: no duplicate`);
    assert.deepEqual(record.updates, [9000], `${before} other issues: the existing issue was updated`);
  }
});

test("AC30: a list of open issues that ends without the issue of the workflow and target opens it once, however many pages the list has, up to the last page that the script reads", async () => {
  for (const count of [0, 250, MAX_ISSUE_PAGES * 100]) {
    const { record, attempt } = escalateTo(otherIssues(count));
    const result = await attempt();
    assert.equal(result.code, 0, `${count} other issues: ${result.stderr}`);
    assert.equal(record.creates, 1, `${count} other issues: the issue is opened`);
    assert.deepEqual(record.updates, []);
    assert.deepEqual(record.pages, Array.from({ length: Math.max(1, Math.ceil(count / 100)) }, (_, index) => index + 1), `${count} other issues: the list was read to its end`);
  }
});

test("AC30: a list that runs on past the pages that the script reads, with no issue of its own among them, fails the step and writes nothing: the issue may be further down, and a second one would duplicate it", async () => {
  const { record, attempt } = escalateTo(otherIssues(MAX_ISSUE_PAGES * 100 + 1));
  const result = await attempt();
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`more than ${MAX_ISSUE_PAGES * 100} open issues carry the label ${DEFAULT_LABEL}`));
  assert.ok(result.stderr.includes(`'${TITLE("drift-lab-content", TARGET)}'`), "and it names the issue that could not be ruled out");
  assert.equal(record.creates, 0, "no issue was opened");
  assert.deepEqual(record.updates, [], "and none was updated");
  assert.equal(record.pages.length, MAX_ISSUE_PAGES, "the bound is the number of pages that were read");
  // the issue is on a page that was read: it is certain that it exists, so it is updated even though the list went on
  const found = escalateTo([labelled(9000, TITLE("drift-lab-content", TARGET)), ...otherIssues(MAX_ISSUE_PAGES * 100 + 1)]);
  const updated = await found.attempt();
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(found.record.creates, 0);
  assert.deepEqual(found.record.updates, [9000]);
});

test("AC30: the failing command is looked up as the first failed step of the agent job, and is 'not determined' when the token cannot read the jobs", async () => {
  const jobs = { jobs: [{ name: "activation", conclusion: "success", steps: [] }, { name: "agent", conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: "npm run test:deck", conclusion: "failure" }, { name: "npm test -- --silent", conclusion: "skipped" }] }] };
  const readable = tracker({ jobs });
  const fake = createFakeFetch(readable.handler);
  assert.equal((await invoke(run, args(), { env: env(), fetch: fake })).code, 0);
  assert.match(readable.issues[0].body, /\| Failing command \| `npm run test:deck` \|/);
  assert.ok(fake.requests.some((request) => request.path === `${base}/actions/runs/4242/jobs`), "the run id comes from the run URL");
  const refused = tracker();
  const refusedFetch = createFakeFetch(refused.handler);
  assert.equal((await invoke(run, args(), { env: env(), fetch: refusedFetch })).code, 0, "a refusal of the lookup does not stop the escalation");
  assert.match(refused.issues[0].body, /\| Failing command \| not determined \(see the run\) \|/);
  const explicit = tracker({ jobs });
  const explicitFetch = createFakeFetch(explicit.handler);
  assert.equal((await invoke(run, args(["--failing-command", "npm ci"]), { env: env(), fetch: explicitFetch })).code, 0);
  assert.equal(explicitFetch.requests.some((request) => request.path.includes("/actions/")), false, "a given command needs no lookup");
  assert.match(explicit.issues[0].body, /\| Failing command \| `npm ci` \|/);
});

const FAILED_RUN = { jobs: [{ name: "activation", conclusion: "success", steps: [] }, { name: "agent", conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: "npm run test:deck", conclusion: "failure" }] }] };

for (const key of DRIFT_KEYS) {
  test(`AC30: with the permissions that the compiled drift-${key}.lock.yml gives escalate_failure, a private central repository lets the script name the failing command`, async () => {
    const { permissions } = driftLock(key).workflow.jobs.escalate_failure;
    const allowed = tracker({ jobs: FAILED_RUN, permissions });
    const result = await invoke(run, args(), { env: env(), fetch: createFakeFetch(allowed.handler) });
    assert.equal(result.code, 0, result.stderr);
    assert.match(allowed.issues[0].body, /\| Failing command \| `npm run test:deck` \|/, `the job holds ${JSON.stringify(permissions)}`);
    // the control: the permissions that the job held before (no actions: read) are refused the lookup, so the command was never named
    const without = tracker({ jobs: FAILED_RUN, permissions: { contents: "read", issues: "write" } });
    assert.equal((await invoke(run, args(), { env: env(), fetch: createFakeFetch(without.handler) })).code, 0);
    assert.match(without.issues[0].body, /\| Failing command \| not determined \(see the run\) \|/);
  });
}

test("AC32: a rate limit on the jobs lookup that outlasts the retries fails the step with exit 1 and opens no issue, instead of being read as 'not determined'", async () => {
  const { issues, handler } = tracker({ jobs: FAILED_RUN });
  const limited = createFakeFetch((entry) => (/\/actions\/runs\/\d+\/jobs$/.test(entry.path) ? json(429, { message: "You have exceeded a secondary rate limit" }, { "retry-after": "1" }) : handler(entry)));
  const clock = createClock();
  const result = await invoke(run, args(["--max-retries", "2"]), { env: env(), fetch: limited, sleep: clock.sleep, now: clock.now });
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /still rate limited after 2 retries/);
  assert.deepEqual(clock.waits, [1000, 1000], "each retry waited as the server stated");
  assert.equal(writes(limited).length, 0, "nothing was written with a command that could not be looked up");
  assert.equal(issues.length, 0);
  // a limit that clears is retried and the command is named
  let calls = 0;
  const recovering = tracker({ jobs: FAILED_RUN });
  const recoveringFetch = createFakeFetch((entry) => (/\/actions\/runs\/\d+\/jobs$/.test(entry.path) && (calls += 1) === 1 ? json(403, { message: "rate limit exceeded" }, { "retry-after": "2" }) : recovering.handler(entry)));
  const later = createClock();
  assert.equal((await invoke(run, args(), { env: env(), fetch: recoveringFetch, sleep: later.sleep, now: later.now })).code, 0);
  assert.deepEqual(later.waits, [2000]);
  assert.match(recovering.issues[0].body, /\| Failing command \| `npm run test:deck` \|/);
});

test("AC30: a run that cannot be found, or a lookup that the server fails, leaves the command 'not determined' and the issue is still opened", async () => {
  for (const reply of [json(404, { message: "Not Found" }), json(500, { message: "Server Error" }), json(200, { jobs: [] }), json(200, { jobs: [{ name: "agent", conclusion: "success", steps: [] }] })]) {
    const { issues, handler } = tracker();
    const fake = createFakeFetch((entry) => (/\/actions\/runs\/\d+\/jobs$/.test(entry.path) ? reply : handler(entry)));
    const result = await invoke(run, args(), { env: env(), fetch: fake });
    assert.equal(result.code, 0, `${reply.status}: ${result.stderr}`);
    assert.match(issues[0].body, /\| Failing command \| not determined \(see the run\) \|/, `${reply.status}`);
    assert.ok(issues[0].body.includes(RUN_URL), "and the run URL is the pointer");
  }
});

test("AC31: a push that the target refuses names the failed step of safe_outputs and quotes the push error, on one line in a code span", async () => {
  // a live run: a ruleset refused the branch of the pull request, and no step of the agent job had failed; with
  // fallback-as-issue: false the push fails safe_outputs, and its error is what a reader of the issue needs
  const jobs = {
    jobs: [
      { name: "agent", conclusion: "success", steps: [{ name: "Execute the agent", conclusion: "success" }] },
      { name: "detection", conclusion: "success", steps: [] },
      { name: "safe_outputs", conclusion: "failure", steps: [{ name: "Checkout repository", conclusion: "success" }, { name: "Process Safe Outputs", conclusion: "failure" }] },
    ],
  };
  const refusal = "create_pull_request:Failed to push changes: git push failed (exit code 128): remote: Permission to example-org/lab-content.git denied to example-app[bot].\nunable to access: The requested URL returned error: 403";
  const refused = tracker({ jobs });
  assert.equal((await invoke(run, args(["--publication-error", refusal]), { env: env(), fetch: createFakeFetch(refused.handler) })).code, 0);
  const [{ body }] = refused.issues;
  assert.match(body, /\| Failing command \| `Process Safe Outputs` \|/, "the failed step of safe_outputs, when no step of the agent failed");
  assert.match(body, /\| Publication error \| `create_pull_request:Failed to push changes: git push failed \(exit code 128\): remote: Permission to example-org\/lab-content\.git denied to example-app\[bot\]\. unable to access: The requested URL returned error: 403` \|/);
  assert.match(body, /a push that the target repository refuses fails it as well/, "the opening names a refused push as a cause");
  // the controls: a failed step of the agent is still the one named, and neither a run without a publication error nor an empty one adds the row
  for (const extra of [[], ["--publication-error", ""]]) {
    const gate = tracker({ jobs: FAILED_RUN });
    assert.equal((await invoke(run, args(extra), { env: env(), fetch: createFakeFetch(gate.handler) })).code, 0);
    assert.match(gate.issues[0].body, /\| Failing command \| `npm run test:deck` \|/);
    assert.equal(gate.issues[0].body.includes("| Publication error |"), false, JSON.stringify(extra));
  }
  // untrusted text: the remote's message cannot break out of its code span
  const hostile = tracker({ jobs });
  assert.equal((await invoke(run, args(["--publication-error", "x`y\n## injected @everyone"]), { env: env(), fetch: createFakeFetch(hostile.handler) })).code, 0);
  assert.equal(/\n## injected/.test(hostile.issues[0].body), false);
  assert.match(hostile.issues[0].body, /\| Publication error \| `x'y ## injected @everyone` \|/);
  // a | in a table cell is escaped, so the cell is not cut there; the history line, outside the table, keeps it as it is
  const piped = tracker({ jobs });
  assert.equal((await invoke(run, args(["--publication-error", "rule | Cannot update this protected ref", "--failing-command", "npm test | tee log"]), { env: env(), fetch: createFakeFetch(piped.handler) })).code, 0);
  assert.match(piped.issues[0].body, /\| Publication error \| `rule \\\| Cannot update this protected ref` \|\n/);
  assert.match(piped.issues[0].body, /\| Failing command \| `npm test \\\| tee log` \|\n/);
  assert.match(piped.issues[0].body, /failing command: `npm test \| tee log`$/m);
  assert.equal(readEarlierBody(piped.issues[0].body).occurrences, 1, "the occurrence count still parses back");
});

test("AC31: the escalation of every drift and implementation workflow passes the push errors of safe_outputs to the script through its environment", () => {
  for (const key of DRIFT_KEYS) {
    for (const [kind, workflow] of [["drift", driftWorkflow(key)], ["implement", implementWorkflow(key)]]) {
      const step = stepWith(workflow.frontmatter.jobs.escalate_failure.steps, "escalate-gate-failure.mjs");
      assert.equal(step.env.PUBLICATION_ERROR, "${{ needs.safe_outputs.outputs.code_push_failure_errors }}", `${kind}-${key}`);
      assert.match(step.run, / --publication-error "\$PUBLICATION_ERROR"$/, `${kind}-${key}`);
      assert.equal(step.run.includes("${{"), false, `${kind}-${key}: no expression in the command; the remote's text reaches the script through the environment`);
    }
  }
});

test("AC30: untrusted text in the arguments cannot break out of the issue: it stays in a code span and a link needs an http(s) address", async () => {
  const { issues, handler } = tracker();
  const result = await invoke(run, ["--workflow-id", "drift-x", "--target-repo", TARGET, "--correlation-id", "a`b\n## injected @everyone", "--run-url", "javascript:alert(1)", "--failing-command", "x`y\r\n\u0007z"], { env: env(), fetch: createFakeFetch(handler) });
  assert.equal(result.code, 0, result.stderr);
  const [{ body }] = issues;
  assert.equal(body.includes("javascript:"), false, "a run URL that is not http(s) is dropped");
  assert.match(body, /\| Run \| not provided \|/);
  assert.equal(/\n## injected/.test(body), false, "no heading is injected");
  assert.match(body, /correlation id `a'b ## injected @everyone`/);
  assert.match(body, /\| Failing command \| `x'y z` \|/);
});

test("AC30: the body keeps a bounded history and parses back what it wrote", () => {
  let body = null;
  for (let index = 1; index <= 25; index += 1) {
    body = composeBody({ workflowId: "drift-x", targetRepo: "o/r", failingCommand: "npm test", runUrl: `https://example.test/run/${index}`, correlationId: `c${index}`, nowMs: Date.UTC(2026, 10, 6, 12, 0, 0) + index * 1000, earlier: body === null ? null : readEarlierBody(body) });
  }
  const parsed = readEarlierBody(body);
  assert.equal(parsed.occurrences, 25);
  assert.equal(parsed.history.length, 20, "twenty entries at most");
  assert.ok(parsed.history[0].includes("c6") && parsed.history.at(-1).includes("c25"), "the oldest were dropped");
  assert.deepEqual(readEarlierBody(null), { history: [], occurrences: 0 });
  assert.deepEqual(readEarlierBody("a body that this script did not write"), { history: [], occurrences: 0 });
});

test("AC30: a missing token, a personal access token, an OAuth token, a user access token of an App, a bad workflow id or repository and an API error each exit non-zero without a second write", async () => {
  const none = createFakeFetch(tracker().handler);
  assert.equal((await invoke(run, args(), { env: cleanEnv({ GITHUB_REPOSITORY: CENTRAL }), fetch: none })).code, 1, "no token");
  for (const token of ["ghp_personal", "github_pat_fixture", "gho_oauth", "ghu_appusertoken"]) {
    const result = await invoke(run, args(), { env: env({ GH_TOKEN: token }), fetch: none });
    assert.equal(result.code, 1, token);
    assert.equal(result.stderr.includes(token), false);
  }
  assert.equal(none.requests.length, 0, "nothing was sent");
  assert.equal((await invoke(run, args(), { env: cleanEnv({ GH_TOKEN: "ghs_x" }), fetch: none })).code, 2, "GITHUB_REPOSITORY is required");
  assert.equal((await invoke(run, args(), { env: env({ GITHUB_REPOSITORY: "not-a-slug" }), fetch: none })).code, 2);
  assert.equal((await invoke(run, ["--workflow-id", "bad id", "--target-repo", TARGET], { env: env(), fetch: none })).code, 2);
  assert.equal((await invoke(run, ["--workflow-id", "drift-x", "--target-repo", "nope"], { env: env(), fetch: none })).code, 2);
  const broken = createFakeFetch((entry) => (entry.method === "GET" ? json(200, []) : json(500, { message: "Server Error" })));
  const clock = createClock();
  const failed = await invoke(run, args(["--failing-command", "x"]), { env: env(), fetch: broken, sleep: clock.sleep, now: clock.now });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /returned HTTP 500: Server Error/);
  assert.equal(writes(broken).length, 1, "the create is not repeated after a server error");
  const forbidden = createFakeFetch((entry) => (entry.method === "GET" ? json(200, []) : json(403, { message: "Resource not accessible by integration" })));
  assert.equal((await invoke(run, args(["--failing-command", "x"]), { env: env(), fetch: forbidden })).code, 1);
});

test("AC30: the command, run twice as a process against a stub server, opens one issue and then updates it", async () => {
  const { issues, handler } = tracker();
  const server = await startStubServer(handler);
  try {
    const environment = env({ GITHUB_API_URL: server.url });
    const first = await runNode(script("drift", "escalate-gate-failure.mjs"), args(["--failing-command", "npm test"]), { env: environment });
    assert.equal(first.code, 0, first.stderr);
    const second = await runNode(script("drift", "escalate-gate-failure.mjs"), args(["--failing-command", "npm test"]), { env: environment });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(issues.length, 1);
    assert.deepEqual(server.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`), [`POST ${base}/issues`, `PATCH ${base}/issues/1`]);
    assert.ok(server.requests.every((request) => request.path.startsWith(`${base}/`)), "no request outside /repos/<central repository>/");
    assert.equal(server.state.maxInflight, 1);
  } finally {
    await server.close();
  }
});

for (const key of DRIFT_KEYS) {
  test(`AC30: the rendered escalation step of drift-${key} opens the issue titled for its workflow and target when the runner runs it`, { skip: BASH_SKIP }, async () => {
    const step = driftWorkflow(key).frontmatter.jobs.escalate_failure.steps.find((candidate) => String(candidate.run ?? "").includes("escalate-gate-failure.mjs"));
    const { issues, handler } = tracker();
    const server = await startStubServer(handler);
    const gate = createGateWorkspace({ checkoutName: "unused", files: { "README.md": "x\n" } });
    try {
      const outcome = await gate.runSteps([step], { env: { GITHUB_REPOSITORY: CENTRAL, GITHUB_API_URL: server.url, CORRELATION_ID: "dispatch-9", RUN_URL } });
      assert.equal(outcome.code, 0, outcome.log);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].title, `[sdlc-failure] drift-${key} (${driftPreset(key).repo})`);
      assert.deepEqual(issues[0].labels.map((label) => label.name), ["sdlc-gate-failure"]);
      assert.ok(issues[0].body.includes("`dispatch-9`") && issues[0].body.includes(RUN_URL));
      assert.ok(server.requests.every((request) => request.path.startsWith(`${base}/`)));
    } finally {
      gate.cleanup();
      await server.close();
    }
  });
}

/** The first step of a job that is not one that gh-aw adds itself. */
const userSteps = (steps) => steps.filter((step) => !String(step.name ?? "").startsWith("Configure GH_HOST"));

// --- the correlation id of a scheduled run ------------------------------------------------------------------------------------------------
//
// A scheduled run has no workflow_dispatch input, so `${{ inputs.correlation_id }}` is empty in the escalate_failure job. prepare-run derives
// run-<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT> for such a run, and the issue used to say "none": the run context and the failure issue of one run named
// different ids. The script now derives the same id when it is given none.

/** A failure of a run of the central repository, as the job would report it, with the correlation id argument and environment of the case. */
async function failureIssueFor({ correlation, runUrl = RUN_URL, environment = {} }) {
  const { issues, handler } = tracker();
  const argv = ["--workflow-id", "drift-lab-content", "--target-repo", TARGET, ...(correlation === undefined ? [] : ["--correlation-id", correlation]), "--run-url", runUrl, "--failing-command", "npm test"];
  const result = await invoke(run, argv, { env: env(environment), fetch: createFakeFetch(handler) });
  assert.equal(result.code, 0, result.stderr);
  return issues[0].body;
}

const CORRELATION_CASES = [
  { name: "the run and its attempt from the environment", correlation: "", environment: { GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "3" }, expected: "run-4242-3" },
  { name: "a run without an attempt is the first attempt", correlation: "", environment: { GITHUB_RUN_ID: "4242" }, expected: "run-4242-1" },
  { name: "no correlation argument at all, as a step that does not pass it", correlation: undefined, environment: { GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "2" }, expected: "run-4242-2" },
  { name: "a blank argument", correlation: "   ", environment: { GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "2" }, expected: "run-4242-2" },
  { name: "only the run URL names the run", correlation: "", runUrl: `https://github.com/${CENTRAL}/actions/runs/777`, expected: "run-777-1" },
  { name: "the run URL of a re-run names its attempt", correlation: "", runUrl: `https://github.com/${CENTRAL}/actions/runs/777/attempts/2`, expected: "run-777-2" },
  { name: "the attempt variable is the run's, and the URL's own attempt is not mixed with another run id", correlation: "", environment: { GITHUB_RUN_ID: "5", GITHUB_RUN_ATTEMPT: "2" }, runUrl: `https://github.com/${CENTRAL}/actions/runs/777/attempts/4`, expected: "run-5-2" },
  { name: "a run id from the environment takes the first attempt, not the URL's", correlation: "", environment: { GITHUB_RUN_ID: "5" }, runUrl: `https://github.com/${CENTRAL}/actions/runs/777/attempts/4`, expected: "run-5-1" },
  { name: "a correlation_id that the dispatch gave wins over the run", correlation: "dispatch-9", environment: { GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "3" }, expected: "dispatch-9" },
  { name: "neither an argument nor a run (the run URL is not one of a run)", correlation: "", runUrl: "https://github.example/not-a-run", expected: null },
];

for (const { name, correlation, environment, runUrl, expected } of CORRELATION_CASES) {
  test(`AC8 and AC30: the failure issue of a run names its correlation id: ${name}`, async () => {
    const body = await failureIssueFor({ correlation, environment, runUrl });
    if (expected === null) {
      assert.match(body, /\| Correlation id \| none \|/);
      assert.match(body, /— correlation id none — failing command: `npm test`/);
    } else {
      assert.match(body, new RegExp(`\\| Correlation id \\| \`${expected}\` \\|`));
      assert.ok(body.includes(`— correlation id \`${expected}\` — failing command: \`npm test\``), "the history entry names it too");
      assert.equal(/Correlation id \| none/.test(body), false);
    }
  });
}

test("AC8 and AC30: for one run the run context that prepare-run wrote and the failure issue name the same correlation id, with or without the dispatch input", async () => {
  const root = tempDir("sdlc-s2-correlation-");
  const workspace = path.join(root, "workspace");
  const checkout = createRepo({ "README.md": "x\n" }, { dir: path.join(workspace, "example-target") });
  try {
    const runs = [
      { id: "9001", attempt: "2", dispatched: "" },
      { id: "9001", attempt: undefined, dispatched: "" },
      { id: "12345678901", attempt: "7", dispatched: "" },
      { id: "9001", attempt: "2", dispatched: "dispatch-3" },
    ];
    for (const [index, { id, attempt, dispatched }] of runs.entries()) {
      const environment = { GITHUB_RUN_ID: id, ...(attempt === undefined ? {} : { GITHUB_RUN_ATTEMPT: attempt }) };
      const outDirectory = path.join(root, `out-${index}`);
      const prepared = await invoke(prepare, ["--out", outDirectory, "--target-repo", "", "--correlation-id", dispatched], { env: cleanEnv({ GITHUB_WORKSPACE: workspace, CONFIGURED_TARGET_REPO: "example-owner/example-target", ...environment }), cwd: root });
      assert.equal(prepared.code, 0, prepared.stderr);
      const recorded = JSON.parse(fs.readFileSync(path.join(outDirectory, "run-context.json"), "utf8")).correlation_id;
      const body = await failureIssueFor({ correlation: dispatched, environment, runUrl: `https://github.com/${CENTRAL}/actions/runs/${id}` });
      assert.ok(body.includes(`| Correlation id | \`${recorded}\` |`), `run ${id} attempt ${attempt}: the issue names ${recorded}\n${body}`);
      assert.equal(recorded, dispatched === "" ? `run-${id}-${attempt ?? "1"}` : dispatched);
    }
  } finally {
    checkout.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AC8: the rule that derives the id is one function: a run id that cannot make a valid id gives none, in the context and in the issue", () => {
  assert.equal(runCorrelationId({ GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1" }), "run-42-1");
  assert.equal(runCorrelationId({ GITHUB_RUN_ID: "  42  " }), "run-42-1");
  assert.equal(runCorrelationId({}), null);
  assert.equal(runCorrelationId({}, ""), null);
  assert.equal(runCorrelationId({ GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "x".repeat(200) }), null, "longer than a correlation id may be");
  assert.equal(runCorrelationId({ GITHUB_RUN_ID: "a b" }), null, "a run id with a space is not one");
  assert.equal(runCorrelationId({}, "https://github.example/o/r/actions/runs/99"), "run-99-1");
  assert.equal(runCorrelationId({}, "https://github.example/o/r/actions/runs/99/attempts/3"), "run-99-3");
});

for (const key of DRIFT_KEYS) {
  test(`AC30: the rendered escalation step of drift-${key}, run for a scheduled run (an empty correlation_id), writes the id of the run into the issue`, { skip: BASH_SKIP }, async () => {
    const step = driftWorkflow(key).frontmatter.jobs.escalate_failure.steps.find((candidate) => String(candidate.run ?? "").includes("escalate-gate-failure.mjs"));
    const { issues, handler } = tracker();
    const server = await startStubServer(handler);
    const gate = createGateWorkspace({ checkoutName: "unused", files: { "README.md": "x\n" } });
    try {
      // the step's env says CORRELATION_ID: ${{ inputs.correlation_id }}, which a schedule leaves empty; the runner sets GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT for every step
      const outcome = await gate.runSteps([step], { env: { GITHUB_REPOSITORY: CENTRAL, GITHUB_API_URL: server.url, GITHUB_RUN_ID: "4242", GITHUB_RUN_ATTEMPT: "2", RUN_URL } });
      assert.equal(outcome.code, 0, outcome.log);
      assert.equal(issues.length, 1);
      assert.ok(issues[0].body.includes("| Correlation id | `run-4242-2` |"), issues[0].body);
    } finally {
      gate.cleanup();
      await server.close();
    }
  });
}

for (const key of DRIFT_KEYS) {
  test(`AC30: the compiled drift-${key}.lock.yml has an escalate_failure job with the guard, needs, permissions, checkout and npm ci ahead of the script`, () => {
    const { workflow, header } = driftLock(key);
    const job = workflow.jobs.escalate_failure;
    assert.ok(job, "the job exists");
    assert.equal(job.if, "failure() && inputs.dry_run != true");
    assert.deepEqual(job.needs, ["agent", "detection", "safe_outputs"]);
    assert.deepEqual(job.permissions, { actions: "read", contents: "read", issues: "write" });
    assert.equal("concurrency" in job, false, "no job-level concurrency");
    const steps = userSteps(job.steps);
    const [checkout, factoryToken, install] = steps;
    assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/, "the checkout is pinned by the compiler");
    const pinned = header.actions.find((action) => action.repo === "actions/checkout" && checkout.uses.endsWith(action.sha));
    assert.equal(pinned.version, "v4", "and the pin is actions/checkout@v4");
    assert.equal(checkout.with["sparse-checkout"], "/package.json\n/package-lock.json\n/sdlc.yaml");
    assert.equal(checkout.with["sparse-checkout-cone-mode"], false);
    assert.equal(checkout.with["persist-credentials"], false);
    assert.equal(install.run, "npm ci --ignore-scripts");
    assert.equal(install.name, "Install the factory");
    assert.equal(install.env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(install.env.GIT_CONFIG_COUNT, "3");
    const index = steps.findIndex((step) => String(step.run ?? "").includes("src/drift/escalate-gate-failure.mjs"));
    assert.ok(index >= 3, "the script step follows the checkout, factory token and install");
    assert.deepEqual(steps.slice(0, 3), [checkout, factoryToken, install]);
    assert.equal(steps.filter((step) => String(step.uses ?? "").startsWith("actions/create-github-app-token")).length, 1, "the only App token reads the private factory; escalation still uses GITHUB_TOKEN");
    assert.equal(factoryToken.id, "factory_token");
    assert.match(factoryToken.uses, /^actions\/create-github-app-token@[0-9a-f]{40}$/);
    assert.deepEqual(factoryToken.with, { "app-id": "${{ vars.APP_CLIENT_ID }}", "private-key": "${{ secrets.APP_PRIVATE_KEY }}", owner: "example-org", repositories: "ai-sdlc-factory", "permission-contents": "read" });
    assert.equal(steps[index].env.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
    const { frontmatter } = driftWorkflow(key);
    assert.deepEqual(frontmatter.jobs.escalate_failure.steps[0], { uses: "actions/checkout@v4", with: { "sparse-checkout": "/package.json\n/package-lock.json\n/sdlc.yaml", "sparse-checkout-cone-mode": false, "persist-credentials": false } }, "and so does the source");
    assert.equal(frontmatter.jobs.escalate_failure.steps[1].id, "factory_token");
    assert.deepEqual(frontmatter.jobs.escalate_failure.steps[2], install, "the source installs with the same step-scoped credentials");
  });

  test(`AC30: the escalation step of drift-${key} passes its identity to the script and no other repository is addressed`, () => {
    const { frontmatter } = driftWorkflow(key);
    const step = stepWith(frontmatter.jobs.escalate_failure.steps, "escalate-gate-failure.mjs");
    assert.equal(step.env.WORKFLOW_ID, `drift-${key}`);
    assert.equal(step.env.TARGET_REPO, driftPreset(key).repo);
    assert.ok(step.run.startsWith(`node "${factoryScriptPath("drift", "escalate-gate-failure.mjs")}"`));
    assert.match(step.run, /--workflow-id "\$WORKFLOW_ID" --target-repo "\$TARGET_REPO" --correlation-id "\$CORRELATION_ID" --run-url "\$RUN_URL"/);
    assert.equal(step.env.RUN_URL, "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}");
    assert.equal(JSON.stringify(frontmatter.jobs.escalate_failure).includes("safe_outputs\"]"), true, "it runs after safe_outputs and never in its place");
  });
}
