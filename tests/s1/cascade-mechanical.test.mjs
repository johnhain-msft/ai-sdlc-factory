// AC32 and AC34: the mechanical cascade workflows of the example fleet.
import assert from "node:assert/strict";
import test from "node:test";
import { renderFleet } from "../../src/reconcile.mjs";
import { abs, customJobsOf, edgeOf, minimalManifest, mutate, parseWorkflow, PRESET_ROOT, presetManifest, readText, readWorkflow, referenceRequest, toYaml, withRequest } from "./helpers/fixtures.mjs";
import { createWorkspace } from "./helpers/workspace.mjs";

const NAME = "cascade-mechanical-docs-to-hub.md";
const W = ".github/workflows";
const request = referenceRequest();
const preset = presetManifest();
const edge = edgeOf(preset, "docs-to-hub");
const APP = { "client-id": "${{ vars.APP_CLIENT_ID }}", "private-key": "${{ secrets.APP_PRIVATE_KEY }}" };
const scoped = (...repositories) => ({ ...APP, repositories });

const committed = readWorkflow(NAME);
const fresh = parseWorkflow(renderFleet(request, { cwd: PRESET_ROOT }).files.get(`${W}/${NAME}`));
const { frontmatter } = committed;

test("AC32: the committed file and the golden file equal the fresh render byte for byte", () => {
  const text = renderFleet(request, { cwd: PRESET_ROOT }).files.get(`${W}/${NAME}`);
  assert.equal(readText(abs(W, NAME)), text);
  assert.equal(readText(abs(".github", "workflows", NAME)), text);
});

test("AC32: the self-cascade into the hub equals its committed golden file and its fresh render", () => {
  const selfEdge = edgeOf(preset, "orchestrator-to-hub");
  const name = `cascade-mechanical-${selfEdge.edgeId}.md`;
  const text = renderFleet(request, { cwd: PRESET_ROOT }).files.get(`${W}/${name}`);
  assert.equal(readText(abs(W, name)), text);
  assert.equal(readText(abs(".github", "workflows", name)), text);
  const self = readWorkflow(name);
  assert.equal(self.frontmatter.concurrency.group, `sdlc-state-${selfEdge.upstreamKey}`);
  assert.deepEqual(self.frontmatter.checkout.map((entry) => entry.repository), [selfEdge.downstreamRepo, selfEdge.upstreamRepo]);
  assert.deepEqual(self.frontmatter["safe-outputs"]["create-pull-request"]["allowed-files"], selfEdge.allowedFiles);
  for (const command of selfEdge.importCommands) assert.ok(self.body.includes(command.replaceAll("<checkout>", '"$UPSTREAM_DIR"')));
  assert.ok(self.body.includes(selfEdge.branchName));
});

test("AC32: concurrency is the workflow-level sdlc-state group of the upstream key", () => {
  assert.deepEqual(frontmatter.concurrency, { group: `sdlc-state-${edge.upstreamKey}`, "cancel-in-progress": false });
});

test("AC32: on carries on.bots and exactly the eight string workflow_dispatch inputs of the mechanical dispatch", () => {
  assert.deepEqual(Object.keys(frontmatter.on).sort(), ["bots", "workflow_dispatch"]);
  assert.deepEqual(frontmatter.on.bots, [`${request.appSlug}[bot]`]);
  const inputs = frontmatter.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), [
    "correlation_id", "downstream_repo", "dry_run", "previous_sha", "upstream_etag", "upstream_pr_number", "upstream_repo", "upstream_sha",
  ]);
  for (const [name, input] of Object.entries(inputs)) assert.equal(input.type, "string", name);
});

test("AC32: permissions are the read-only set of AC22 and an engine key is rendered", () => {
  assert.deepEqual(frontmatter.permissions, { contents: "read", issues: "read", "pull-requests": "read" });
  assert.ok(frontmatter.engine);
  assert.deepEqual(frontmatter.network, { allowed: [] });
});

test("AC32: checkout holds the downstream (current) and the upstream pinned to upstream_sha, each with github-app credentials scoped to its own repository", () => {
  assert.deepEqual(frontmatter.checkout, [
    { repository: edge.downstreamRepo, path: "hub", current: true, "github-app": scoped("hub") },
    { repository: edge.upstreamRepo, path: "upstream/docs-site", ref: "${{ inputs.upstream_sha }}", "github-app": scoped("docs-site") },
  ]);
  assert.equal(frontmatter.checkout.filter((entry) => entry.current === true).length, 1);
});

