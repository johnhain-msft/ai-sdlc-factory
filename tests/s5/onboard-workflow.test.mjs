// AC53: .github/workflows/sdlc-onboard.md, whose only writer is src/reconcile.mjs (SPEC-01 AC56) and which S5 tests as rendered, is a gh-aw
// workflow that dispatches with one input per flag of bin/sdlc-onboard.mjs, is compiled by gh-aw >= 1.2.2 in strict mode with every action pinned,
// runs the installed factory's onboarding command itself, on the runner and before the agent starts (SPEC-07 AC11), mints its App token from vars.APP_CLIENT_ID and
// secrets.APP_PRIVATE_KEY, opens its pull request through safe-outputs.create-pull-request with auto-merge: false, and never echoes the App private key. What the
// workflow needs in order to run that command (the gh aw CLI, the npm dependencies, the App credentials in the environment of the step that runs it) is the OQ51
// test below, which passes now that the workflow renders them. The real compiler check is opt-in (SDLC_REAL_GH_AW=1) because it needs the gh-aw CLI.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ONBOARD_USAGE } from "../../bin/lib/cli-flags.mjs";
import { ghEnvironment } from "../../bin/lib/gh-runner.mjs";
import { MIN_GH_AW_VERSION, compareVersions, isAcceptableVersion, parseVersion } from "../../bin/lib/ghaw-version.mjs";
import { presetAbs, presetManifest } from "../helpers/preset.mjs";
import { useStrictOnlyAwJson } from "../helpers/real-gh-aw.mjs";
import { REPO_ROOT, createScenario, fixtureRepos } from "./helpers/harness.mjs";

