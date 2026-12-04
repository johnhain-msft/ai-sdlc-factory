// SPEC-07 AC11: the onboarding workflow runs `bin/sdlc-onboard.mjs` itself, in GitHub Actions, on the runner and before the agent container starts: the factory install, an
// isolated gh-aw CLI, a GitHub App token for the repositories of the dispatch, and the step that records the inputs and runs the command, which is the only step that holds the
// App credentials. The agent keeps no network and no `gh`, and its prompt says that the command already ran. The bash of the steps runs here for real; the real command runs in
// process against the fake GitHub with the arguments that the step produced. The real compiler cases are opt-in (SDLC_REAL_GH_AW=1).
//
// Two deliberate departures from the wording of AC11, both from the review of the spec (finding 1): the agent's network stays empty (the only recorded need for api.github.com was an
// agent that has to run the command, and none has to), and the token step names its repositories, because gh-aw's strict mode refuses a token step without them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { checkRendered, renderFleet, renderOnboardPayload } from "../../src/reconcile.mjs";
import { assertGhAwAtLeast, compileStrict, SKIP_REAL_GH_AW } from "../helpers/real-gh-aw.mjs";
import { bodyOf, frontmatterOf, named } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest } from "../helpers/mini-fleet.mjs";
import { presetAbs, presetManifest } from "../helpers/preset.mjs";
import { createScenario, errorResult, fixtureRepos } from "../s5/helpers/harness.mjs";
import { BashSandbox } from "./helpers/bash-runtime.mjs";

const ACTIONS_LOCK = fs.readFileSync(fileURLToPath(new URL("../fixtures/actions-lock.json", import.meta.url)), "utf8");
const ONBOARD = ".github/workflows/sdlc-onboard.md";
const PRIVATE_FACTORY = { package: "ai-sdlc-factory", source: "github:example-org/ai-sdlc-factory", private: true };
const PACKAGE_JSON = JSON.stringify({ name: "orchestrator", private: true, dependencies: { "ai-sdlc-factory": "github:example-org/ai-sdlc-factory#v0.3.0" } });
const INPUTS = ["repo", "downstream", "strategy", "watch_url", "schedule", "mode", "instructions", "manifest"];
const RECORD = "Record the onboarding inputs";

