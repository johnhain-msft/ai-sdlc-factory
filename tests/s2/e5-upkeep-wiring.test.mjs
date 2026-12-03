// SPEC-07 AC16: the E5 scanners are wired end to end, and the workflows that do not use them are what they were.
//
//  - prepare-run.mjs takes an optional --upkeep-strategy (one of the four values of the enum) and records it as an eighth key of run-context.json; without the flag it writes the seven keys it always wrote;
//  - the renderer passes the project's upkeepStrategy to prepare-run in every drift workflow, and for the two strategies that have a scanner it adds one pre-agent step, right after the snapshot and
//    before the upload of the watch index (the scanner writes the two files that those steps produce and keep);
//  - the prompt fragments, the built-in guidance and the `## What changed since the last run` section say the same thing about the work list, and the fragments and the built-in text are one text.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { run as prepare } from "../../src/drift/prepare-run.mjs";
import { run as scanDependencies } from "../../src/drift/scan-dependencies.mjs";
import { run as scanCodeQuality } from "../../src/drift/scan-code-quality.mjs";
import { STRATEGY_SCANNERS, UPKEEP_STRATEGIES } from "../../src/lib/upkeep-strategies.mjs";
import { renderFleet } from "../../src/reconcile.mjs";
import { createWorkspace, referenceRequest } from "../helpers/mini-fleet.mjs";
import { abs, copyFixture, fixture, forceRemove, listTree, parseWorkflow, readText, renderIn, tempDir, writeTree } from "./helpers/fixtures.mjs";
import { createRepo } from "./helpers/git-fixture.mjs";
import { invoke } from "./helpers/run-script.mjs";
import { cleanEnv } from "./helpers/stub-server.mjs";

const SCHEMA = JSON.parse(readText(abs("schemas", "sdlc.schema.json")));
const AGENT_DIR = "/tmp/gh-aw/agent";
const SNAPSHOT = "Snapshot watched sources and package manifests";
const UPLOAD = "Upload the watch index";
const projectOf = (manifest, key) => manifest.projects.find((project) => project.projectKey === key);