test("AC32: steps set up the declared Node version, install dependencies in manifest order and run the edge's setup steps", () => {
  const steps = frontmatter.steps;
  const version = edge.nodeVersion ?? "24";
  assert.deepEqual(steps, [
    { name: `Set up Node.js ${version}`, uses: "actions/setup-node@v4", with: { "node-version": version } },
    ...edge.installDirectories.map((directory) => ({
      name: `Install dependencies (${directory === "." ? "root" : directory})`,
      run: "npm ci --include=dev",
      "working-directory": directory === "." ? "hub" : `hub/${directory}`,
    })),
    ...edge.setupSteps.map((step) => ({
      name: step.name,
      run: step.run,
      "working-directory": !step.workingDirectory || step.workingDirectory === "." ? "hub" : `hub/${step.workingDirectory}`,
    })),
  ]);
});

test("AC32: pre-agent-steps is one read-only step that validates the two revisions, records the base and exports five variables", () => {
  const steps = frontmatter["pre-agent-steps"];
  assert.equal(steps.length, 1);
  const [step] = steps;
  assert.deepEqual(step.env, { UPSTREAM_SHA: "${{ inputs.upstream_sha }}", PREVIOUS_SHA: "${{ inputs.previous_sha }}", DRY_RUN: "${{ inputs.dry_run }}" });
  const run = step.run;
  const append = '{ echo "BASE_SHA=$BASE_SHA"; echo "UPSTREAM_SHA=$UPSTREAM_SHA"; echo "PREVIOUS_SHA=$PREVIOUS_SHA"; echo "BRANCH_NAME=sdlc/cascade-docs-to-hub"; echo "UPSTREAM_DIR=$GITHUB_WORKSPACE/upstream/docs-site"; } >> "$GITHUB_ENV"';
  for (const text of [
    '^[0-9a-f]{40}$',
    '"$UPSTREAM_SHA"',
    '"$PREVIOUS_SHA"',
    "exit 2",
    'BASE_SHA="$(git -C "$GITHUB_WORKSPACE/hub" rev-parse HEAD)"',
    "/tmp/gh-aw/base-sha.txt",
    append,
  ]) {
    assert.ok(run.includes(text), `the step contains ${text}`);
  }
  assert.ok(run.indexOf("exit 2") < run.indexOf(append), "the hexadecimal check precedes the append");
  assert.ok(run.indexOf("exit 2") < run.indexOf("rev-parse HEAD"), "the checks precede the recording");
  assert.equal(/git[^\n]*(checkout|reset|clean|commit|apply|merge|rebase|add )/.test(run), false, "nothing in the downstream is modified");
  assert.equal(/\bgit -C "\$GITHUB_WORKSPACE\/hub" (checkout|reset|clean|commit)/.test(run), false);
});

test("AC32: the first post-step records the revisions in one shell, writes cascade-shas.json and appends both values to GITHUB_ENV", () => {
  const first = frontmatter["post-steps"][0];
  assert.equal(typeof first.run, "string");
  const run = first.run;
  const at = (text) => {
    const index = run.indexOf(text);
    assert.ok(index >= 0, `the first post-step contains ${text}`);
    return index;
  };
  const order = [
    at('BASE_SHA="$(cat /tmp/gh-aw/base-sha.txt)"'),
    at("exit 1"),
    at('AGENT_HEAD_SHA="$(git -C "$GITHUB_WORKSPACE/hub" rev-parse HEAD)"'),
    at("/tmp/gh-aw/cascade-shas.json"),
    at('{ echo "BASE_SHA=$BASE_SHA"; echo "AGENT_HEAD_SHA=$AGENT_HEAD_SHA"; } >> "$GITHUB_ENV"'),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "the parts appear in the specified order");
  assert.ok(run.includes('{"baseSha":"$BASE_SHA","headSha":"$AGENT_HEAD_SHA"}'));
  const json = JSON.parse(run.match(/(\{"baseSha":[^\n]*\})/)[1].replace(/\$[A-Z_]+/g, "x"));
  assert.deepEqual(Object.keys(json).sort(), ["baseSha", "headSha"]);
  assert.ok(run.includes("^[0-9a-f]{40}$"), "a damaged base-sha.txt cannot add a line to GITHUB_ENV");
});

