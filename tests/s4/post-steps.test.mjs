// AC20, AC66, AC68, AC69, AC72 and AC77: the rendered post-steps of the three AI workflows, executed in bash on local checkouts. Each step runs in its own bash process, fed
// only by the GITHUB_ENV lines of the steps before it, exactly as the runner does; the helper commands are the real ones, npm is a recording stand-in.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, readText, writeFiles } from "./helpers/fixtures.mjs";
import { SOURCE_FILES, commandOf, downstreamName, factoryDirectory, fileIn, json, pathsOf, postRunChecks, verifyGate } from "./helpers/example-world.mjs";
import { commitInDownstream, createRun } from "./helpers/runtime.mjs";
import { AI, edgeOf, lockOf, presetManifest, workflowOf } from "./helpers/workflows.mjs";

const CONTENT = AI.find((spec) => pathsOf(spec).sourceManifest);
const PIPELINES = AI.find((spec) => pathsOf(spec).capture);
const postOf = (spec) => workflowOf(spec).frontmatter["post-steps"];
const named = (spec, pattern) => postOf(spec).find((step) => pattern.test(String(step.name ?? "")));
const HELPER = (spec) => `node --frozen-intrinsics "$GITHUB_WORKSPACE/${factoryDirectory(presetManifest())}/src/verify-immutable-gates.mjs" --downstream "$GITHUB_WORKSPACE/${downstreamName(spec)}" --base "$BASE_SHA" --workflow ${spec.id}`;
const PROVENANCE_CHECK = /committed provenance records upstream_sha/;
const DRY_RUN_STEP = /^Prepare the checks of a dry run$/;
const CLEAN = /status --porcelain/;
const preStatuses = (run) => run.pre().map(() => 0);

/** A run whose pre-agent-steps have run and whose agent has done the deterministic sequence of its prompt: a provenance bump, committed. */
function bumped(spec, options = {}) {
  const run = createRun(spec, { sourceChanged: false, inputs: { on_commit_only_advance: "bump-provenance" }, ...options });
  assert.deepEqual(run.runPre().map((result) => result.status), preStatuses(run), `${spec.id}: the pre-agent-steps`);
  const agent = run.agentRuns();
  assert.equal(agent.status, 0, `${spec.id}: ${agent.stdout}${agent.stderr}`);
  return run;
}
/** A run whose agent has done nothing: the pre-agent-steps only. */
function idle(spec, options = {}) {
  const run = createRun(spec, { sourceChanged: false, ...options });
  assert.deepEqual(run.runPre().map((result) => result.status), preStatuses(run), `${spec.id}: the pre-agent-steps`);
  return run;
}
/** What the agent of a dry run runs: the commands of the prompt but the last two, which add and commit. */
const withoutCommit = (run) => run.promptCommands().split("\n").filter((line) => !/^git (?:add|commit) /.test(line)).join("\n");
/** The first post-step (the revision hand-off), which a later step needs; it records the head of the moment. */
function handOff(run) {
  const result = run.step(run.post()[0]);
  assert.equal(result.status, 0, result.stderr);
  return result;
}
/** One named post-step, run after the hand-off (so that it sees the head as it is now). */
function check(run, spec, pattern, extra = {}) {
  handOff(run);
  const step = named(spec, pattern);
  assert.ok(step, `${spec.id}: a post-step named ${pattern}`);
  return run.step(step, extra);
}
const showJson = (run, file) => JSON.parse(git(run.downstream, ["show", `HEAD:${file}`]).stdout);