/** Renders the mini fleet with `docs-site` set to a strategy: the parsed drift and implementation workflows of that project. */
function render(t, strategy) {
  const work = createWorkspace(t, { mutate: (manifest) => (projectOf(manifest, "docs-site").driftAudit.upkeepStrategy = strategy) });
  const result = renderFleet(referenceRequest(), { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  return { drift: parseWorkflow(result.files.get(".github/workflows/drift-docs-site.md")), implement: parseWorkflow(result.files.get(".github/workflows/implement-docs-site.md")) };
}
const namesOf = (workflow) => workflow.frontmatter["pre-agent-steps"].map((step) => step.name ?? step.uses);

// ---- prepare-run --------------------------------------------------------------------------------------------------------------------------

const CONFIGURED = "example-owner/example-target";
let root;
let workspace;
let counter = 0;

before(() => {
  root = tempDir("sdlc-s2-e5-wiring-");
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  createRepo({ "README.md": "target\n" }, { dir: path.join(workspace, "example-target") });
});
after(() => forceRemove(root));

const prepareRun = (args, extra = {}) => {
  const out = path.join(root, `out-${(counter += 1)}`);
  return invoke(prepare, ["--out", out, "--target-repo", CONFIGURED, "--correlation-id", "c1", ...args], { env: cleanEnv({ GITHUB_WORKSPACE: workspace, CONFIGURED_TARGET_REPO: CONFIGURED, ...extra }), cwd: root }).then((result) => ({ ...result, out }));
};
const contextOf = (out) => JSON.parse(fs.readFileSync(path.join(out, "run-context.json"), "utf8"));
const SEVEN = ["baseSha", "checkout", "correlation_id", "dry_run", "extra_instructions", "target_repo", "version"];

test("AC16: prepare-run without --upkeep-strategy writes the seven keys that it always wrote and nothing else", async () => {
  const result = await prepareRun([]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(Object.keys(contextOf(result.out)).sort(), SEVEN);
  assert.deepEqual(listTree(result.out), ["run-context.json"]);
  const dry = await prepareRun(["--dry-run", "true"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(listTree(dry.out), ["dry-run-proposal.json", "run-context.json"]);
  assert.deepEqual(Object.keys(contextOf(dry.out)).sort(), SEVEN);
});

test("AC16: with --upkeep-strategy, any of the four values is accepted and recorded as the eighth key, and the other seven are what they were", async () => {
  const baseline = contextOf((await prepareRun([])).out);
  for (const strategy of UPKEEP_STRATEGIES) {
    const result = await prepareRun(["--upkeep-strategy", strategy]);
    assert.equal(result.code, 0, `${strategy}: ${result.stderr}`);
    const context = contextOf(result.out);
    assert.deepEqual(Object.keys(context).sort(), [...SEVEN, "upkeep_strategy"].sort(), strategy);
    assert.equal(context.upkeep_strategy, strategy);
    const { upkeep_strategy: ignored, ...rest } = context;
    assert.deepEqual(rest, baseline, "the seven keys do not depend on the flag");
    assert.deepEqual(listTree(result.out), ["run-context.json"], "and no file is added");
  }
  const withFlagAfter = await prepareRun(["--upkeep-strategy=custom", "--dry-run", "true"]);
  assert.equal(withFlagAfter.code, 0, withFlagAfter.stderr);
  assert.equal(contextOf(withFlagAfter.out).upkeep_strategy, "custom", "the --name=value form too");
  assert.deepEqual(listTree(withFlagAfter.out), ["dry-run-proposal.json", "run-context.json"]);
});

test("AC16: --upkeep-strategy must be one of the four values of the upkeepStrategy enum: anything else, an empty value too, is a usage error before anything is written", async () => {
  for (const bad of ["", " ", "nope", "Custom", "custom ", "content-and-docs", "content-and-docs-sync,custom", "--dry-run"]) {
    const result = await prepareRun(["--upkeep-strategy", bad]);
    assert.equal(result.code, 2, JSON.stringify(bad));
    assert.match(result.stderr, /^prepare-run: --upkeep-strategy must be one of content-and-docs-sync, dependency-and-pattern-modernization, code-quality-and-improvement-scan, custom, got /, JSON.stringify(bad));
    assert.equal(fs.existsSync(result.out), false, "nothing is written");
  }
  const missingValue = await invoke(prepare, ["--out", path.join(root, "x"), "--upkeep-strategy"], { env: cleanEnv({ GITHUB_WORKSPACE: workspace, CONFIGURED_TARGET_REPO: CONFIGURED }), cwd: root });
  assert.equal(missingValue.code, 2);
});

test("AC16: the list of strategies of the code is the enum of the manifest schema, and each scanner is a script of the package", () => {
  assert.deepEqual([...UPKEEP_STRATEGIES], SCHEMA.definitions.driftAudit.properties.upkeepStrategy.enum);
  assert.deepEqual(Object.keys(STRATEGY_SCANNERS).sort(), ["code-quality-and-improvement-scan", "dependency-and-pattern-modernization"]);
  for (const scanner of Object.values(STRATEGY_SCANNERS)) assert.ok(fs.existsSync(abs(...scanner.script.split("/"))), scanner.script);
});

// ---- the rendered workflows ----------------------------------------------------------------------------------------------------------------

test("AC16: every drift workflow passes the upkeepStrategy of its project to prepare-run, whichever strategy it is, and its implementation workflow does not", (t) => {
  for (const strategy of UPKEEP_STRATEGIES) {
    const { drift, implement } = render(t, strategy);
    const step = drift.frontmatter["pre-agent-steps"].find((candidate) => candidate.name === "Prepare run context");
    assert.match(step.run, new RegExp(` --dry-run "\\$DRY_RUN" --upkeep-strategy ${strategy}$`), `${strategy}: after --dry-run and before anything that stages`);
    const implementStep = implement.frontmatter["pre-agent-steps"].find((candidate) => candidate.name === "Prepare run context");
    assert.equal(implementStep.run.includes("--upkeep-strategy"), false, `${strategy}: the implementation workflow is unchanged`);
  }
});

test("AC16: dependency-and-pattern-modernization and code-quality-and-improvement-scan add their scanner after the snapshot and before the upload of the watch index; the other two strategies add nothing", (t) => {
  const base = ["Prepare run context", "Deduplicate open pull requests", "Find the watch index of the previous run", SNAPSHOT, UPLOAD];
  const expected = {
    "content-and-docs-sync": base,
    custom: base,
    "dependency-and-pattern-modernization": [...base.slice(0, 4), "Build dependency and pattern modernization work list", UPLOAD],
    "code-quality-and-improvement-scan": [...base.slice(0, 4), "Build code quality and improvement work list", UPLOAD],
  };
  for (const strategy of UPKEEP_STRATEGIES) {
    const { drift, implement } = render(t, strategy);
    const names = namesOf(drift).filter((name) => !/^(?:actions\/|Install the factory)/.test(name));
    assert.deepEqual(names, expected[strategy], strategy);
    assert.equal(namesOf(implement).some((name) => /work list/.test(name)), false, `${strategy}: the implementation workflow runs no scanner`);
  }
  const dependency = render(t, "dependency-and-pattern-modernization").drift.frontmatter["pre-agent-steps"];
  const scanner = dependency.find((step) => step.name === "Build dependency and pattern modernization work list");
  assert.equal(scanner.run, `node "$GITHUB_WORKSPACE/src/drift/scan-dependencies.mjs" --out ${AGENT_DIR} --checkout docs-site --previous ${AGENT_DIR}/previous`);
  assert.deepEqual(Object.keys(scanner).sort(), ["name", "run"], "no environment, no secret, no condition: it runs in a dry run too, because the agent of a dry run needs the list");
  const quality = render(t, "code-quality-and-improvement-scan").drift.frontmatter["pre-agent-steps"];
  assert.equal(quality.find((step) => step.name === "Build code quality and improvement work list").run, `node "$GITHUB_WORKSPACE/src/drift/scan-code-quality.mjs" --out ${AGENT_DIR} --checkout docs-site`);
});

test("AC16: the scanner writes the two files that the steps around it make and keep: the one that the snapshot wrote for the agent, and the one that the upload keeps for the next run", (t) => {
  const steps = render(t, "dependency-and-pattern-modernization").drift.frontmatter["pre-agent-steps"];
  const upload = steps.find((step) => step.name === UPLOAD);
  assert.equal(upload.with.path, `${AGENT_DIR}/sources/watch-index.json`, "what the next run compares with");
  assert.equal(upload.if, "inputs.dry_run != true", "a dry run keeps nothing");
  assert.ok(steps.findIndex((step) => step.name === SNAPSHOT) + 1 === steps.findIndex((step) => /^Build /.test(step.name ?? "")), "right after the snapshot");
  assert.ok(steps.findIndex((step) => /^Build /.test(step.name ?? "")) + 1 === steps.findIndex((step) => step.name === UPLOAD), "right before the upload");
});

test("AC16: the commands that the renderer writes are the ones that the scripts take: both scanners run on the arguments of their step", async (t) => {
  const directory = tempDir("sdlc-s2-e5-steps-");
  try {
    writeTree(directory, {
      "docs-site/package.json": '{ "name": "t", "dependencies": { "a": "^1.0.0" } }\n',
      "docs-site/src/a.js": "export const a = 1; // TODO\n",
    });
    const argumentsOf = (step, script) => step.run.slice(step.run.indexOf(`${script}"`) + script.length + 1).trim().split(/\s+/).map((token) => (token === AGENT_DIR ? path.join(directory, "agent") : token === `${AGENT_DIR}/previous` ? path.join(directory, "agent", "previous") : token));
    const env = cleanEnv({ GITHUB_WORKSPACE: directory });
    const dependency = render(t, "dependency-and-pattern-modernization").drift.frontmatter["pre-agent-steps"].find((step) => /scan-dependencies/.test(step.run ?? ""));
    const first = await invoke(scanDependencies, argumentsOf(dependency, "scan-dependencies.mjs"), { env, cwd: directory });
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(listTree(path.join(directory, "agent")), ["sources/changes.md", "sources/dependency-scan.json", "sources/watch-index.json"]);
    const quality = render(t, "code-quality-and-improvement-scan").drift.frontmatter["pre-agent-steps"].find((step) => /scan-code-quality/.test(step.run ?? ""));
    const second = await invoke(scanCodeQuality, argumentsOf(quality, "scan-code-quality.mjs"), { env, cwd: directory });
    assert.equal(second.code, 0, second.stderr);
    assert.ok(readText(path.join(directory, "agent", "sources", "changes.md")).startsWith("# Code quality and improvement work list\n"));
    assert.ok(fs.existsSync(path.join(directory, "agent", "sources", "code-quality-scan.json")));
  } finally {
    forceRemove(directory);
  }
});

// ---- the prompt --------------------------------------------------------------------------------------------------------------------------------

const FRAGMENT = (strategy) => readText(abs("prompts", "drift", `strategy-${strategy}.md`));

test("AC16: the guidance in the fragments, in the renderer and in the committed prompts is one text, and each E5 fragment sends the agent to the work list in changes.md", async () => {
  for (const strategy of Object.keys(STRATEGY_SCANNERS)) {
    const fragment = FRAGMENT(strategy);
    assert.ok(fragment.startsWith(`## Upkeep strategy: ${strategy}\n\n`));
    assert.ok(fragment.includes(`${AGENT_DIR}/sources/changes.md`), `${strategy}: the work list is in changes.md`);
    const directory = copyFixture(`strategy-${strategy}`);
    try {
      assert.equal(fs.existsSync(path.join(directory, "prompts")), false, "a workspace without prompts/drift/ uses the built-in text");
      const rendered = await renderIn(directory);
      const body = parseWorkflow(rendered.files.get([...rendered.files.keys()].find((file) => /\/drift-[^/]+\.md$/.test(file)))).body;
      assert.ok(body.includes(fragment.trim()), `${strategy}: the built-in guidance is the fragment, to the letter`);
    } finally {
      forceRemove(directory);
    }
  }
});

test("AC16: the first paragraph of `## What changed since the last run` tells the agent what the work list of its strategy holds, and for the other two strategies it is the text that it always was", (t) => {
  const heading = "## What changed since the last run\n\n";
  const paragraph = (body) => body.slice(body.indexOf(heading) + heading.length).split("\n\n")[0];
  const dependency = paragraph(render(t, "dependency-and-pattern-modernization").drift.body);
  for (const text of ["`/tmp/gh-aw/agent/sources/changes.md`", "`## Manifest diff`", "`## Outdated & pattern modernization candidates`", "`## Lockfile advisory & hygiene signals`", "`/tmp/gh-aw/agent/sources/dependency-scan.json`", "<!-- watched-sources:begin -->", "<!-- watched-sources:end -->"]) {
    assert.ok(dependency.includes(text), text);
  }
  const quality = paragraph(render(t, "code-quality-and-improvement-scan").drift.body);
  for (const text of ["`/tmp/gh-aw/agent/sources/changes.md`", "`## Test coverage gaps`", "`## Static-analysis findings`", "`## Lint and maintainability debt`", "`/tmp/gh-aw/agent/sources/code-quality-scan.json`", "<!-- watched-sources:begin -->"]) {
    assert.ok(quality.includes(text), text);
  }
  const ALWAYS =
    "Start with `/tmp/gh-aw/agent/sources/changes.md`. It compares this run's snapshots with the watch index of the last successful run (its first line names that run, or says that there is none and why) and lists the changelog, feed and release entries that are new since then, each once with the sources that list it, the pages and cited pages whose text changed, with the files of this repository that cite them, and the sources that could not be fetched.";
  for (const strategy of ["content-and-docs-sync", "custom"]) assert.equal(paragraph(render(t, strategy).drift.body), ALWAYS, strategy);
  for (const strategy of UPKEEP_STRATEGIES) {
    const body = render(t, strategy).drift.body;
    assert.ok(body.includes("That list is your work list, and every item of it gets a decision."), `${strategy}: the rest of the section is the same for every strategy`);
    assert.ok(body.includes("When a source's first page lists none of the entries that the baseline knew"), strategy);
  }
});