test("AC32: then the artifact upload, the preparation of a dry run, the clean-tree check, the changed-paths check, the import check, buildCommands and verifyCommands, in that order", () => {
  const steps = frontmatter["post-steps"];
  assert.equal(steps[1].uses, "actions/upload-artifact@v4");
  assert.equal(steps[1].with.name, "sdlc-cascade-shas-${{ github.run_id }}");
  assert.equal(steps[1].with.path, "/tmp/gh-aw/cascade-shas.json");
  assert.equal(steps[2].name, "Prepare the checks of a dry run");
  assert.ok(steps[3].run.includes('git -C "$GITHUB_WORKSPACE/hub" status --porcelain'));
  assert.ok(steps[3].run.includes("exit 1"), "a dirty tree fails the step");
  assert.ok(steps[4].run.includes('git -C "$GITHUB_WORKSPACE/hub" -c core.quotePath=false diff --name-only --no-renames "$BASE_SHA" HEAD'), "renames are not detected, so that the deletion of a file outside the allowed files cannot hide behind the move of it into them");
  assert.ok(steps[4].run.includes("allowed='^(public/docs/.*)$'"), "only paths covered by allowedFiles pass: the entry's `**` is `.*`");
  assert.equal(/\bcase\b/.test(steps[4].run), false, "no shell case pattern, whose `*` would also cross directories");
  // the importer throws before its first write, so a failed import leaves a clean tree and no commit: the check that comes next is what fails the job (SPEC-03 AC62)
  assert.equal(steps[5].name, "Verify the import recorded the upstream revision");
  assert.deepEqual(steps[5].env, { PROVENANCE_FILE: edge.provenanceFile, PROVENANCE_POINTER: edge.provenanceJsonPointer }, "the edge's data reaches the script through the environment, never through its text");
  assert.equal(steps[5].run.includes(edge.provenanceFile), false);
  assert.ok(steps[5].run.includes("process.env.UPSTREAM_SHA"));
  assert.deepEqual(steps.slice(6).map((step) => step.run), [...edge.buildCommands, ...edge.verifyCommands]);
  for (const step of steps.slice(6)) {
    assert.equal(step["working-directory"], "hub");
    assert.equal("continue-on-error" in step, false);
    assert.equal("if" in step, false);
  }
});