function fleet(t, mutate = () => {}, request = referenceRequest({ engineAuthMode: "copilot-requests" })) {
  // the factory is a dependency of the orchestrator, as in an adopter's repository: the install steps and the path of the command in node_modules are what they render
  const work = createWorkspace(t, { mutate: (manifest) => { manifest.factory = { package: "ai-sdlc-factory" }; mutate(manifest); }, files: { "package.json": PACKAGE_JSON } });
  const result = renderFleet(request, { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  return { work, files: result.files, text: result.files.get(ONBOARD) };
}

const preSteps = (text) => frontmatterOf(text)["pre-agent-steps"];

// ---------------------------------------------------------------------------------------------------------------------
// The shape of the rendered workflow
// ---------------------------------------------------------------------------------------------------------------------

test("AC11: the steps before the agent are the install, the isolated gh-aw CLI, the names of the token's repositories, the token and the recording step, in this order", (t) => {
  const { text } = fleet(t);
  assert.deepEqual(preSteps(text).map((step) => step.name ?? step.run), [
    "npm ci --ignore-scripts",
    "Install isolated gh-aw CLI",
    "Name the repositories of the onboarding token",
    "Mint the onboarding GitHub App token",
    RECORD,
  ]);
  const private_ = fleet(t, (manifest) => (manifest.factory = structuredClone(PRIVATE_FACTORY)));
  assert.deepEqual(preSteps(private_.text).map((step) => step.name ?? step.run), [
    "Mint the factory read token",
    "Install the factory",
    "Install isolated gh-aw CLI",
    "Name the repositories of the onboarding token",
    "Mint the onboarding GitHub App token",
    RECORD,
  ]);
  assert.equal(preSteps(private_.text)[0].id, "factory_token", "the install of a private factory begins with the factory's own read token");
});

test("AC11: the isolated gh-aw CLI is installed at the floor version into its own data home, with the token of the job", (t) => {
  const step = named(preSteps(fleet(t).text), "Install isolated gh-aw CLI");
  assert.deepEqual(step, {
    name: "Install isolated gh-aw CLI",
    env: { GH_TOKEN: "${{ github.token }}", XDG_DATA_HOME: "/tmp/gh-aw-cli" },
    run: "gh extension install github/gh-aw --pin v1.2.2",
  });
});

test("AC11: the App token is minted for the owner of the repository, with two permissions and the repositories that the naming step lists", (t) => {
  const step = named(preSteps(fleet(t).text), "Mint the onboarding GitHub App token");
  assert.deepEqual(step, {
    name: "Mint the onboarding GitHub App token",
    id: "onboard_app_token",
    uses: "actions/create-github-app-token@v2",
    with: {
      "app-id": "${{ vars.APP_CLIENT_ID }}",
      "private-key": "${{ secrets.APP_PRIVATE_KEY }}",
      owner: "${{ github.repository_owner }}",
      repositories: "${{ steps.onboard_repositories.outputs.names }}",
      "permission-contents": "read",
      "permission-actions-variables": "write",
    },
  });
});

test("AC11: the recording step holds the credentials in its own env, and its script names none of them", (t) => {
  const step = named(preSteps(fleet(t).text), RECORD);
  assert.deepEqual(step.env, {
    ...Object.fromEntries(INPUTS.map((name) => [`INPUT_${name.toUpperCase()}`, `\${{ inputs.${name} }}`])),
    APP_CLIENT_ID: "${{ vars.APP_CLIENT_ID }}",
    APP_PRIVATE_KEY: "${{ secrets.APP_PRIVATE_KEY }}",
    GH_TOKEN: "${{ steps.onboard_app_token.outputs.token }}",
    SDLC_GH_AW_DATA_HOME: "/tmp/gh-aw-cli",
    XDG_DATA_HOME: "/tmp/gh-aw-cli",
  });
  assert.equal(/APP_PRIVATE_KEY|GH_TOKEN|APP_CLIENT_ID|GITHUB_ENV|\$\{\{/.test(step.run), false, "the script names no credential, writes no environment file and holds no expression");
  assert.match(step.run, /^set -euo pipefail\nmkdir -p \/tmp\/gh-aw\/agent\nnode --input-type=module -e '/);
  assert.match(step.run, /\nargs=\(--repo "\$INPUT_REPO"\)\n/);
  for (const [name, flag] of [["DOWNSTREAM", "--downstream"], ["STRATEGY", "--strategy"], ["WATCH_URL", "--watch-url"], ["SCHEDULE", "--schedule"], ["MODE", "--mode"], ["INSTRUCTIONS", "--instructions"], ["MANIFEST", "--manifest"]]) {
    assert.ok(step.run.includes(`if [ -n "$INPUT_${name}" ]; then args+=("${flag}=$INPUT_${name}"); fi`), flag);
  }
  assert.match(step.run, /\nnode node_modules\/ai-sdlc-factory\/bin\/sdlc-onboard\.mjs "\$\{args\[@\]\}"$/);
});

test("AC11: no credential reaches the top-level env, the engine, the safe outputs or any other step, and no script writes to $GITHUB_ENV", (t) => {
  const { text } = fleet(t);
  const front = frontmatterOf(text);
  assert.equal("env" in front, false);
  assert.equal(/APP_PRIVATE_KEY|onboard_app_token/.test(JSON.stringify(front.engine)), false, "the engine");
  const holders = front["pre-agent-steps"].filter((step) => /secrets\.APP_PRIVATE_KEY|onboard_app_token\.outputs/.test(JSON.stringify(step.env ?? {})));
  assert.deepEqual(holders.map((step) => step.name), [RECORD], "the one step that runs the command");
  for (const step of front["pre-agent-steps"]) assert.equal(/GITHUB_ENV/.test(step.run ?? ""), false, step.name);
  assert.equal(/GH_TOKEN/.test(JSON.stringify({ ...front, "pre-agent-steps": undefined })), false, "nothing but the pre-agent steps names a GH_TOKEN");
  assert.equal(/secrets\.APP_PRIVATE_KEY/.test(bodyOf(text)), false);
});

test("AC11: the agent's network stays empty and its shell has no gh: the command ran before it, on the runner", (t) => {
  const front = frontmatterOf(fleet(t).text);
  assert.deepEqual(front.network, { allowed: [] });
  assert.equal(front.engine.args, undefined, "no URL permission for the agent");
  assert.deepEqual(front.tools.bash, ["cat", "date", "find", "git", "grep", "head", "ls", "node", "tail", "wc"]);
  assert.deepEqual(frontmatterOf(renderOnboardPayload()).network, { allowed: [] });
});

test("AC11: the prompt says that the command already ran, names it with its flags, and tells the agent to review and propose and not to run it again", (t) => {
  const { text } = fleet(t);
  const body = bodyOf(text);
  assert.match(body, /A step before you has already run the onboarding command on the runner/);
  assert.match(body, /`node node_modules\/ai-sdlc-factory\/bin\/sdlc-onboard\.mjs --repo <repo>`/);
  for (const flag of ["--downstream", "--strategy", "--watch-url", "--schedule", "--mode", "--instructions", "--manifest"]) assert.ok(body.includes(flag), flag);
  assert.match(body, /Do not run it again\./);
  assert.match(body, /`git status` and `git diff`/);
  assert.match(body, /call `noop` and stop/);
  assert.match(body, /Commit the manifest and instruction files, and only those, to the working branch and call `create_pull_request`/);
  assert.match(body, /Never merge\./);
  assert.match(body, /only through the safe output/);
  assert.equal(/^1\. Run `node /m.test(body), false, "no step of the prompt asks the agent to run the command");
});

test("AC11: the payload and the onboarding workflow of a fleet differ only in the bots entry, as before", (t) => {
  const { text } = fleet(t);
  const stripped = text.replace(/^ {2}bots:\n {4}- example-orchestrator\[bot\]\n/m, "");
  assert.equal(stripped, renderOnboardPayload());
});

test("AC11: checkRendered finds nothing to object to in the onboarding workflow, of a fleet and of the payload", (t) => {
  const { files, work } = fleet(t, (manifest) => (manifest.factory = structuredClone(PRIVATE_FACTORY)));
  assert.deepEqual(checkRendered(files, referenceRequest({ engineAuthMode: "copilot-requests" }), work.manifest).filter((entry) => !entry.valid), []);
  assert.deepEqual(checkRendered(new Map([[ONBOARD, renderOnboardPayload()]]), referenceRequest({ engineAuthMode: "copilot-requests" }), work.manifest), [{ file: ONBOARD, valid: true, errors: [] }]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The fleet's own blocks (SPEC-07 AC9): the onboarding workflow takes the root blocks only
// ---------------------------------------------------------------------------------------------------------------------

test("AC9: the onboarding workflow takes the fleet's observability and budgets, never a project's or an edge's", (t) => {
  const { text } = fleet(t, (manifest) => {
    manifest.observability = { otlp: { endpoint: "https://otel.example.net:4318", headerSecrets: { Authorization: "OTLP_TOKEN" } } };
    manifest.budgets = { maxAiCredits: "5K", detectionMaxAiCredits: 300 };
    manifest.projects[0].driftAudit.budgets = { maxAiCredits: 1 };
    manifest.dependencyEdges[0].observability = { otlp: { endpoint: "https://edge.example.net" } };
  });
  const front = frontmatterOf(text);
  assert.deepEqual(front.observability, { otlp: { endpoint: "https://otel.example.net:4318", headers: { Authorization: "${{ secrets.OTLP_TOKEN }}" } } });
  assert.equal(front["max-ai-credits"], "5K");
  assert.equal("max-daily-ai-credits" in front, false);
  assert.deepEqual(front["safe-outputs"]["threat-detection"], { "continue-on-error": false, "max-ai-credits": 300 });
  assert.deepEqual(front.network, { allowed: ["otel.example.net"] }, "the host of the spans, and nothing for the agent's work");
  assert.equal(front.engine.args, undefined);
  assert.equal(text.includes("edge.example.net"), false);
});

test("AC9: without the blocks the onboarding workflow carries no observability or budget key", (t) => {
  const front = frontmatterOf(fleet(t).text);
  for (const key of ["observability", "max-ai-credits", "max-daily-ai-credits"]) assert.equal(key in front, false, key);
  assert.deepEqual(front["safe-outputs"]["threat-detection"], { "continue-on-error": false });
});

// ---------------------------------------------------------------------------------------------------------------------
// The bash of the steps
// ---------------------------------------------------------------------------------------------------------------------

function sandboxOf(t) {
  const box = new BashSandbox();
  t.after(() => box.cleanup());
  return box;
}

const forward = (value) => value.replace(/\\/g, "/");

test("AC11 runtime: the naming step lists the central repository, the repository and the downstream of the central owner, without duplicates", (t) => {
  const step = named(preSteps(fleet(t).text), "Name the repositories of the onboarding token");
  const box = sandboxOf(t);
  const output = path.join(box.root, "github-output");
  const names = (inputs) => {
    fs.writeFileSync(output, "");
    const run = box.run(step.run, { INPUT_REPO: "", INPUT_DOWNSTREAM: "", CENTRAL_REPOSITORY: "orchestrator", REPOSITORY_OWNER: "Example-Owner", GITHUB_OUTPUT: forward(output), ...inputs });
    assert.equal(run.status, 0, run.stderr);
    return fs.readFileSync(output, "utf8");
  };
  assert.equal(names({ INPUT_REPO: "example-owner/node-app", INPUT_DOWNSTREAM: "example-owner/hub" }), "names=orchestrator,node-app,hub\n");
  assert.equal(names({ INPUT_REPO: "EXAMPLE-OWNER/Node-App" }), "names=orchestrator,Node-App\n", "the owner is compared without regard to case");
  assert.equal(names({ INPUT_REPO: "example-owner/orchestrator", INPUT_DOWNSTREAM: "example-owner/orchestrator" }), "names=orchestrator\n", "a name is listed once");
  assert.equal(names({ INPUT_REPO: "other-owner/node-app", INPUT_DOWNSTREAM: "example-owner/hub" }), "names=orchestrator,hub\n", "a token has one owner: another owner's repository is not listed");
  for (const value of ["", "./local/checkout", "../node-app", "/abs/path", "node-app", "example-owner/", "example-owner/a/b", "example-owner/..", "example-owner/.", "https://github.com/example-owner/node-app", "-x/y", "example-owner/a b", "example-owner/a\nb"]) {
    assert.equal(names({ INPUT_REPO: value }), "names=orchestrator\n", JSON.stringify(value));
  }
});

test("AC11 runtime: a hostile repository input is data: nothing is evaluated, and the output holds one line of names", (t) => {
  const step = named(preSteps(fleet(t).text), "Name the repositories of the onboarding token");
  const box = sandboxOf(t);
  const output = path.join(box.root, "github-output");
  fs.writeFileSync(output, "");
  const run = box.run(step.run, {
    INPUT_REPO: 'example-owner/x"; touch PWNED; "',
    INPUT_DOWNSTREAM: "example-owner/$(touch PWNED)",
    CENTRAL_REPOSITORY: "orchestrator",
    REPOSITORY_OWNER: "example-owner",
    GITHUB_OUTPUT: forward(output),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(output, "utf8"), "names=orchestrator\n");
  assert.equal(fs.existsSync(box.path("PWNED")), false);
});

test("AC11 runtime: the recording step runs the command with the arguments of the inputs, in the workspace of the factory install", (t) => {
  const step = named(preSteps(fleet(t).text), RECORD);
  const box = sandboxOf(t);
  const stub = box.path("node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, 'import fs from "node:fs"; fs.writeFileSync(process.env.ARGV_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd().replace(/\\\\/g, "/") }));\n');
  const out = path.join(box.root, "argv.json");
  const run = box.run(step.run, { INPUT_REPO: "example-owner/node-app", INPUT_DOWNSTREAM: "", INPUT_STRATEGY: "auto", INPUT_WATCH_URL: "", INPUT_SCHEDULE: "", INPUT_MODE: "", INPUT_INSTRUCTIONS: "", INPUT_MANIFEST: "", ARGV_OUT: forward(out) });
  assert.equal(run.status, 0, run.stderr);
  const { argv, cwd } = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(argv, ["--repo", "example-owner/node-app", "--strategy=auto"]);
  assert.equal(cwd.endsWith("workspace with spaces"), true, "the command runs from the root of the workspace");
});

test("AC11 runtime: the arguments that the step produces make the real command run to completion: sdlc.yaml and the instructions are written, for a repository and its downstream", async (t) => {
  const preset = presetManifest();
  const central = preset.projects.find((project) => project.projectKey === "orchestrator").repo;
  const [owner] = central.split("/");
  const upstream = `${owner}/node-app`;
  const downstream = `${owner}/edge-ok`;
  // 1. the step, run in bash with a stand-in for the command that records what it was given
  const { text } = fleet(t);
  const step = named(preSteps(text), RECORD);
  const box = sandboxOf(t);
  const stub = box.path("node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, 'import fs from "node:fs"; fs.writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n');
  const out = path.join(box.root, "argv.json");
  const inputs = {
    INPUT_REPO: upstream,
    INPUT_DOWNSTREAM: downstream,
    INPUT_STRATEGY: "content-and-docs-sync",
    INPUT_WATCH_URL: "https://example.com/changelog",
    INPUT_SCHEDULE: "0 7 * * 3",
    INPUT_MODE: "ai-adaptation",
    INPUT_INSTRUCTIONS: "notes/for-the-workflow.md",
    INPUT_MANIFEST: "sdlc.yaml",
  };
  const recorded = box.run(step.run, { ...inputs, ARGV_OUT: forward(out) });
  assert.equal(recorded.status, 0, recorded.stderr);
  const argv = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(argv.length, 9);
  // 2. the real command, in process, against the fake GitHub, with those arguments
  const scenario = await createScenario({
    workspace: { origin: `https://github.com/${central}.git`, manifest: fs.readFileSync(presetAbs("sdlc.yaml"), "utf8") },
    fake: { repos: fixtureRepos({ [upstream]: "node-app", [downstream]: "edge-ok" }) },
  });
  t.after(() => scenario.cleanup());
  scenario.workspace.write("notes/for-the-workflow.md", "Instructions that the workflow hands over as a path.\n");
  const run = await scenario.onboard(argv, { env: scenario.env(scenario.appCredentials()) });
  assert.equal(run.code, 0, run.stderr);
  const data = YAML.parse(scenario.workspace.read("sdlc.yaml"));
  assert.deepEqual(data.projects.slice(-2).map((project) => project.projectKey), ["node-app", "edge-ok"]);
  assert.equal(data.dependencyEdges.at(-1).edgeId, "node-app");
  assert.equal(data.dependencyEdges.at(-1).mode, "ai-adaptation");
  assert.equal(data.projects.find((project) => project.projectKey === "node-app").driftAudit.schedule, "0 7 * * 3");
  assert.ok(scenario.workspace.read("instructions/node-app.md").startsWith("Instructions that the workflow hands over as a path.\n"));
  assert.equal(scenario.gh.calls("aw", "version").length >= 1, true, "the version gate ran the gh aw of the isolated install");
});

test("AC11 runtime: on a GitHub Actions runner, failing readiness checks report doctorStatus fail without failing the onboarding step, while local runs and reconciler failures stay fatal", async (t) => {
  const preset = presetManifest();
  const central = preset.projects.find((project) => project.projectKey === "orchestrator").repo;
  const [owner] = central.split("/");
  const upstream = `${owner}/node-app`;
  const downstream = `${owner}/edge-ok`;
  const manifestText = fs.readFileSync(presetAbs("sdlc.yaml"), "utf8");
  const { text } = fleet(t);
  const step = named(preSteps(text), RECORD);
  const box = sandboxOf(t);
  const stub = box.path("node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, 'import fs from "node:fs"; fs.writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n');
  const out = path.join(box.root, "argv.json");
  const recorded = box.run(step.run, {
    INPUT_REPO: upstream,
    INPUT_DOWNSTREAM: downstream,
    INPUT_STRATEGY: "auto",
    INPUT_WATCH_URL: "",
    INPUT_SCHEDULE: "",
    INPUT_MODE: "",
    INPUT_INSTRUCTIONS: "",
    INPUT_MANIFEST: "sdlc.yaml",
    ARGV_OUT: forward(out),
  });
  assert.equal(recorded.status, 0, recorded.stderr);
  const argv = JSON.parse(fs.readFileSync(out, "utf8"));

  for (const [label, gh] of [
    ["gh aw doctor exits 1", { validateExit: 0, doctorExit: 1 }],
    ["gh aw validate exits 1", { validateExit: 1, doctorExit: 0 }],
    ["both exit 1", { validateExit: 1, doctorExit: 1 }],
  ]) {
    const scenario = await createScenario({
      workspace: { origin: `https://github.com/${central}.git`, manifest: manifestText },
      fake: { repos: fixtureRepos({ [upstream]: "node-app", [downstream]: "edge-ok" }) },
      gh,
    });
    t.after(() => scenario.cleanup());
    const run = await scenario.onboard(argv, { env: scenario.env({ ...scenario.appCredentials(), GITHUB_ACTIONS: "true" }) });
    assert.equal(run.code, 0, `${label}: runner readiness must not abort the onboarding step:\n${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.doctorStatus, "fail", `${label}: report still records doctorStatus fail`);
    assert.deepEqual(
      scenario.gh.log().map((entry) => entry.args.join(" ")).filter((line) => line.startsWith("aw ")),
      ["aw version", "aw validate", "aw doctor"],
      `${label}: both readiness commands still run in order`,
    );
    assert.match(run.stderr, /gh aw (validate|doctor) did not succeed \(exit 1\)/);
    assert.match(run.stderr, /GitHub Actions/i);
    const data = YAML.parse(scenario.workspace.read("sdlc.yaml"));
    assert.deepEqual(data.projects.slice(-2).map((project) => project.projectKey), ["node-app", "edge-ok"], `${label}: manifest updates stay on disk`);
    assert.equal(scenario.workspace.exists("instructions/node-app.md"), true, `${label}: instructions file stays on disk`);
  }

  // Negative controls: local runs (GITHUB_ACTIONS unset or "false") still exit 1 on doctor failure (AC42).
  for (const flag of [undefined, "false"]) {
    const scenario = await createScenario({
      workspace: { origin: `https://github.com/${central}.git`, manifest: manifestText },
      fake: { repos: fixtureRepos({ [upstream]: "node-app", [downstream]: "edge-ok" }) },
      gh: { validateExit: 0, doctorExit: 1 },
    });
    t.after(() => scenario.cleanup());
    const extra = flag === undefined ? scenario.appCredentials() : { ...scenario.appCredentials(), GITHUB_ACTIONS: flag };
    const run = await scenario.onboard(argv, { env: scenario.env(extra) });
    assert.equal(run.code, 1, `GITHUB_ACTIONS=${String(flag)} must preserve AC42 non-zero exit`);
    assert.equal(JSON.parse(run.stdout).doctorStatus, "fail");
  }

  // Negative control: a reconciler failure on the Actions runner is still fatal and rolls back every file.
  const failedReconcile = await createScenario({
    workspace: { origin: `https://github.com/${central}.git`, manifest: manifestText },
    fake: { repos: fixtureRepos({ [upstream]: "node-app", [downstream]: "edge-ok" }) },
    gh: { validateExit: 0, doctorExit: 1 },
    reconcile: () => errorResult(["compile refused"]),
  });
  t.after(() => failedReconcile.cleanup());
  const run = await failedReconcile.onboard(argv, { env: failedReconcile.env({ ...failedReconcile.appCredentials(), GITHUB_ACTIONS: "true" }) });
  assert.notEqual(run.code, 0, "reconciler refusal stays fatal on the runner");
  assert.equal(failedReconcile.workspace.read("sdlc.yaml"), manifestText, "sdlc.yaml was rolled back");
  assert.equal(failedReconcile.workspace.exists("instructions/node-app.md"), false, "instructions file was rolled back");
  assert.deepEqual(
    failedReconcile.gh.log().map((entry) => entry.args.join(" ")).filter((line) => line.startsWith("aw ")),
    ["aw version"],
    "readiness does not run after a failed reconcile",
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// The real compiler (opt-in)
// ---------------------------------------------------------------------------------------------------------------------

test("AC11 real compiler: the onboarding workflow compiles under gh aw compile --strict: of a public factory, of a private one, with the blocks, and as the payload", { skip: SKIP_REAL_GH_AW }, (t) => {
  assertGhAwAtLeast("1.2.2");
  const variants = [
    fleet(t).files,
    fleet(t, (manifest) => (manifest.factory = structuredClone(PRIVATE_FACTORY))).files,
    fleet(t, (manifest) => {
      manifest.observability = { otlp: { endpoint: "https://otel.example.net:4318", headerSecrets: { Authorization: "OTLP_TOKEN" }, ifMissing: "warn" } };
      manifest.budgets = { maxAiCredits: "5K", maxDailyAiCredits: 50000, detectionMaxAiCredits: 400 };
    }).files,
    new Map([[ONBOARD, renderOnboardPayload()]]),
  ];
  for (const files of variants) {
    const only = new Map([[ONBOARD, files.get(ONBOARD)]]);
    const outcome = compileStrict(t, only, { actionsLock: ACTIONS_LOCK });
    assert.equal(outcome.results.length, 1, outcome.stderr);
    assert.deepEqual(outcome.results.filter((entry) => entry.valid !== true), []);
    assert.equal(outcome.code, 0, outcome.stderr);
  }
});

test("AC11 real compiler: strict mode is what asks the token step for its repositories: without them the workflow is refused", { skip: SKIP_REAL_GH_AW }, (t) => {
  assertGhAwAtLeast("1.2.2");
  const front = frontmatterOf(fleet(t).text);
  delete named(front["pre-agent-steps"], "Mint the onboarding GitHub App token").with.repositories;
  const text = `---\n${YAML.stringify(front, { lineWidth: 0, indent: 2, aliasDuplicateObjects: false, minContentWidth: 0 })}---\n\n${bodyOf(fleet(t).text)}\n`;
  const outcome = compileStrict(t, new Map([[ONBOARD, text]]), { actionsLock: ACTIONS_LOCK });
  assert.match(outcome.results.flatMap((entry) => entry.errors).join("\n"), /actions\/create-github-app-token in job "agent" has no explicit repositories input/);
});
