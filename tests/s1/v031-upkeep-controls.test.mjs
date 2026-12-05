// v0.3.1 upkeep controls:
// 1. Per-project driftAudit.protectedFilesExclude (merged into drift-* and implement-*, never leaking to aw.json, sdlc-onboard.md, or other projects)
//    plus workflow-path guard (protected-files-workflow-path) and sdlc-onboard.md isolation (exclude: [] + allowed-files).
// 2. Separate detectionModel override at root, driftAudit, and dependencyEdges[] rendered as safe-outputs.threat-detection.engine.
// 3. Open-PR skip prompt exception when registration instructions keep protected edits out of ## Recommended.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import YAML from "yaml";
import { BashSandbox } from "./helpers/bash-runtime.mjs";
import { checkRendered, reconcile, renderFleet, renderOnboardPayload } from "../../src/reconcile.mjs";
import { assertGhAwAtLeast, SKIP_REAL_GH_AW } from "../helpers/real-gh-aw.mjs";
import { bodyOf, frontmatterOf } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest } from "../helpers/mini-fleet.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const schema = JSON.parse(fs.readFileSync(`${ROOT}/schemas/sdlc.schema.json`, "utf8"));
const validate = new Ajv({ allErrors: true, strict: true }).compile(schema);
const ACTIONS_LOCK = fs.readFileSync(fileURLToPath(new URL("../fixtures/actions-lock.json", import.meta.url)), "utf8");
const W = ".github/workflows";