test("AC32: the prompt body lists the importCommands with \"$UPSTREAM_DIR\" and no relative upstream/ path", () => {
  const { body } = committed;
  assert.ok(body.includes('npm run import:docs -- "$UPSTREAM_DIR"'));
  assert.equal(body.includes("<checkout>"), false);
  assert.equal(/(^|[^/$\w])upstream\//.test(body), false, "no relative upstream/ path");
  const commands = [...body.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1]).join("\n");
  assert.equal(/upstream\//.test(commands), false);
  assert.ok(body.includes(edge.branchName), "the body names the branch");
});

test("AC32: jobs holds exactly finalize_poll_state and escalate_failure and permissions equal the AC22 set", () => {
  assert.deepEqual(Object.keys(customJobsOf(frontmatter.jobs)).sort(), ["escalate_failure", "finalize_poll_state"]);
  assert.deepEqual(frontmatter.permissions, { contents: "read", issues: "read", "pull-requests": "read" });
});

test("AC32: a fresh render in a different repository has the same shape with its own values", () => {
  const manifest = mutate(presetManifest(), (copy) => {
    const sourceEdge = edgeOf(copy, "docs-to-hub");
    sourceEdge.upstreamRepo = "example-org/other-source";
    sourceEdge.upstreamKey = "other-source";
    sourceEdge.upstreamSlug = "OTHER_SOURCE";
    sourceEdge.stateVariable = "SDLC_SYNC_STATE_OTHER_SOURCE";
    copy.projects.find((project) => project.projectKey === "docs-site").repo = "example-org/other-source";
  });
  const workspace = createWorkspace({ manifestText: toYaml(manifest), instructions: true });
  try {
    const result = renderFleet(request, { cwd: workspace.dir });
    assert.ok(result.ok, JSON.stringify(result.result));
    const { frontmatter: other, body } = parseWorkflow(result.files.get(`${W}/${NAME}`));
    assert.equal(other.concurrency.group, "sdlc-state-other-source");
    assert.equal(other.checkout[1].path, "upstream/other-source");
    assert.ok(other["pre-agent-steps"][0].run.includes("UPSTREAM_DIR=$GITHUB_WORKSPACE/upstream/other-source"));
    assert.ok(body.includes("example-org/other-source"));
    assert.equal(JSON.stringify(other).includes("docs-site"), false);
  } finally {
    workspace.cleanup();
  }
});

test("AC34: the create-pull-request handler equals the mechanical shape, deep equal", () => {
  const expected = {
    "target-repo": edge.downstreamRepo,
    "title-prefix": "chore(cascade): ",
    labels: ["automated", "sdlc-cascade", "needs-review"],
    reviewers: edge.reviewers,
    draft: false,
    "preserve-branch-name": true,
    "recreate-ref": true,
    "close-older-pull-requests": true,
    "close-older-key": edge.closeOlderKey,
    "if-no-changes": "ignore",
    "auto-merge": false,
    "fallback-as-issue": false,
    "allowed-files": edge.allowedFiles,
    "exclude-lock-yml": true,
    "protected-files": { policy: "blocked", exclude: [] },
    max: 1,
    "max-patch-size": 10240,
  };
  for (const { frontmatter: candidate } of [committed, fresh]) {
    assert.deepEqual(candidate["safe-outputs"]["create-pull-request"], expected);
    assert.deepEqual(candidate["safe-outputs"]["github-app"], scoped("${{ github.event.repository.name }}", "hub"));
    assert.equal(candidate["safe-outputs"]["report-failure-as-issue"], false);
    assert.deepEqual(candidate["safe-outputs"]["threat-detection"], { "continue-on-error": false });
    assert.deepEqual(Object.keys(candidate["safe-outputs"]).sort(), ["create-pull-request", "github-app", "report-failure-as-issue", "threat-detection"]);
  }
});

test("AC34: target-repo, reviewers, close-older-key and allowed-files come from the edge", () => {
  const manifest = mutate(presetManifest(), (copy) => {
    const sourceEdge = edgeOf(copy, "docs-to-hub");
    sourceEdge.reviewers = ["reviewer-one", "reviewer-two"];
    sourceEdge.closeOlderKey = "custom-close-key";
    sourceEdge.allowedFiles = ["public/docs/**", "public/extra.json"];
    sourceEdge.protectedFilesExclude = ["/CHANGELOG.md"];
  });
  const workspace = createWorkspace({ manifestText: toYaml(manifest), instructions: true });
  try {
    const result = renderFleet(request, { cwd: workspace.dir });
    assert.ok(result.ok, JSON.stringify(result.result));
    const handler = parseWorkflow(result.files.get(`${W}/${NAME}`)).frontmatter["safe-outputs"]["create-pull-request"];
    assert.deepEqual(handler.reviewers, ["reviewer-one", "reviewer-two"]);
    assert.equal(handler["close-older-key"], "custom-close-key");
    assert.deepEqual(handler["allowed-files"], ["public/docs/**", "public/extra.json"]);
    assert.deepEqual(handler["protected-files"], { policy: "blocked", exclude: ["/CHANGELOG.md"] });
  } finally {
    workspace.cleanup();
  }
});

test("AC34: every cascade handler (mechanical and AI adaptation) raises the patch size limit to 10240 KB for generated bundles", () => {
  for (const { frontmatter: candidate } of [committed, fresh]) {
    assert.equal(candidate["safe-outputs"]["create-pull-request"]["max-patch-size"], 10240);
  }
  const rendered = renderFleet(request, { cwd: PRESET_ROOT }).files;
  for (const edgeId of preset.dependencyEdges.filter((candidate) => candidate.mode === "ai-adaptation").map((candidate) => candidate.edgeId)) {
    const handler = parseWorkflow(rendered.get(`${W}/cascade-ai-${edgeId}.md`)).frontmatter["safe-outputs"]["create-pull-request"];
    assert.equal(handler["max-patch-size"], 10240, edgeId);
  }
});

test("AC73: an edge's maxPatchFiles becomes its handler's max-patch-files, mechanical or AI adaptation; an edge without one renders no such key", () => {
  assert.equal("max-patch-files" in frontmatter["safe-outputs"]["create-pull-request"], false, "the preset's docs edge sets none");
  const manifest = mutate(presetManifest(), (copy) => {
    edgeOf(copy, "docs-to-hub").maxPatchFiles = 250;
    edgeOf(copy, "lab-to-hub").maxPatchFiles = 300;
  });
  const workspace = createWorkspace({ manifestText: toYaml(manifest), instructions: true });
  try {
    const result = renderFleet(request, { cwd: workspace.dir });
    assert.ok(result.ok, JSON.stringify(result.result));
    const handlerOf = (name) => parseWorkflow(result.files.get(`${W}/${name}`)).frontmatter["safe-outputs"]["create-pull-request"];
    assert.equal(handlerOf(NAME)["max-patch-files"], 250);
    assert.equal(handlerOf("cascade-ai-lab-to-hub.md")["max-patch-files"], 300);
    assert.equal("max-patch-files" in handlerOf("cascade-ai-pipelines-to-hub.md"), false);
  } finally {
    workspace.cleanup();
  }
});

test("AC32: the agent may cd into the downstream checkout, as the prompt tells it to, and run command, echo, git, node and the first word of every import and build command", () => {
  assert.deepEqual(frontmatter.tools.bash, ["cat", "cd", "command", "date", "echo", "find", "git", "grep", "head", "ls", "node", "npm", "tail", "wc"]);
  assert.ok(committed.body.includes('cd "$GITHUB_WORKSPACE/hub"'), "the prompt begins with the cd that the allowlist has to permit");
  // a dry run of a mechanical cascade: the agent ended its first two shell calls with `command -v <importer>`, the allowlist refused both, and it called
  // report_incomplete without importing anything
  assert.ok(frontmatter.tools.bash.includes("command"), "the committed workflow lets the agent run command -v");
  assert.ok(fresh.frontmatter.tools.bash.includes("command"), "and so does a fresh render");
  for (const tool of ["gh", "curl", "wget"]) assert.equal(frontmatter.tools.bash.includes(tool), false, tool);
});

test("AC32 QA: command is a mechanical default for every allowlist-capable engine, without widening sibling drift tools or replacing the Codex wildcard contract", () => {
  for (const [mode, secret, engine] of [
    ["copilot-pat", null, "copilot"],
    ["copilot-requests", null, "copilot"],
    ["api-key", "ANTHROPIC_API_KEY", "claude"],
    ["api-key", "GOOGLE_API_KEY", "gemini"],
    ["api-key", "OPENAI_API_KEY", "codex"],
  ]) {
    const manifest = minimalManifest();
    if (secret) manifest.engineApiKeySecret = secret;
    const workspace = createWorkspace({ manifestText: toYaml(manifest) });
    try {
      const result = renderFleet(withRequest({ engineAuthMode: mode }), { cwd: workspace.dir });
      const label = `${mode}/${secret ?? engine}`;
      assert.ok(result.ok, `${label}: ${JSON.stringify(result.result)}`);
      const { frontmatter } = parseWorkflow(result.files.get(`${W}/cascade-mechanical-alpha-to-beta.md`));
      assert.equal(frontmatter.engine.id, engine, label);
      if (engine === "codex") {
        assert.deepEqual(frontmatter.tools.bash, ["*"], `${label}: the compiler's non-allowlist engine contract is preserved`);
      } else {
        const commands = frontmatter.tools.bash;
        assert.equal(commands.filter((word) => word === "command").length, 1, `${label}: command needs no manifest opt-in and appears once`);
        assert.deepEqual(commands, [...new Set(commands)].sort(), `${label}: the command list remains sorted and deduplicated`);
        for (const word of ["*", "gh", "curl", "wget"]) assert.equal(commands.includes(word), false, `${label}: no new ${word} grant`);
        for (const kind of ["drift", "implement"]) {
          const sibling = parseWorkflow(result.files.get(`${W}/${kind}-alpha-service.md`)).frontmatter;
          assert.equal(sibling.tools.bash.includes("command"), false, `${label} ${kind}: this mechanical default does not widen the sibling's allowlist`);
        }
      }
    } finally {
      workspace.cleanup();
    }
  }
});