test("AC68: the post-steps are the hand-off, artifact upload, preparation of a dry run, installed helper, every declared verification command and then the post-run checks, in that order", () => {
  for (const spec of AI) {
    const steps = postOf(spec);
    const [first, upload, dryRun, helper, ...rest] = steps;
    assert.ok(first.run.includes('BASE_SHA="$(cat /tmp/gh-aw/base-sha.txt)"'), spec.id);
    assert.ok(first.run.includes('[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]') && first.run.includes("exit 1"), `${spec.id}: BASE_SHA must be 40 lowercase hex before it is appended`);
    assert.ok(first.run.includes(`AGENT_HEAD_SHA="$(git -C "$GITHUB_WORKSPACE/${downstreamName(spec)}" rev-parse HEAD)"`), spec.id);
    assert.ok(first.run.includes('{"baseSha":"$BASE_SHA","headSha":"$AGENT_HEAD_SHA"}'), spec.id);
    assert.ok(first.run.includes('{ echo "BASE_SHA=$BASE_SHA"; echo "AGENT_HEAD_SHA=$AGENT_HEAD_SHA"; } >> "$GITHUB_ENV"'), spec.id);
    assert.deepEqual(upload, { name: "Upload the cascade revisions", uses: "actions/upload-artifact@v4", with: { name: "sdlc-cascade-shas-${{ github.run_id }}", path: "/tmp/gh-aw/cascade-shas.json", "if-no-files-found": "error" } }, spec.id);
    assert.match(dryRun.name, DRY_RUN_STEP, spec.id);
    assert.equal(helper.run, HELPER(spec), `${spec.id}: the helper, with the workflow's id`);
    const commands = verifyGate(spec).map(commandOf);
    rest.slice(0, commands.length).forEach((step, index) => {
      if (commands[index].includes("status --porcelain")) assert.ok(step.run.includes(commands[index]) && step.run.includes("exit 1"), `${spec.id}: the clean-tree check`);
      else assert.equal(step.run, commands[index], `${spec.id}: command ${index + 1}`);
    });
    assert.equal(rest.slice(0, commands.length).length, commands.length, `${spec.id}: no verification command is missing`);
    const checks = rest.slice(commands.length);
    assert.equal(checks.length, postRunChecks(spec).length, `${spec.id}: every post-run check follows verification`);
    for (const step of checks) assert.match(step.name, /^post-run check: /);
    assert.match(checks.at(-1).name, /the upstream checkout stays read-only/, `${spec.id}: the upstream check is the last (AC77)`);
  }
});

test("AC68: a full run: every post-step passes after a provenance bump, each one in its own bash process, and the six variables are set in every step after the first without being ambient", () => {
  for (const spec of AI) {
    const run = bumped(spec);
    try {
      const results = run.runPost();
      assert.deepEqual(results.map((result) => result.status), results.map(() => 0), `${spec.id}: ${JSON.stringify(results.filter((result) => result.status !== 0))}`);
      assert.equal(results.length, postOf(spec).length, `${spec.id}: every step ran`);
      const env = run.box.environment();
      for (const name of ["BASE_SHA", "AGENT_HEAD_SHA", "UPSTREAM_SHA", "PREVIOUS_SHA", "BRANCH_NAME", "UPSTREAM_DIR"]) assert.ok(env[name], `${spec.id}: ${name} is in the GITHUB_ENV lines`);
      assert.equal(env.AGENT_HEAD_SHA, run.head());
      assert.notEqual(env.AGENT_HEAD_SHA, env.BASE_SHA);
      assert.deepEqual(JSON.parse(readText(path.join(run.box.artifacts, "cascade-shas.json"))), { baseSha: run.baseSha, headSha: run.head() }, `${spec.id}: cascade-shas.json`);
      const calls = run.calls();
      for (const command of verifyGate(spec)) {
        const expected = /\b(?:npm|npx) .+$/.exec(command)?.[0];
        if (expected) assert.ok(calls.includes(expected), `${spec.id}: ${expected} ran`);
      }
    } finally {
      run.cleanup();
    }
  }
  // not ambient: a process that is not fed the GITHUB_ENV lines does not see them (the rendered steps would fail on an unbound variable)
  const run = idle(CONTENT);
  try {
    const names = ["BASE_SHA", "AGENT_HEAD_SHA", "UPSTREAM_SHA", "PREVIOUS_SHA", "BRANCH_NAME", "UPSTREAM_DIR"];
    const bare = run.script(names.map((name) => `printf '%s=[%s]\\n' ${name} "\${${name}-unset}"`).join("\n"), Object.fromEntries(names.map((name) => [name, undefined])));
    assert.equal(bare.status, 0, bare.stderr);
    for (const name of names) assert.ok(bare.stdout.includes(`${name}=[unset]`), `${name} is not ambient`);
    const check = run.box.environment();
    assert.ok(names.filter((name) => name !== "AGENT_HEAD_SHA").every((name) => check[name]), "the pre-agent-steps exported what the later steps read");
    assert.equal(check.AGENT_HEAD_SHA, undefined, "AGENT_HEAD_SHA exists only after the hand-off step");
  } finally {
    run.cleanup();
  }
});