const WORKFLOW = ".github/workflows/sdlc-onboard.md";
const LOCK = ".github/workflows/sdlc-onboard.lock.yml";
const ONBOARD_COMMAND = "node node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs";
const source = fs.readFileSync(presetAbs(WORKFLOW), "utf8");
const lockText = fs.readFileSync(presetAbs(LOCK), "utf8");
const [, frontText, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
const front = YAML.parse(frontText);
const lock = YAML.parse(lockText);
const INPUT_NAMES = ["repo", "downstream", "strategy", "watch_url", "schedule", "mode", "instructions", "manifest"];
const steps = Object.entries(lock.jobs).flatMap(([job, definition]) => (definition.steps ?? []).map((step) => ({ job, ...step })));

test("AC53: the workflow dispatches manually with exactly one input per flag of bin/sdlc-onboard.mjs", () => {
  assert.deepEqual(Object.keys(front.on).filter((key) => key !== "bots"), ["workflow_dispatch"], "workflow_dispatch is the only trigger (bots is the allowlist of the rendered on: block)");
  assert.deepEqual(Object.keys(front.on.workflow_dispatch.inputs), INPUT_NAMES);
  for (const [name, input] of Object.entries(front.on.workflow_dispatch.inputs)) {
    assert.equal(input.type, "string", name);
    assert.equal(typeof input.description, "string", name);
  }
  const flags = [...ONBOARD_USAGE.matchAll(/--([a-z]+(?:-[a-z]+)*)/g)].map((match) => match[1].replace(/-/g, "_"));
  assert.deepEqual([...new Set(flags)].sort(), [...INPUT_NAMES].sort(), "the inputs are exactly the flags that the command documents");
});

test("AC53: the lock file dispatches with the same eight inputs (the compiler adds its own aw_context)", () => {
  const dispatch = lock.on?.workflow_dispatch ?? lock[true]?.workflow_dispatch;
  assert.deepEqual(Object.keys(dispatch.inputs).filter((name) => name !== "aw_context").sort(), [...INPUT_NAMES].sort());
});

test("AC53: the instructions name the installed factory's onboarding command and every flag, say that a step before the agent already ran it, and tell the agent not to run it again", () => {
  assert.ok(body.includes(ONBOARD_COMMAND));
  assert.equal(body.includes("node bin/sdlc-onboard.mjs"), false, "the prompt does not use a fleet-local engine path");
  for (const flag of ["--repo", "--downstream", "--strategy", "--watch-url", "--schedule", "--mode", "--instructions", "--manifest"]) assert.ok(body.includes(flag), flag);
  assert.match(body, /already run the onboarding command on the runner/);
  assert.match(body, /Do not run it again\./);
  assert.equal(/\b1\. Run `node /.test(body), false, "no step of the prompt tells the agent to run the command: it has no App credentials, no gh aw CLI and no network in its sandbox");
  const record = front["pre-agent-steps"].find((step) => step.name === "Record the onboarding inputs");
  for (const name of INPUT_NAMES) assert.ok(Object.values(record.env).includes(`\${{ inputs.${name} }}`), `${name} is handed to the run`);
  assert.ok(record.run.includes(`${ONBOARD_COMMAND} "\${args[@]}"`), "the step that records the inputs runs the command");
  for (const flag of ["--downstream", "--strategy", "--watch-url", "--schedule", "--mode", "--instructions", "--manifest"]) assert.ok(record.run.includes(`"${flag}=`), `${flag} is passed for a non-empty input`);
});

test("AC53: the dispatch inputs reach a step only through env, never interpolated into a shell command", () => {
  for (const step of front["pre-agent-steps"]) assert.equal(/\$\{\{\s*inputs\./.test(step.run ?? ""), false, step.name);
  for (const step of steps.filter((entry) => typeof entry.run === "string")) assert.equal(/\$\{\{\s*inputs\./.test(step.run), false, `${step.job}: ${step.name}`);
});

test("AC53: the App token is minted from vars.APP_CLIENT_ID and secrets.APP_PRIVATE_KEY, for the checkout, for the safe outputs and for the onboarding command", () => {
  for (const app of [front.checkout[0]["github-app"], front["safe-outputs"]["github-app"]]) {
    assert.equal(app["client-id"], "${{ vars.APP_CLIENT_ID }}");
    assert.equal(app["private-key"], "${{ secrets.APP_PRIVATE_KEY }}");
  }
  const minting = steps.filter((step) => /^actions\/create-github-app-token@[0-9a-f]{40}$/.test(step.uses ?? ""));
  assert.ok(minting.length >= 3, "the checkout, the safe outputs, and the token step of the onboarding command");
  for (const step of minting) {
    // the steps that the compiler adds name the client id as `client-id`; the step of the onboarding command, like the cascade's, names it as `app-id`
    assert.equal(step.with["client-id"] ?? step.with["app-id"], "${{ vars.APP_CLIENT_ID }}");
    assert.equal(step.with["private-key"], "${{ secrets.APP_PRIVATE_KEY }}");
  }
});

test("AC53: the pull request is opened through safe-outputs.create-pull-request with auto-merge: false, and the instructions say never merge", () => {
  const pr = front["safe-outputs"]["create-pull-request"];
  assert.strictEqual(pr["auto-merge"], false);
  assert.equal(pr.max, 1);
  assert.ok(pr.labels.includes("needs-review"), "a human reviews it");
  assert.equal(pr["protected-files"].policy, "blocked");
  assert.match(body, /Never merge\./);
  assert.match(body, /only through the safe output/);
  assert.match(source, /auto-merge: false/);
  assert.equal(/auto-merge:\s*true/.test(source), false);
  assert.equal(/auto-merge:\s*true/.test(lockText), false);
  assert.equal(front.permissions.contents, "read", "the agent job itself cannot write");
});

test("AC53: no step echoes secrets.APP_PRIVATE_KEY: it appears only as the private-key input of the App-token action, in the redaction step, and in the environment of the one step that runs the onboarding command", () => {
  // SPEC-07 AC11(v) amended this test on purpose: the onboarding command resolves the App's slug with a signed JWT, so the step that runs it holds the key in its own
  // `env`. The exception is as narrow as the need: that one step, by name and by the command it runs, under the name APP_PRIVATE_KEY, and never in its script.
  const runsTheCommand = (step) => step.name === "Record the onboarding inputs" && /bin\/sdlc-onboard\.mjs/.test(step.run ?? "");
  const holdersOfTheKeyInEnv = [];
  for (const step of steps) {
    if (typeof step.run === "string") assert.equal(/APP_PRIVATE_KEY/.test(step.run), false, `${step.job}: ${step.name} mentions APP_PRIVATE_KEY in its script`);
    const holders = [step.with, step.env].filter(Boolean).flatMap((block) => Object.entries(block).filter(([, value]) => /secrets\.APP_PRIVATE_KEY/.test(String(value))));
    for (const [key] of holders) {
      const mints = /^actions\/create-github-app-token@/.test(step.uses ?? "") && key === "private-key";
      const redacts = key === "SECRET_APP_PRIVATE_KEY" && step.env?.GH_AW_SECRET_NAMES !== undefined;
      const runs = runsTheCommand(step) && key === "APP_PRIVATE_KEY" && step.env?.APP_PRIVATE_KEY === "${{ secrets.APP_PRIVATE_KEY }}";
      assert.ok(mints || redacts || runs, `${step.job}: ${step.name} passes the private key as ${key}`);
      if (runs) holdersOfTheKeyInEnv.push(`${step.job}: ${step.name}`);
    }
  }
  assert.equal(holdersOfTheKeyInEnv.length, 1, `exactly one step holds the key in its environment: ${holdersOfTheKeyInEnv.join(", ")}`);
  for (const line of lockText.split("\n")) {
    if (/secrets\.APP_PRIVATE_KEY/.test(line)) assert.equal(/\b(echo|printf|cat)\b/.test(line), false, line);
  }
  assert.equal(/secrets\.APP_PRIVATE_KEY/.test(body), false);
});

test("AC53: the credentials of the onboarding command reach nothing but the step that runs it: not the top-level env, the engine, the agent's network or shell, or $GITHUB_ENV", () => {
  assert.equal("env" in front, false, "no top-level env");
  assert.equal(JSON.stringify(front.engine).includes("APP_PRIVATE_KEY"), false);
  assert.equal(JSON.stringify(front.engine).includes("onboard_app_token"), false);
  assert.deepEqual(front.network, { allowed: [] }, "the agent reaches no host: the command ran on the runner");
  assert.equal(front.tools.bash.includes("gh"), false, "the agent's shell has no gh");
  assert.equal(front.tools.bash.includes("curl"), false);
  const holders = front["pre-agent-steps"].filter((step) => JSON.stringify(step).includes("onboard_app_token.outputs.token"));
  assert.deepEqual(holders.map((step) => step.name), ["Record the onboarding inputs"], "the minted token is read by one step only");
  for (const step of steps.filter((entry) => typeof entry.run === "string")) assert.equal(/GITHUB_ENV/.test(step.run) && /TOKEN|PRIVATE_KEY/.test(step.run), false, `${step.job}: ${step.name} writes a credential to $GITHUB_ENV`);
  for (const step of front["pre-agent-steps"]) assert.equal(/GITHUB_ENV/.test(step.run ?? ""), false, step.name);
});

test("AC53: the onboarding token is scoped by an explicit repositories input that names the central repository and the two repositories of the dispatch, and carries two permissions", () => {
  const minting = front["pre-agent-steps"].find((step) => step.id === "onboard_app_token");
  assert.deepEqual(minting.with, {
    "app-id": "${{ vars.APP_CLIENT_ID }}",
    "private-key": "${{ secrets.APP_PRIVATE_KEY }}",
    owner: "${{ github.repository_owner }}",
    repositories: "${{ steps.onboard_repositories.outputs.names }}",
    "permission-contents": "read",
    "permission-actions-variables": "write",
  });
  assert.equal(Object.keys(minting.with).filter((key) => key.startsWith("permission-")).length, 2, "no permission beyond the two");
  const naming = front["pre-agent-steps"].find((step) => step.id === "onboard_repositories");
  assert.deepEqual(Object.keys(naming.env), ["INPUT_REPO", "INPUT_DOWNSTREAM", "CENTRAL_REPOSITORY", "REPOSITORY_OWNER"]);
  assert.equal(/\$\{\{/.test(naming.run), false, "the inputs reach the program through the environment");
  assert.equal(front["pre-agent-steps"].indexOf(naming) < front["pre-agent-steps"].indexOf(minting), true, "the names exist before the token that needs them");
});

test("AC53: the workflow is compiled by gh-aw >= 1.2.2 in strict mode, and every action that it uses, the gh-aw runtime setup included, is pinned to a commit SHA", () => {
  const metadata = JSON.parse(/^# gh-aw-metadata: (.*)$/m.exec(lockText)[1]);
  assert.ok(compareVersions(parseVersion(metadata.compiler_version), parseVersion(MIN_GH_AW_VERSION)) >= 0, `compiled with gh-aw ${metadata.compiler_version}`);
  assert.equal(metadata.strict, true, "compiled in strict mode");
  const setups = steps.filter((step) => /^github\/gh-aw-actions\/setup@/.test(step.uses ?? ""));
  assert.ok(setups.length >= 1);
  for (const step of setups) {
    assert.match(step.uses, /^github\/gh-aw-actions\/setup@[0-9a-f]{40}$/, "pinned to a full commit SHA");
    const comment = new RegExp(`${step.uses.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} # (v\\S+)`).exec(lockText);
    assert.ok(comment && compareVersions(parseVersion(comment[1]), parseVersion(MIN_GH_AW_VERSION)) >= 0, `the pin is documented as ${comment?.[1]}`);
    // This step is the gh-aw runtime of the compiled job: it copies the runtime scripts into runner.temp. It does not install the `gh aw` CLI, so
    // it is not evidence that bin/sdlc-onboard.mjs (whose first act is `gh aw version`) can run in the workflow: see the OQ51 test below.
    assert.equal(step.name, "Setup Scripts");
    assert.match(step.with.destination, /gh-aw\/actions$/);
  }
  for (const step of steps.filter((entry) => entry.uses)) assert.match(step.uses, /^[^@]+@[0-9a-f]{40}$|^\.\//, `${step.uses} is pinned`);
});

/**
 * What a workflow needs, beyond its dispatch inputs, to run the installed onboarding command (OQ51): the gh aw CLI at >= 1.2.2 (the version gate of AC6
 * runs it first), the npm dependencies, a step that runs the command with the App credentials in its environment (AC17), and, when no step runs
 * it so that the agent has to, network access to the GitHub API. Returns what is missing.
 * @param {{ steps: object[], allowedHosts: string[] }} workflow every step of every job, and the network.allowed of the frontmatter
 */
function missingToRunTheCommand({ steps, allowedHosts }) {
  const installsCli = (step) =>
    /^github\/gh-aw(?:-actions)?\/(?:actions\/)?setup-cli@[0-9a-f]{40}$/.test(step.uses ?? "")
      ? isAcceptableVersion(step.with?.version)
      : isAcceptableVersion(/gh extension install github\/gh-aw(?:@|\s+--pin\s+)(\S+)/.exec(step.run ?? "")?.[1]);
  const holdsCredentials = (step) => /vars\.APP_CLIENT_ID/.test(String(step.env?.APP_CLIENT_ID ?? "")) && /secrets\.APP_PRIVATE_KEY/.test(String(step.env?.APP_PRIVATE_KEY ?? ""));
  const runners = steps.filter((step) => /bin\/sdlc-onboard\.mjs/.test(step.run ?? ""));
  const missing = [];
  if (!steps.some(installsCli)) missing.push("a pinned step that installs the gh aw CLI at >= 1.2.2 (the version gate of AC6 runs `gh aw version` first)");
  if (!steps.some((step) => /\bnpm (?:ci|install)\b/.test(step.run ?? ""))) missing.push("a step that installs the npm dependencies (yaml, libsodium-wrappers)");
  if (runners.length === 0) missing.push(`a step that runs \`${ONBOARD_COMMAND}\``);
  if (!steps.some(holdsCredentials)) missing.push("APP_CLIENT_ID and APP_PRIVATE_KEY in the environment of the step that runs the command (AC17)");
  if (runners.length === 0 && !allowedHosts.some((host) => host === "api.github.com" || host === "github")) {
    missing.push(`network access to the GitHub API for the command (the agent runs with network.allowed ${JSON.stringify(allowedHosts)})`);
  }
  return missing;
}

// OQ51 (resolved by SPEC-07 AC11): SPEC-01 AC56 rendered the onboarding workflow without any of the things that its own instruction needs. It renders them now, in
// the steps that run before the agent: the gh aw CLI, the npm dependencies, and the step that runs the command with the App credentials in its environment. This used
// to be a TODO test that failed against the rendered workflow.
test(
  "AC53 (OQ51, resolved): the dispatched workflow can run the installed onboarding command: it installs the gh aw CLI and the dependencies, and a step that runs the command holds the App credentials",
  () => {
    assert.deepEqual(missingToRunTheCommand({ steps, allowedHosts: front.network?.allowed ?? [] }), [], "the rendered workflow cannot run its own instruction");
  },
);

test("AC53: the OQ51 check is not vacuous: it names what a workflow lacks, accepts a workflow that has every prerequisite, and finds nothing missing in the rendered one", () => {
  const complete = [
    { uses: `github/gh-aw/actions/setup-cli@${"a".repeat(40)}`, with: { version: "v1.2.2" } },
    { run: "npm ci --ignore-scripts" },
    { run: `${ONBOARD_COMMAND} --repo x/y`, env: { APP_CLIENT_ID: "${{ vars.APP_CLIENT_ID }}", APP_PRIVATE_KEY: "${{ secrets.APP_PRIVATE_KEY }}" } },
  ];
  assert.deepEqual(missingToRunTheCommand({ steps: complete, allowedHosts: [] }), []);
  assert.deepEqual(missingToRunTheCommand({ steps: [complete[0], ...complete.slice(1)].map((step) => (step.with ? { ...step, with: { version: "v1.2.3" } } : step)), allowedHosts: [] }), [], "a newer CLI passes");
  assert.deepEqual(
    missingToRunTheCommand({ steps: [{ run: "gh extension install github/gh-aw --pin v1.2.2" }, ...complete.slice(1)], allowedHosts: [] }),
    [],
    "a pinned `gh extension install` is an installation too",
  );

  const NAMES = [[/installs the gh aw CLI/, "cli"], [/npm dependencies/, "dependencies"], [/a step that runs/, "runner"], [/APP_CLIENT_ID/, "credentials"], [/network access/, "network"]];
  const lacks = (steps, allowedHosts = []) => missingToRunTheCommand({ steps, allowedHosts }).map((entry) => NAMES.find(([pattern]) => pattern.test(entry))[1]);
  assert.deepEqual(lacks([{ ...complete[0], with: { version: "v1.2.1" } }, ...complete.slice(1)]), ["cli"], "a CLI older than 1.2.2 does not count");
  assert.deepEqual(lacks([{ ...complete[0], with: { version: "v1.0.1" } }, ...complete.slice(1)]), ["cli"], "the floor of the releases before 0.3.0 does not count");
  assert.deepEqual(lacks([{ run: "gh extension install github/gh-aw@v0.86.2" }, ...complete.slice(1)]), ["cli"], "an old pin does not count");
  const runtime = { uses: `github/gh-aw-actions/setup@${"c".repeat(40)}`, with: { destination: "${{ runner.temp }}/gh-aw/actions" } };
  assert.deepEqual(lacks([runtime, ...complete.slice(1)]), ["cli"], "the pinned gh-aw runtime setup that every compiled job runs is not the CLI install (the stand-in that this test once accepted)");
  assert.deepEqual(lacks(complete.slice(0, 1).concat(complete.slice(2))), ["dependencies"], "no dependency install");
  assert.deepEqual(lacks([...complete.slice(0, 2), { ...complete[2], env: {} }]), ["credentials"], "no credentials in the environment of the runner");
  const minting = { uses: `actions/create-github-app-token@${"b".repeat(40)}`, with: { "client-id": "${{ vars.APP_CLIENT_ID }}", "private-key": "${{ secrets.APP_PRIVATE_KEY }}" } };
  assert.deepEqual(lacks([...complete.slice(0, 2), minting, { run: ONBOARD_COMMAND }]), ["credentials"], "the token-minting inputs are not an environment");
  assert.deepEqual(lacks(complete.slice(0, 2)), ["runner", "credentials", "network"], "no step runs the command: the agent would, with no network");
  assert.deepEqual(lacks(complete.slice(0, 2), ["api.github.com"]), ["runner", "credentials"], "unless the agent may reach the GitHub API");

  // the workflow that is rendered today has every prerequisite, and has it without opening any host to the agent
  const missing = missingToRunTheCommand({ steps, allowedHosts: front.network?.allowed ?? [] });
  assert.deepEqual(missing, [], `the rendered workflow lacks:\n${missing.join("\n")}`);
  assert.deepEqual(front.network?.allowed ?? [], [], "a step on the runner runs the command, so the agent needs no network");
  assert.deepEqual(
    lacks(steps.filter((step) => !/Record the onboarding inputs/.test(step.name ?? ""))),
    ["runner", "credentials", "network"],
    "without the step that records the inputs the rendered workflow lacks the command, its credentials and (with no network) the agent's only route to it",
  );
});

test("AC53: S5 does not write the workflow: nothing under bin/ names the onboarding workflow or its lock file", () => {
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(path.join(REPO_ROOT, "bin"));
  for (const file of files) assert.equal(/sdlc-onboard\.(md|lock\.yml)/.test(fs.readFileSync(file, "utf8")), false, `${file} names the rendered onboarding workflow`);
});

// This runs the CLI in process on the host, with fake App credentials in its environment: it covers the mapping of the eight inputs to the flags
// and the result of the command, not the environment of the dispatched workflow (the steps that give the command its environment are the OQ51 test above).
test("AC53: running the command with every input that the workflow offers succeeds and records each of them", async () => {
  const preset = presetManifest();
  const central = preset.projects.find((project) => project.projectKey === "orchestrator").repo;
  const [owner] = central.split("/");
  const upstream = `${owner}/node-app`;
  const downstream = `${owner}/edge-ok`;
  const scenario = await createScenario({
    workspace: { origin: `https://github.com/${central}.git`, manifest: fs.readFileSync(presetAbs("sdlc.yaml"), "utf8") },
    fake: { repos: fixtureRepos({ [upstream]: "node-app", [downstream]: "edge-ok" }) },
  });
  try {
    scenario.workspace.write("notes/for-the-workflow.md", "Instructions that the workflow hands over as a path.\n");
    const argv = [
      "--repo", upstream,
      "--downstream", downstream,
      "--strategy", "content-and-docs-sync",
      "--watch-url", "https://example.com/changelog",
      "--schedule", "0 7 * * 3",
      "--mode", "ai-adaptation",
      "--instructions", "notes/for-the-workflow.md",
      "--manifest", "sdlc.yaml",
    ];
    const run = await scenario.onboard(argv, { env: scenario.env(scenario.appCredentials()) });
    assert.equal(run.code, 0, run.stderr);
    const data = YAML.parse(scenario.workspace.read("sdlc.yaml"));
    const project = data.projects.find((entry) => entry.projectKey === "node-app");
    assert.equal(project.driftAudit.upkeepStrategy, "content-and-docs-sync");
    assert.equal(project.driftAudit.schedule, "0 7 * * 3");
    assert.equal(project.driftAudit.knowledgeSources.watchUrls[0].url, "https://example.com/changelog");
    assert.equal(data.dependencyEdges.at(-1).mode, "ai-adaptation");
    assert.deepEqual(data.projects.slice(-2).map((entry) => entry.projectKey), ["node-app", "edge-ok"]);
    assert.equal(data.dependencyEdges.at(-1).edgeId, "node-app");
    assert.deepEqual({
      ...data,
      projects: data.projects.slice(0, -2),
      dependencyEdges: data.dependencyEdges.slice(0, -1),
    }, preset, "every existing top-level block, project and edge survives onboarding");
    assert.ok(scenario.workspace.read("instructions/node-app.md").startsWith("Instructions that the workflow hands over as a path.\n"));
    for (const flag of ["--downstream", "--strategy", "--watch-url", "--schedule", "--mode", "--instructions", "--manifest"]) assert.ok(argv.includes(flag));
  } finally {
    await scenario.cleanup();
  }
});

// --- the real compiler (opt-in) --------------------------------------------------------------------------------------------

test("AC53: gh aw compile --strict --purge --json exits 0 for sdlc-onboard.md and reproduces its committed lock after the documented Checks-permission adaptation", { skip: process.env.SDLC_REAL_GH_AW === "1" ? false : "set SDLC_REAL_GH_AW=1 to run the real gh-aw compiler (it needs the gh-aw CLI, version 1.2.2 or newer)" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-s5-compile-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    fs.cpSync(presetAbs(".github"), path.join(root, ".github"), { recursive: true });
    useStrictOnlyAwJson(root);
    fs.copyFileSync(presetAbs("sdlc.yaml"), path.join(root, "sdlc.yaml"));
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "core.autocrlf=false", "commit", "-q", "-m", "baseline"], { cwd: root });
    const outcome = spawnSync("gh", ["aw", "compile", "--strict", "--purge", "--json"], { cwd: root, env: ghEnvironment(process.env), encoding: "utf8", shell: process.platform === "win32" });
    assert.equal(outcome.status, 0, `${outcome.stdout}\n${outcome.stderr}`);
    const results = JSON.parse(outcome.stdout);
    const own = results.filter((entry) => /sdlc-onboard\.md$/.test(entry.workflow ?? entry.file ?? ""));
    assert.ok(own.length >= 1, "the compiler reported on sdlc-onboard.md");
    for (const entry of own) assert.deepEqual(entry.errors ?? [], []);
    const compiled = fs.readFileSync(path.join(root, LOCK), "utf8").replace(/\r\n/g, "\n");
    // Raw gh-aw output requests Checks; reconcile deliberately removes only that ungranted permission.
    const adapted = compiled.replace(/^[ \t]*permission-checks: read\n/gm, "");
    assert.equal(adapted, lockText.replace(/\r\n/g, "\n"), "only permission-checks: read may differ from the committed lock");
    fs.writeFileSync(path.join(root, LOCK), adapted);
    assert.doesNotThrow(() => execFileSync("git", ["diff", "--exit-code", "--", LOCK], { cwd: root }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