function rendered(t, mutateManifest, request = referenceRequest()) {
  const work = createWorkspace(t, { mutate: mutateManifest });
  const result = renderFleet(request, { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  return { work, files: result.files };
}

function refused(t, mutateManifest, request = referenceRequest()) {
  const work = createWorkspace(t, { mutate: mutateManifest });
  const result = renderFleet(request, { cwd: work.dir });
  assert.equal(result.ok, false, "expected manifest to be refused");
  return result.result.validationResults.flatMap((entry) => entry.errors);
}

const fm = (files, id) => frontmatterOf(files.get(`${W}/${id}.md`));

// ---------------------------------------------------------------------------------------------------------------------
// 1. Per-project driftAudit.protectedFilesExclude & sdlc-onboard isolation
// ---------------------------------------------------------------------------------------------------------------------

test("v0.3.1 schema: driftAudit.protectedFilesExclude accepts rooted globs and single-segment dot-folder prefixes and rejects path traversal", () => {
  const ok = miniManifest();
  ok.projects[0].driftAudit.protectedFilesExclude = ["/.github/agents/**", "/.github/skills/**", "/.github/prompts/**", ".agents/", "README.md", "/pyproject.toml"];
  assert.equal(validate(ok), true, JSON.stringify(validate.errors));

  for (const bad of ["../secret.txt", "a b", ""]) {
    const invalid = miniManifest();
    invalid.projects[0].driftAudit.protectedFilesExclude = [bad];
    assert.equal(validate(invalid), false, `expected schema to reject ${JSON.stringify(bad)}`);
  }
});

test("v0.3.1 render: driftAudit.protectedFilesExclude merges with top-level excludes on that project's drift and implement workflows only, never leaking to aw.json, sdlc-onboard, other projects or cascades", (t) => {
  const { files } = rendered(t, (manifest) => {
    manifest.protectedFilesExclude = ["README.md"];
    manifest.projects[0].driftAudit.protectedFilesExclude = ["/.github/skills/**", "/.github/agents/**", "README.md"];
  });

  assert.deepEqual(JSON.parse(files.get(`${W}/aw.json`)), { strict: true, protected_files: { exclude: ["README.md"] } }, "aw.json carries only top-level excludes");
  for (const id of ["drift-docs-site", "implement-docs-site"]) {
    assert.deepEqual(
      fm(files, id)["safe-outputs"]["create-pull-request"]["protected-files"],
      { policy: "blocked", exclude: ["/.github/agents/**", "/.github/skills/**", "README.md"] },
      `${id}: merged, deduplicated and sorted`,
    );
  }
  for (const id of ["drift-lab-content", "implement-lab-content"]) {
    assert.deepEqual(
      fm(files, id)["safe-outputs"]["create-pull-request"]["protected-files"],
      { policy: "blocked", exclude: ["README.md"] },
      `${id}: unaffected by another project's protectedFilesExclude`,
    );
  }
  assert.deepEqual(
    fm(files, "cascade-mechanical-docs-to-hub")["safe-outputs"]["create-pull-request"]["protected-files"],
    { policy: "blocked", exclude: [] },
    "cascade keeps its own list",
  );
  const onboardPr = fm(files, "sdlc-onboard")["safe-outputs"]["create-pull-request"];
  assert.deepEqual(onboardPr["protected-files"], { policy: "blocked", exclude: [] }, "sdlc-onboard never inherits fleet or project protectedFilesExclude");
  assert.deepEqual(onboardPr["allowed-files"], ["*.yaml", "*.yml", "instructions/**"], "sdlc-onboard restricts PRs to manifest YAML and instructions/**");
});

test("v0.3.1 render: sdlc-onboard includes a nested manifestPath and existing non-instructions/ instructionsFile paths (normalized) in allowed-files", (t) => {
  const work = createWorkspace(t, {
    files: {
      "docs/upkeep/docs-site.md": "# Custom instructions location\n",
      "ops/fleet.yaml": fs
        .readFileSync(fileURLToPath(new URL("../fixtures/gate-fleet/sdlc.yaml", import.meta.url)), "utf8")
        .replace("instructionsFile: null", "instructionsFile: ./docs//upkeep/docs-site.md"),
    },
  });
  const result = renderFleet(referenceRequest({ manifestPath: "ops/fleet.yaml" }), { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  const onboardPr = fm(result.files, "sdlc-onboard")["safe-outputs"]["create-pull-request"];
  assert.deepEqual(onboardPr["allowed-files"], ["*.yaml", "*.yml", "docs/upkeep/docs-site.md", "instructions/**", "ops/fleet.yaml"]);
  assert.deepEqual(onboardPr["protected-files"], { policy: "blocked", exclude: [] });
});

test("v0.3.1 semantics: protectedFilesExclude refuses .github/workflows, bare .github, and equivalent glob bypasses, and rejects unrooted nested dot-folder prefixes", (t) => {
  const workflowBypasses = [
    ".github/workflows",
    ".github/workflows/",
    ".github/workflows/ci.yml",
    "/.github/workflows/",
    "/.github/workflows/**",
    "/.github/workflows/custom.txt",
    ".GITHUB/WORKFLOWS/",
    ".github",
    ".github/",
    "/.github",
    "/.github/",
    "/.github/**",
    "/.github/**/*",
    "/.github/*/**",
    "/.github/*/*.yml",
    "/.github/*/deploy.yml",
    "/.github/w*/*",
    "/.github/work**",
    "/.github/**.yaml",
    "/**.yaml",
    "**.yaml",
    "/.**.yaml",
    "/.github**.yaml",
    "/.github/**x.yml",
    "/.github//workflows/ci.yml",
    "/.*/workflows/*",
    "/.*/**",
    "/**",
    "/**/*.yml",
    "/**/deploy.yml",
    "/*/**",
  ];
  for (const bad of workflowBypasses) {
    for (const [label, mutator] of [
      ["root", (m) => (m.protectedFilesExclude = [bad])],
      ["project", (m) => (m.projects[0].driftAudit.protectedFilesExclude = [bad])],
      ["edge", (m) => (m.dependencyEdges[0].protectedFilesExclude = [bad])],
    ]) {
      const errors = refused(t, mutator);
      assert.ok(
        errors.some((error) => error.startsWith("protected-files-workflow-path: ")),
        `${label} '${bad}': expected protected-files-workflow-path, got ${JSON.stringify(errors)}`,
      );
    }
  }

  // Unrooted multi-segment dot-folder prefixes (e.g. .github/agents/) silently match nothing in gh-aw v1.2.2; refuse with actionable hint.
  for (const broken of [".github/agents/", ".github/skills/", ".github/prompts/", ".vscode/settings/"]) {
    const errors = refused(t, (m) => (m.projects[0].driftAudit.protectedFilesExclude = [broken]));
    assert.ok(
      errors.some((error) => error.startsWith("protected-files-dot-folder-prefix: ") && error.includes(`'/${broken.replace(/\/+$/, "")}/**'`)),
      `'${broken}': expected protected-files-dot-folder-prefix with rooted-glob suggestion, got ${JSON.stringify(errors)}`,
    );
  }

  // Rooted non-workflow dot-subfolder globs and single-segment non-.github dot-folders remain valid.
  const { files } = rendered(t, (m) => {
    m.projects[0].driftAudit.protectedFilesExclude = ["/.github/agents/**", "/.github/skills/**", "/.github/prompts/**", ".agents/"];
  });
  assert.deepEqual(
    fm(files, "drift-docs-site")["safe-outputs"]["create-pull-request"]["protected-files"].exclude,
    [".agents/", "/.github/agents/**", "/.github/prompts/**", "/.github/skills/**"],
  );
});

test("v0.3.1 payload: renderOnboardPayload carries allowed-files and empty protected-files exclude", () => {
  const pr = frontmatterOf(renderOnboardPayload())["safe-outputs"]["create-pull-request"];
  assert.deepEqual(pr["protected-files"], { policy: "blocked", exclude: [] });
  assert.deepEqual(pr["allowed-files"], ["*.yaml", "*.yml", "instructions/**"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Separate detectionModel override
// ---------------------------------------------------------------------------------------------------------------------

test("v0.3.1 schema: detectionModel is accepted at root, driftAudit and edge and enforces modelName syntax", () => {
  for (const mutate of [
    (m) => (m.detectionModel = "detection"),
    (m) => (m.projects[0].driftAudit.detectionModel = "small"),
    (m) => (m.dependencyEdges[0].detectionModel = "haiku"),
    (m) => (m.dependencyEdges[1].detectionModel = "copilot/gpt-5-mini"),
  ]) {
    const m = miniManifest();
    mutate(m);
    assert.equal(validate(m), true, JSON.stringify(validate.errors));
  }
  for (const bad of ["", "-bad", "two words", "${{ secrets.M }}", "a".repeat(129)]) {
    const m = miniManifest();
    m.detectionModel = bad;
    assert.equal(validate(m), false, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test("v0.3.1 render: detectionModel renders safe-outputs.threat-detection.engine matching the workflow engine id, with project/edge overriding root", (t) => {
  const { files, work } = rendered(t, (manifest) => {
    manifest.detectionModel = "detection";
    manifest.budgets = { detectionMaxAiCredits: 400 };
    manifest.projects[0].driftAudit.model = "opus";
    manifest.projects[1].driftAudit.model = "opus";
    manifest.projects[1].driftAudit.detectionModel = "haiku";
    manifest.dependencyEdges[1].model = "opus";
    manifest.dependencyEdges[1].detectionModel = "small";
  });

  assert.deepEqual(fm(files, "drift-docs-site")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "detection" },
  });
  assert.deepEqual(fm(files, "implement-docs-site")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "detection" },
  });
  assert.deepEqual(fm(files, "drift-lab-content")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "haiku" },
  });
  assert.deepEqual(fm(files, "implement-lab-content")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "haiku" },
  });
  assert.deepEqual(fm(files, "cascade-mechanical-docs-to-hub")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "detection" },
  });
  assert.deepEqual(fm(files, "cascade-ai-lab-to-hub")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "small" },
  });
  assert.deepEqual(fm(files, "sdlc-onboard")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    "max-ai-credits": 400,
    engine: { id: "copilot", model: "detection" },
  });
  assert.deepEqual(checkRendered(files, referenceRequest(), work.manifest).filter((entry) => !entry.valid), []);
});