test("AC68: a base-sha.txt that is not 40 lowercase hexadecimal characters exits 1 and appends nothing to GITHUB_ENV", () => {
  const run = idle(CONTENT);
  try {
    const before = fs.readFileSync(run.box.envFile, "utf8");
    for (const damaged of ["abc123\n", `${run.baseSha.toUpperCase()}\n`, `${run.baseSha}\nINJECTED=yes\n`, ""]) {
      fs.writeFileSync(path.join(run.box.artifacts, "base-sha.txt"), damaged);
      const result = run.step(run.post()[0]);
      assert.equal(result.status, 1, JSON.stringify(damaged));
      assert.match(result.stderr, /base-sha\.txt must hold 40 lowercase hexadecimal characters/);
      assert.equal(fs.readFileSync(run.box.envFile, "utf8"), before, `${JSON.stringify(damaged)}: nothing was appended`);
      assert.equal(fs.existsSync(path.join(run.box.artifacts, "cascade-shas.json")), false, "and no hand-off file was written");
    }
  } finally {
    run.cleanup();
  }
});

test("AC68/AC72: a stale bundle (a provenance bump committed without the rebuilt public files) fails the clean-tree check that follows the rebuild", () => {
  const run = idle(CONTENT);
  try {
    const paths = pathsOf(CONTENT);
    const provenance = showJson(run, paths.provenance);
    commitInDownstream(run, { [paths.provenance]: json({ ...provenance, commit: run.upstreamSha }) });
    const results = run.runPost();
    const failed = results.at(-1);
    assert.equal(failed.status, 1, JSON.stringify(results.map((result) => [result.name, result.status])));
    assert.match(failed.name, /status --porcelain/);
    assert.match(failed.stderr, /worktree is not clean:/);
    assert.ok(failed.stderr.includes(` M ${paths.generated}`), failed.stderr);
  } finally {
    run.cleanup();
  }
});

test("a dry run whose agent left a complete adaptation uncommitted passes every post-step of a real run, and still says that the agent committed nothing", () => {
  for (const spec of AI) {
    const run = idle(spec, { inputs: { dry_run: "true", on_commit_only_advance: "bump-provenance" } });
    try {
      const agent = run.script(withoutCommit(run));
      assert.equal(agent.status, 0, `${spec.id}: ${agent.stdout}${agent.stderr}`);
      assert.equal(run.head(), run.baseSha, `${spec.id}: the agent committed nothing`);
      assert.notEqual(run.porcelain(), "", `${spec.id}: and left its changes in the worktree`);
      const results = run.runPost();
      assert.deepEqual(results.filter((result) => result.status !== 0), [], spec.id);
      assert.equal(results.length, postOf(spec).length, `${spec.id}: every step ran`);
      assert.equal(run.box.environment().AGENT_HEAD_SHA, run.baseSha, spec.id);
      assert.deepEqual(JSON.parse(readText(path.join(run.box.artifacts, "cascade-shas.json"))), { baseSha: run.baseSha, headSha: run.baseSha }, spec.id);
    } finally {
      run.cleanup();
    }
  }
});

test("a dry run fails on what a real run would refuse: output that was not rebuilt, files outside the allowed ones and an adaptation that does not record the revision", () => {
  const run = idle(CONTENT, { inputs: { dry_run: "true" } });
  try {
    const paths = pathsOf(CONTENT);
    const started = fs.readFileSync(run.box.envFile, "utf8");
    // the revision is recorded where the edge and its generated files read it, and nothing is rebuilt from it
    const bump = Object.fromEntries([paths.provenance, paths.inputProvenance].map((file) => [file, json({ ...showJson(run, file), commit: run.upstreamSha })]));
    const beside = `${path.posix.dirname(paths.provenance)}/notes.txt`;
    for (const [label, files, step, message] of [
      ["output that was not rebuilt", bump, CLEAN, ` M ${paths.generated}`],
      ["a file beside the allowed ones", { ...bump, [beside]: "a note of the agent\n" }, DRY_RUN_STEP, `path outside the allowed files: ${beside}`],
      ["a file where the edge writes nothing", { "stray.txt": "left behind\n" }, CLEAN, "?? stray.txt"],
      ["an adaptation that does not record the revision", { "README.md": "an edit of the agent\n" }, DRY_RUN_STEP, `the adaptation did not record ${run.upstreamSha}`],
    ]) {
      git(run.downstream, ["reset", "--quiet", "--hard", run.baseSha]);
      git(run.downstream, ["clean", "--quiet", "--force", "-d"]);
      run.box.writeEnv(started);
      writeFiles(run.downstream, files);
      const failed = run.runPost().at(-1);
      assert.equal(failed.status, 1, label);
      assert.match(failed.name, step, label);
      assert.ok(failed.stderr.includes(message), `${label}: ${failed.stderr}`);
    }
  } finally {
    run.cleanup();
  }
});

test("a dry run fails when the agent reported that it could not do the task; a real run leaves the report to finalize_poll_state and the edits alone", () => {
  for (const spec of AI) {
    const run = idle(spec, { inputs: { dry_run: "true" } });
    try {
      for (const types of ["report_incomplete", "noop,report_incomplete", "missing_tool", "report_missing_data,noop", ""]) {
        run.outputTypes = types;
        const refused = check(run, spec, DRY_RUN_STEP);
        assert.equal(refused.status, 1, `${spec.id}: ${types}`);
        assert.ok(refused.stderr.includes(`it reported ${types || "nothing"},`), refused.stderr);
      }
      run.outputTypes = "noop";
      assert.equal(check(run, spec, DRY_RUN_STEP).status, 0, `${spec.id}: a noop is no such report`);
    } finally {
      run.cleanup();
    }
    // where the types come from in the compiled workflow: the step that the agent job publishes them from, ahead of the post-steps
    const { agent } = lockOf(spec).jobs;
    assert.equal(agent.outputs.output_types, "${{ steps.collect_output.outputs.output_types }}", spec.id);
    const source = agent.steps.findIndex((step) => step.id === "collect_output");
    assert.ok(source >= 0 && source < agent.steps.findIndex((step) => DRY_RUN_STEP.test(step.name)), spec.id);
  }
  const real = idle(CONTENT, { inputs: { dry_run: "false" } });
  try {
    real.outputTypes = "report_incomplete";
    fs.writeFileSync(path.join(real.downstream, "README.md"), "an edit of the agent\n");
    assert.equal(check(real, CONTENT, DRY_RUN_STEP).status, 0);
    assert.equal(real.head(), real.baseSha, "nothing was committed");
    assert.equal(check(real, CONTENT, CLEAN).status, 1, "so the uncommitted edit still fails the clean-tree check");
  } finally {
    real.cleanup();
  }
});

test("AC20: the helper step is the exact command of each workflow, and an edit to a locked file makes it exit 1, names the file and stops the post-steps there", () => {
  for (const spec of AI) {
    assert.equal(named(spec, /verify-immutable-gates/).run, HELPER(spec), spec.id);
    const dirty = bumped(spec);
    try {
      const locked = edgeOf(spec).immutableGates.zeroDiffPaths.find((file) => path.posix.extname(file));
      commitInDownstream(dirty, { [locked]: `${readText(fileIn(dirty.downstream, locked))}\n// an agent edit\n` });
      const results = dirty.runPost();
      const last = results.at(-1);
      assert.equal(last.status, 1, JSON.stringify(results.map((result) => [result.name, result.status])));
      assert.match(last.name, /verify-immutable-gates/);
      assert.match(last.stdout, /"status":"violation"/);
      assert.ok(last.stdout.includes(JSON.stringify(locked)), last.stdout);
      assert.equal(results.length, 4, `${spec.id}: the hand-off, the upload, the dry-run step and the helper ran, and nothing after the failed helper`);
    } finally {
      dirty.cleanup();
    }
  }
});