test("v0.3.1 render: detectionModel uses the active api-key engine id when engineAuthMode is api-key", (t) => {
  const { files } = rendered(
    t,
    (manifest) => {
      manifest.engineApiKeySecret = "ANTHROPIC_API_KEY";
      manifest.detectionModel = "haiku";
    },
    referenceRequest({ engineAuthMode: "api-key" }),
  );
  assert.deepEqual(fm(files, "drift-docs-site")["safe-outputs"]["threat-detection"], {
    "continue-on-error": false,
    engine: { id: "claude", model: "haiku" },
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Open-PR skip protected-path prompt exception
// ---------------------------------------------------------------------------------------------------------------------

test("v0.3.1 prompt: drift operating rules allow registration instructions to keep protected-file edits out of ## Recommended when skipping a duplicate PR", (t) => {
  const { files } = rendered(t, () => {});
  const body = bodyOf(files.get(`${W}/drift-docs-site.md`));
  assert.match(body, /list what you would have changed under `## Recommended` of the drift report instead\./);
  assert.match(body, /keep specific edits \(such as files blocked by the protected-files policy\) out of `## Recommended`/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Preserve pre-installed Copilot SDK node_modules across factory npm ci (live drift-portfolio #47525497565 bug)
// ---------------------------------------------------------------------------------------------------------------------

test("v0.3.1 runtime: drift and implement factory install preserves pre-installed Copilot SDK packages (undici, @github/copilot-sdk) across npm ci --ignore-scripts", (t) => {
  const pkgJson = JSON.stringify({ name: "orchestrator", private: true, dependencies: { "ai-sdlc-factory": "github:example-org/ai-sdlc-factory#v0.3.1" } });
  const work = createWorkspace(t, { mutate: (manifest) => (manifest.factory = { package: "ai-sdlc-factory" }), files: { "package.json": pkgJson } });
  const result = renderFleet(referenceRequest(), { cwd: work.dir });
  assert.equal(result.ok, true, JSON.stringify(result.result));

  for (const id of ["drift-docs-site", "implement-docs-site"]) {
    const install = fm(result.files, id)["pre-agent-steps"][0];
    assert.ok(install.run.includes("npm ci --ignore-scripts"), `${id}: still runs npm ci --ignore-scripts`);
    assert.ok(install.run.includes("gh-aw-sdk"), `${id}: preserves pre-installed Copilot SDK modules across npm ci`);

    // Execute the rendered install step in a real bash sandbox where gh-aw pre-installed undici & @github/copilot-sdk
    // and npm ci deletes node_modules before installing only the workspace's dependencies.
    const box = new BashSandbox();
    t.after(() => box.cleanup());
    const ws = box.path(id);
    const runnerTemp = `${box.root}/temp`;
    const fakeBin = `${box.root}/bin`;
    fs.mkdirSync(`${ws}/node_modules/undici`, { recursive: true });
    fs.mkdirSync(`${ws}/node_modules/@github/copilot-sdk`, { recursive: true });
    fs.mkdirSync(`${ws}/node_modules/@github/copilot-sdk-linux-x64`, { recursive: true });
    fs.mkdirSync(`${ws}/node_modules/yaml`, { recursive: true });
    fs.mkdirSync(`${ws}/node_modules/.bin`, { recursive: true });
    fs.mkdirSync(runnerTemp, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(`${ws}/node_modules/undici/index.js`, "module.exports = { ProxyAgent: true };\n");
    fs.writeFileSync(`${ws}/node_modules/@github/copilot-sdk/index.js`, "module.exports = { sdk: true };\n");
    fs.writeFileSync(`${ws}/node_modules/@github/copilot-sdk-linux-x64/index.js`, "module.exports = { bin: true };\n");
    fs.writeFileSync(`${ws}/node_modules/yaml/index.js`, "module.exports = { version: 'old-sdk-copy' };\n");
    fs.writeFileSync(`${ws}/node_modules/.bin/copilot-sdk-helper`, "#!/bin/sh\necho ok\n");
    // Fake npm that implements real `npm ci` semantics: rm -rf node_modules, then install workspace lockfile deps only.
    fs.writeFileSync(
      `${fakeBin}/npm`,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'if [ "$1" != "ci" ] || [ "$2" != "--ignore-scripts" ]; then echo "unexpected npm args: $*" >&2; exit 2; fi',
        "rm -rf node_modules",
        "mkdir -p node_modules/ai-sdlc-factory node_modules/yaml node_modules/.bin",
        'printf \'{"name":"ai-sdlc-factory"}\' > node_modules/ai-sdlc-factory/package.json',
        'printf "module.exports = { version: \\"workspace-lockfile\\" };\\n" > node_modules/yaml/index.js',
        'printf "#!/bin/sh\\necho factory\\n" > node_modules/.bin/sdlc-reconcile',
        "",
      ].join("\n"),
    );
    fs.chmodSync(`${fakeBin}/npm`, 0o755);

    const posixBin = process.platform === "win32" ? fakeBin.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) : fakeBin;
    const outcome = box.run(
      `export PATH="${posixBin}:$PATH"\n${install.run}`,
      { RUNNER_TEMP: runnerTemp },
      id,
    );
    assert.equal(outcome.status, 0, `${id} install failed:\n${outcome.stdout}\n${outcome.stderr}`);
    assert.equal(fs.existsSync(`${ws}/node_modules/ai-sdlc-factory/package.json`), true, `${id}: workspace factory installed`);
    assert.equal(fs.existsSync(`${ws}/node_modules/undici/index.js`), true, `${id}: undici survived npm ci`);
    assert.equal(fs.existsSync(`${ws}/node_modules/@github/copilot-sdk/index.js`), true, `${id}: @github/copilot-sdk survived npm ci`);
    assert.equal(fs.existsSync(`${ws}/node_modules/@github/copilot-sdk-linux-x64/index.js`), true, `${id}: platform package survived npm ci`);
    assert.equal(fs.existsSync(`${ws}/node_modules/.bin/copilot-sdk-helper`), true, `${id}: SDK .bin entry survived npm ci`);
    assert.equal(fs.existsSync(`${ws}/node_modules/.bin/sdlc-reconcile`), true, `${id}: workspace .bin entry kept`);
    assert.match(fs.readFileSync(`${ws}/node_modules/yaml/index.js`, "utf8"), /workspace-lockfile/, `${id}: lockfile-pinned workspace dep wins over pre-existing copy`);
    assert.deepEqual(fs.readdirSync(runnerTemp), [], `${id}: temporary stash removed after merge`);
  }

  // Non-SDK workflows (cascades, onboard) keep the plain `npm ci --ignore-scripts` step unchanged.
  assert.equal(fm(result.files, "sdlc-onboard")["pre-agent-steps"][0].run, "npm ci --ignore-scripts");
  assert.equal(fm(result.files, "cascade-ai-lab-to-hub")["pre-agent-steps"][0].run, "npm ci --ignore-scripts");
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. Real gh-aw v1.2.2 strict compile & compiled-handler effect verification (SDLC_REAL_GH_AW=1)
// ---------------------------------------------------------------------------------------------------------------------

/** Mirrors github/gh-aw@v1.2.2 actions/setup/js/manifest_file_helpers.cjs checkFileProtectionPostApply() on a compiled handler config. */
function evalGhAwProtection(actualFiles, config) {
  const toRegex = (pattern) =>
    new RegExp(
      `^${pattern
        .replace(/\\/g, "\\\\")
        .replace(/\./g, "\\.")
        .replace(/[+?^${}()|[\]]/g, "\\$&")
        .replace(/\*\*|\*/g, (tok) => (tok === "**" ? ".*" : "[^/]*"))}$`,
    );
  const allowed = Array.isArray(config.allowed_files) ? config.allowed_files : [];
  if (allowed.length > 0) {
    const res = allowed.map(toRegex);
    const disallowed = actualFiles.filter((file) => !res.some((re) => re.test(file)));
    if (disallowed.length > 0) return { action: "deny", source: "allowlist", files: disallowed };
  }
  if (config.protected_files_policy === "allowed") return { action: "allow" };
  const pathExcludes = (Array.isArray(config.protected_files_path_exclude) ? config.protected_files_path_exclude : []).map(toRegex);
  const filesToCheck = actualFiles.filter((file) => !pathExcludes.some((re) => re.test(file)));
  const manifestFiles = Array.isArray(config.protected_files) ? config.protected_files : [];
  const prefixes = Array.isArray(config.protected_path_prefixes) ? config.protected_path_prefixes : [];
  const dotExcludes = new Set((Array.isArray(config.protected_dot_folder_excludes) ? config.protected_dot_folder_excludes : []).map((e) => e.replace(/\/+$/, "")).filter(Boolean));
  const blocked = [];
  for (const file of filesToCheck) {
    const base = file.split("/").pop() || "";
    if (manifestFiles.includes(base) || manifestFiles.includes(file)) blocked.push(file);
    else if (prefixes.some((p) => file.startsWith(p))) blocked.push(file);
    else if (config.protect_top_level_dot_folders && file.startsWith(".") && file.includes("/") && !dotExcludes.has(file.split("/")[0])) blocked.push(file);
  }
  return blocked.length > 0 ? { action: "deny", source: "protected", files: blocked } : { action: "allow" };
}

test("SDLC_REAL_GH_AW=1: detectionModel, rooted per-project dot-folder excludes, and isolated sdlc-onboard compile and enforce protection under gh-aw v1.2.2", { skip: SKIP_REAL_GH_AW, timeout: 5 * 60 * 1000 }, async (t) => {
  assertGhAwAtLeast("1.2.2");
  const work = createWorkspace(t, {
    files: { "docs/upkeep/docs-site.md": "# Custom instructions\n" },
    mutate: (manifest) => {
      manifest.protectedFilesExclude = ["README.md", "package.json"];
      manifest.detectionModel = "detection";
      manifest.budgets = { maxAiCredits: 2000, maxDailyAiCredits: 10000, detectionMaxAiCredits: 400 };
      manifest.projects[0].driftAudit.instructionsFile = "docs/upkeep/docs-site.md";
      manifest.projects[0].driftAudit.model = "opus";
      manifest.projects[0].driftAudit.protectedFilesExclude = ["/.github/agents/**", "/.github/skills/**", "/.github/prompts/**"];
      manifest.dependencyEdges[1].model = "opus";
    },
  });
  fs.mkdirSync(path.join(work.dir, ".github", "aw"), { recursive: true });
  fs.writeFileSync(path.join(work.dir, ".github", "aw", "actions-lock.json"), ACTIONS_LOCK);
  const git = spawnSync("git", ["init", "-q"], { cwd: work.dir, windowsHide: true });
  assert.equal(git.status, 0, "git init failed in workspace");

  const outcome = await reconcile(referenceRequest(), { cwd: work.dir });
  assert.equal(outcome.status, "ok", JSON.stringify(outcome.validationResults));
  assert.deepEqual(outcome.validationResults.filter((entry) => entry.valid !== true), []);

  const readPrConfig = (lockName) => {
    const lockText = fs.readFileSync(path.join(work.dir, W, lockName), "utf8");
    const safeOut = YAML.parse(lockText).jobs.safe_outputs;
    return {
      lockText,
      pr: JSON.parse(safeOut.steps.find((s) => s.env?.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG).env.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG).create_pull_request,
    };
  };

  const drift = readPrConfig("drift-docs-site.lock.yml");
  assert.match(drift.lockText, /COPILOT_MODEL: opus/, "agent job runs opus");
  assert.match(drift.lockText, /COPILOT_MODEL: detection/, "detection job runs detection alias instead of inheriting opus");
  assert.equal(drift.pr.protect_top_level_dot_folders, true);
  assert.deepEqual(
    evalGhAwProtection([".github/agents/reviewer.agent.md", ".github/skills/audit/SKILL.md", ".github/prompts/run.prompt.md", "package.json"], drift.pr),
    { action: "allow" },
    "rooted excludes allow .github/{agents,skills,prompts} and top-level package.json at runtime",
  );
  for (const denied of [".github/workflows/ci.yml", ".github/CODEOWNERS", ".github/dependabot.yml"]) {
    assert.equal(evalGhAwProtection([denied], drift.pr).action, "deny", `${denied} remains blocked at runtime`);
  }

  // Other project must NOT inherit docs-site's per-project excludes.
  const otherDrift = readPrConfig("drift-lab-content.lock.yml");
  assert.equal(evalGhAwProtection([".github/agents/reviewer.agent.md"], otherDrift.pr).action, "deny", "other project still blocks .github/agents/**");

  // sdlc-onboard keeps package.json blocked via allowed_files while permitting existing custom instructionsFile.
  const onboard = readPrConfig("sdlc-onboard.lock.yml");
  assert.deepEqual(onboard.pr.allowed_files, ["*.yaml", "*.yml", "docs/upkeep/docs-site.md", "instructions/**"]);
  assert.equal(evalGhAwProtection(["package.json"], onboard.pr).action, "deny", "sdlc-onboard blocks package.json even when aw.json excludes it");
  assert.deepEqual(evalGhAwProtection(["sdlc.yaml", "instructions/new.md", "docs/upkeep/docs-site.md"], onboard.pr), { action: "allow" });
});