test("AC72: a failing typecheck, lint, test, site or browser gate and a dirty worktree each exit non-zero in post-steps", () => {
  const run = bumped(CONTENT);
  try {
    handOff(run);
    for (const command of verifyGate(CONTENT).filter((command) => command.startsWith("npm ") && !/\bbuild/.test(command)).map((command) => command.slice("npm ".length))) {
      const step = postOf(CONTENT).find((candidate) => candidate.run === `npm ${command}`);
      assert.ok(step, command);
      assert.equal(run.step(step).status, 0, `${command} passes when nothing fails`);
      const result = run.step(step, { STUB_NPM_FAIL: command, STUB_NPM_FAIL_RC: "3" });
      assert.equal(result.status, 3, `${command}: ${result.stderr}`);
    }
    const browserCommand = verifyGate(CONTENT).find((command) => command.startsWith("npx "));
    const browserStep = postOf(CONTENT).find((candidate) => candidate.run === browserCommand);
    assert.ok(browserStep, "browser gate");
    assert.equal(run.step(browserStep).status, 0, "browser gate passes when nothing fails");
    const failedBrowser = run.step(browserStep, { STUB_NPX_FAIL: browserCommand.slice("npx ".length), STUB_NPX_FAIL_RC: "3" });
    assert.equal(failedBrowser.status, 3, `browser gate: ${failedBrowser.stderr}`);
    fs.writeFileSync(path.join(run.downstream, "README.md"), "uncommitted\n");
    const status = postOf(CONTENT).find((step) => String(step.run ?? "").includes("status --porcelain") && String(step.run).includes("exit 1"));
    assert.equal(run.step(status).status, 1);
  } finally {
    run.cleanup();
  }
});

test("AC66: a failed declared build or run capture stops the deterministic sequence before a commit, and failed capture leaves the recorded data unchanged", () => {
  for (const spec of AI) {
    const run = idle(spec);
    try {
      const command = edgeOf(spec).buildCommands.find((command) => command.startsWith("npm "));
      const agent = run.agentRuns({ STUB_NPM_FAIL: command.slice("npm ".length), STUB_NPM_FAIL_RC: "3" });
      assert.equal(agent.status, 3, agent.stdout + agent.stderr);
      assert.equal(run.head(), run.baseSha, `${spec.id}: nothing was committed after the failed build`);
      assert.notEqual(run.porcelain(), "", `${spec.id}: the accepted provenance remains uncommitted`);
    } finally {
      run.cleanup();
    }
  }
  const run = idle(PIPELINES);
  try {
    const data = fileIn(run.downstream, pathsOf(PIPELINES).runData);
    const before = readText(data);
    const beforeCalls = run.calls().length;
    const failed = run.agentRuns({ STUB_CAPTURE_RC: "3" });
    assert.equal(failed.status, 3, failed.stderr);
    assert.equal(readText(data), before, "failed capture did not publish data");
    assert.equal(run.head(), run.baseSha, "failed capture did not commit");
    assert.deepEqual(run.calls().slice(beforeCalls), [`capture ${pathsOf(PIPELINES).capture}`], "nothing after capture ran");
  } finally {
    run.cleanup();
  }
});

test("AC69: the content check rejects unparseable or stale provenance, a stale accepted-source revision and changed source hashes, and accepts a complete bump", () => {
  const run = bumped(CONTENT);
  try {
    const paths = pathsOf(CONTENT);
    assert.equal(check(run, CONTENT, PROVENANCE_CHECK).status, 0, "a complete bump");
    const good = showJson(run, paths.provenance);

    commitInDownstream(run, { [paths.provenance]: "{ not json" });
    const unparseable = check(run, CONTENT, PROVENANCE_CHECK);
    assert.equal(unparseable.status, 1);
    assert.match(unparseable.stderr, /provenance file is missing or unparseable/);

    commitInDownstream(run, { [paths.provenance]: json({ ...good, commit: run.previousSha }) });
    const old = check(run, CONTENT, PROVENANCE_CHECK);
    assert.equal(old.status, 1);
    assert.match(old.stderr, /stale provenance: provenance\.json commit/);

    commitInDownstream(run, { [paths.provenance]: json(good) });
    assert.equal(check(run, CONTENT, PROVENANCE_CHECK).status, 0, "restored");
    const inputs = showJson(run, paths.inputProvenance);
    commitInDownstream(run, { [paths.inputProvenance]: json({ ...inputs, commit: run.previousSha }) });
    const staleInput = check(run, CONTENT, PROVENANCE_CHECK);
    assert.equal(staleInput.status, 1);
    assert.ok(staleInput.stderr.includes(`${path.posix.basename(paths.inputProvenance)} commit`), staleInput.stderr);
    commitInDownstream(run, { [paths.inputProvenance]: json(inputs) });
    const manifest = showJson(run, paths.sourceManifest);
    commitInDownstream(run, { [paths.sourceManifest]: json({ ...manifest, _provenance: { ...manifest._provenance, commit: run.previousSha } }) });
    const stale = check(run, CONTENT, PROVENANCE_CHECK);
    assert.equal(stale.status, 1);
    assert.ok(stale.stderr.includes(`stale provenance: ${path.posix.basename(paths.sourceManifest)} _provenance.commit`), stale.stderr);

    commitInDownstream(run, { [paths.sourceManifest]: json(manifest) });
    assert.equal(check(run, CONTENT, PROVENANCE_CHECK).status, 0, "restored again");
    writeFiles(run.upstream, { [SOURCE_FILES[2]]: `${readText(fileIn(run.upstream, SOURCE_FILES[2]))}\nChanged after the accept.\n` });
    const drifted = check(run, CONTENT, PROVENANCE_CHECK);
    assert.equal(drifted.status, 1, drifted.stdout + drifted.stderr);
    assert.match(drifted.stdout, /"status":"drift"/);
  } finally {
    run.cleanup();
  }
});

test("AC69: the single-provenance edges require the exact provenance object, and pass for it", () => {
  for (const spec of AI.filter((spec) => !pathsOf(spec).sourceManifest)) {
    const run = bumped(spec);
    try {
      assert.equal(check(run, spec, PROVENANCE_CHECK).status, 0, `${spec.id}: the exact object`);
      for (const [label, content] of [
        ["an unparseable file", "{ nope"],
        ["the old commit", JSON.stringify({ repository: spec.upstreamRepo, commit: run.previousSha }, null, 2)],
        ["an extra key", JSON.stringify({ repository: spec.upstreamRepo, commit: run.upstreamSha, extra: true }, null, 2)],
        ["another repository", JSON.stringify({ repository: "example-org/other-source", commit: run.upstreamSha }, null, 2)],
      ]) {
        commitInDownstream(run, { [spec.provenanceFile]: `${content}\n` });
        assert.equal(check(run, spec, PROVENANCE_CHECK).status, 1, `${spec.id}: ${label}`);
      }
      commitInDownstream(run, { [spec.provenanceFile]: json({ repository: spec.upstreamRepo, commit: run.upstreamSha }) });
      assert.equal(check(run, spec, PROVENANCE_CHECK).status, 0, `${spec.id}: restored`);
    } finally {
      run.cleanup();
    }
  }
});

test("AC69: when the agent committed nothing (AGENT_HEAD_SHA == BASE_SHA) the provenance check does not run its comparison", () => {
  for (const spec of AI) {
    const run = idle(spec);
    try {
      assert.equal(check(run, spec, PROVENANCE_CHECK).status, 0, spec.id);
    } finally {
      run.cleanup();
    }
  }
});

test("AC77: the upstream checkout must print nothing for git status at the end: a dirtied checkout exits 1, a clean one exits 0, and the check is the last step", () => {
  for (const spec of AI) {
    assert.match(postOf(spec).at(-1).name, /the upstream checkout stays read-only/, spec.id);
    const run = idle(spec);
    try {
      handOff(run);
      const step = postOf(spec).at(-1);
      assert.equal(run.step(step).status, 0, `${spec.id}: clean`);
      const source = fileIn(run.upstream, SOURCE_FILES[0]);
      const before = readText(source);
      fs.writeFileSync(source, "an edit in the upstream checkout\n");
      assert.equal(run.step(step).status, 1, `${spec.id}: an edited file`);
      fs.writeFileSync(source, before);
      fs.writeFileSync(path.join(run.upstream, "stray.txt"), "an untracked file\n");
      assert.equal(run.step(step).status, 1, `${spec.id}: an untracked file`);
      fs.renameSync(path.join(run.upstream, "stray.txt"), path.join(run.box.root, "retained-stray.txt"));
      writeFiles(run.upstream, { ".github/workflows/x.lock.yml": "recompiled: true\n" });
      assert.equal(run.step(step).status, 1, `${spec.id}: a recompiled lock file`);
    } finally {
      run.cleanup();
    }
  }
});
