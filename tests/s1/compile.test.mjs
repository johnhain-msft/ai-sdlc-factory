// Opt-in: the real gh-aw compiler on the committed workflows. The rest of the suite is offline; this file runs
// only with SDLC_REAL_GH_AW=1 and a gh-aw CLI of v1.2.2 or newer (honouring XDG_DATA_HOME for an isolated install).
//
//   SDLC_REAL_GH_AW=1 node --test tests/s1/compile.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test, { before } from "node:test";
import YAML from "yaml";
import { ghAwEnvironment, reconcile } from "../../src/reconcile.mjs";
import { abs, listFiles, minimalManifest, PRESET_ROOT, presetManifest, readText, referenceRequest, toYaml } from "./helpers/fixtures.mjs";

const requested = process.env.SDLC_REAL_GH_AW === "1";
const env = ghAwEnvironment(process.env);
const version = requested ? spawnSync("gh", ["aw", "version"], { env, encoding: "utf8", timeout: 60000 }) : null;
const installed = version?.stdout.match(/v?(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number) ?? null;
const usable = installed !== null && (installed[0] > 1 || (installed[0] === 1 && (installed[1] > 2 || (installed[1] === 2 && installed[2] >= 2))));
const skip = !requested ? "set SDLC_REAL_GH_AW=1 to run the real compiler" : false;
before(() => {
  if (requested) assert.ok(usable, `gh aw >= v1.2.2 is required, found ${installed?.join(".") ?? "none"}: ${version?.stderr ?? ""}`);
});

function scratchRepository() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-real-"));
  execFileSync("git", ["init", "-q"], { cwd: directory });
  return directory;
}

const workflowFiles = (root) => listFiles(root, ".github").filter((file) => !/agentics-maintenance/.test(file));
const AW = ".github/workflows/aw.json";

/** The goldens keep the full render; the pinned compiler needs the same strict-only config as reconcile's compatibility retry. */
function compilerConfig(directory) {
  const config = JSON.parse(readText(abs(".github", "workflows", "aw.json")));
  assert.deepEqual(config, { strict: true, protected_files: { exclude: presetManifest().protectedFilesExclude } });
  fs.writeFileSync(path.join(directory, AW), `${JSON.stringify({ strict: config.strict }, null, 2)}\n`);
}

test("the committed workflow sources compile under gh aw compile --strict --purge --json with only the documented config and Checks-permission adaptations", { skip }, () => {
  const directory = scratchRepository();
  try {
    fs.cpSync(abs(".github"), path.join(directory, ".github"), { recursive: true });
    fs.copyFileSync(abs(".gitattributes"), path.join(directory, ".gitattributes"));
    compilerConfig(directory);
    const outcome = spawnSync("gh", ["aw", "compile", "--strict", "--purge", "--json"], { cwd: directory, env, encoding: "utf8", timeout: 600000 });
    assert.equal(outcome.status, 0, outcome.stderr);
    const elements = JSON.parse(outcome.stdout);
    assert.equal(elements.length, 13);
    for (const element of elements) {
      assert.equal(element.valid, true, `${element.workflow}: ${JSON.stringify(element.errors)}`);
      assert.deepEqual(element.errors, []);
    }
    for (const file of workflowFiles(PRESET_ROOT)) {
      // The raw compiler adds a Checks permission that this six-permission App does not hold; reconcile removes exactly that line.
      const compiled = fs.readFileSync(path.join(directory, file), "utf8").replace(/\r\n/g, "\n");
      const adapted = file.endsWith(".lock.yml") ? compiled.replace(/^[ \t]*permission-checks: read\n/gm, "") : compiled;
      const expected = file === AW ? '{\n  "strict": true\n}\n' : readText(abs(file)).replace(/\r\n/g, "\n");
      assert.equal(adapted, expected, `${file} is what the compiler produces, with only the documented compatibility adaptations`);
    }
    assert.deepEqual(workflowFiles(directory), workflowFiles(PRESET_ROOT), "the compiler adds and removes no file of the fleet");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the validation-only form gh aw compile --strict --no-emit --json passes and writes nothing", { skip }, () => {
  const directory = scratchRepository();
  try {
    fs.cpSync(abs(".github"), path.join(directory, ".github"), { recursive: true });
    compilerConfig(directory);
    const before = workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]);
    const outcome = spawnSync("gh", ["aw", "compile", "--strict", "--no-emit", "--json"], { cwd: directory, env, encoding: "utf8", timeout: 600000 });
    assert.equal(outcome.status, 0, outcome.stderr);
    for (const element of JSON.parse(outcome.stdout)) assert.equal(element.valid, true, element.workflow);
    const after = workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]);
    assert.deepEqual(after, before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reconcile() with the real compiler regenerates the committed sources and locks with the config fallback, and a second run changes nothing", { skip }, async () => {
  const directory = scratchRepository();
  try {
    fs.copyFileSync(abs("sdlc.yaml"), path.join(directory, "sdlc.yaml"));
    fs.cpSync(abs("instructions"), path.join(directory, "instructions"), { recursive: true });
    fs.mkdirSync(path.join(directory, ".github", "aw"), { recursive: true });
    fs.copyFileSync(abs(".github", "aw", "actions-lock.json"), path.join(directory, ".github", "aw", "actions-lock.json"));
    const first = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(first.status, "ok", JSON.stringify(first.validationResults));
    assert.equal(first.generatedWorkflows.length, 13);
    const snapshot = workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]);
    for (const [file, text] of snapshot) {
      const expected = file === AW ? '{\n  "strict": true\n}\n' : readText(abs(file)).replace(/\r\n/g, "\n");
      assert.equal(text.replace(/\r\n/g, "\n"), expected, file);
    }
    const second = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(second.status, "ok");
    assert.deepEqual(workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]), snapshot);
    assert.equal(fs.readdirSync(path.join(directory, ".github", "workflows")).some((name) => /agentics-maintenance/.test(name)), false, "the compiler's maintenance workflows are removed");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reconcile() with the real compiler reconciles a non-empty protectedFilesExclude: the compiler's rejection of protected_files falls back to a strict-only aw.json", { skip }, async () => {
  const directory = scratchRepository();
  try {
    const manifest = presetManifest();
    manifest.protectedFilesExclude = ["/README.md", "CHANGELOG.md"];
    fs.writeFileSync(path.join(directory, "sdlc.yaml"), toYaml(manifest));
    fs.cpSync(abs("instructions"), path.join(directory, "instructions"), { recursive: true });
    fs.cpSync(abs(".github", "aw"), path.join(directory, ".github", "aw"), { recursive: true });
    const notes = [];
    const result = await reconcile(referenceRequest(), { cwd: directory, env: process.env, log: (line) => notes.push(line) });
    assert.equal(result.status, "ok", JSON.stringify(result.validationResults));
    assert.equal(result.generatedWorkflows.length, 13);
    assert.equal(notes.length, 1, "the rejected key is reported");
    assert.equal(fs.readFileSync(path.join(directory, ".github", "workflows", "aw.json"), "utf8"), '{\n  "strict": true\n}\n');
    for (const name of manifest.projects.filter((project) => project.driftAudit.enabled).flatMap((project) => [`drift-${project.projectKey}`, `implement-${project.projectKey}`])) {
      const source = fs.readFileSync(path.join(directory, ".github", "workflows", `${name}.md`), "utf8");
      assert.ok(/protected-files:\n\s+policy: blocked\n\s+exclude:\n\s+- \/README\.md\n\s+- CHANGELOG\.md\n/.test(source), `${name}: the list reaches the handler`);
      assert.ok(fs.existsSync(path.join(directory, ".github", "workflows", `${name}.lock.yml`)), `${name}: compiled`);
    }
    const onboardSource = fs.readFileSync(path.join(directory, ".github", "workflows", "sdlc-onboard.md"), "utf8");
    assert.ok(/protected-files:\n\s+policy: blocked\n\s+exclude: \[\]\n/.test(onboardSource), "sdlc-onboard stays isolated from top-level protectedFilesExclude");
    assert.ok(fs.existsSync(path.join(directory, ".github", "workflows", "sdlc-onboard.lock.yml")), "sdlc-onboard: compiled");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a manifest that the real compiler rejects comes back as status error with its diagnostics, and the tree is restored", { skip }, async () => {
  const directory = scratchRepository();
  try {
    fs.copyFileSync(abs("sdlc.yaml"), path.join(directory, "sdlc.yaml"));
    fs.cpSync(abs("instructions"), path.join(directory, "instructions"), { recursive: true });
    fs.cpSync(abs(".github", "aw"), path.join(directory, ".github", "aw"), { recursive: true });
    const clean = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(clean.status, "ok", JSON.stringify(clean.validationResults));
    const before = workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]);
    // The engine accepts any MCP server object; only the compiler knows that `command` is not a property of an HTTP server.
    const manifest = presetManifest();
    manifest.projects[0].driftAudit.knowledgeSources.mcpServers["docs-search"].command = 123;
    const broken = toYaml(manifest);
    assert.notEqual(broken, readText(abs("sdlc.yaml")));
    fs.writeFileSync(path.join(directory, "sdlc.yaml"), broken);
    const failed = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(failed.status, "error");
    const errors = failed.validationResults.flatMap((entry) => entry.errors);
    assert.ok(errors.every((error) => /^[a-z0-9-]+: .+/.test(error)));
    assert.ok(errors.some((error) => error.startsWith("compile-error: ") && /Unknown property: (command|url)/.test(error)), errors.join("\n"));
    assert.deepEqual(workflowFiles(directory).map((file) => [file, fs.readFileSync(path.join(directory, file), "utf8")]), before, "the previous render is back byte for byte");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the change policy, the model and the agent sandbox of an edge compile: every policy, a model on drift projects and on edges of both modes, and longer allowlists", { skip }, async () => {
  const directory = scratchRepository();
  try {
    const manifest = presetManifest();
    const policies = ["corrections-only", "corrections-and-additions", "judgement-and-flag"];
    const models = ["claude-opus-4.5", "opus", "gpt-5.1-codex", "openai/gpt-5", "copilot/gpt-5"];
    const expectedModels = new Map();
    manifest.projects.filter((project) => project.driftAudit.enabled).forEach((project, index) => {
      project.driftAudit.changePolicy = policies[index % policies.length];
      project.driftAudit.model = models[index % models.length];
      expectedModels.set(`drift-${project.projectKey}`, project.driftAudit.model);
      expectedModels.set(`implement-${project.projectKey}`, project.driftAudit.model);
    });
    manifest.dependencyEdges.forEach((edge, index) => {
      if (index % 2 === 0) edge.model = models[(index + 2) % models.length];
      edge.agentSandbox = { bashCommands: ["jq", "sed"] };
      if (edge.model !== undefined) expectedModels.set(`cascade-${edge.mode === "mechanical" ? "mechanical" : "ai"}-${edge.edgeId}`, edge.model);
    });
    assert.ok(manifest.dependencyEdges.some((edge) => edge.model !== undefined && edge.mode === "mechanical") && manifest.dependencyEdges.some((edge) => edge.model !== undefined && edge.mode === "ai-adaptation"), "both modes have a model");
    fs.writeFileSync(path.join(directory, "sdlc.yaml"), toYaml(manifest));
    fs.cpSync(abs("instructions"), path.join(directory, "instructions"), { recursive: true });
    fs.cpSync(abs(".github", "aw"), path.join(directory, ".github", "aw"), { recursive: true });
    const result = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(result.status, "ok", JSON.stringify(result.validationResults));
    assert.equal(result.generatedWorkflows.length, 13);
    for (const pair of result.generatedWorkflows) {
      const id = path.posix.basename(pair.lockYml, ".lock.yml");
      const lock = fs.readFileSync(path.join(directory, pair.lockYml), "utf8");
      const model = expectedModels.get(id);
      // without a model the compiler resolves one at run time (an expression); with one, the agent job runs the literal that the manifest names
      const literal = /^\s+COPILOT_MODEL: (?!\$\{\{)(.+)$/m.exec(lock)?.[1];
      assert.equal(literal, model, `${id}: the compiler wires a model exactly where the manifest names one`);
      if (model !== undefined) assert.ok(lock.includes(`GH_AW_ENGINE_MODEL: "${model}"`), `${id}: ${model}`);
    }
    const projects = manifest.projects.filter((project) => project.driftAudit.enabled);
    projects.forEach((project, index) => {
      const source = fs.readFileSync(path.join(directory, ".github", "workflows", `drift-${project.projectKey}.md`), "utf8");
      assert.ok(source.includes(`## Change policy: ${policies[index % policies.length]}\n`), project.projectKey);
    });
    const aiLock = fs.readFileSync(path.join(directory, ".github", "workflows", "cascade-ai-course-to-hub.lock.yml"), "utf8");
    assert.ok(aiLock.includes("--allow-tool shell(cd)") && aiLock.includes("--allow-tool shell(jq)"), "the allowlist of the agent of an AI adaptation reaches the compiled command line");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a model that the schema accepts and the compiler refuses comes back as status error with the compiler's diagnostic, and nothing is written", { skip }, async () => {
  const directory = scratchRepository();
  try {
    const manifest = minimalManifest();
    manifest.dependencyEdges[0].model = "gpt-5:high";
    fs.writeFileSync(path.join(directory, "sdlc.yaml"), toYaml(manifest));
    fs.mkdirSync(path.join(directory, ".github", "aw"), { recursive: true });
    fs.copyFileSync(abs(".github", "aw", "actions-lock.json"), path.join(directory, ".github", "aw", "actions-lock.json"));
    const result = await reconcile(referenceRequest(), { cwd: directory, env: process.env });
    assert.equal(result.status, "error", "the compiler is the check of the identifier: the schema only bounds its characters");
    const errors = result.validationResults.flatMap((entry) => entry.errors);
    assert.ok(errors.some((error) => error.startsWith("compile-error: ") && error.includes("engine.model")), errors.join("\n"));
    assert.equal(fs.existsSync(path.join(directory, ".github", "workflows", "cascade-mechanical-alpha-to-beta.md")), false, "the render is rolled back");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const [mode, secret, engineId, edgeMode = "mechanical"] of [
  ["copilot-requests", null, "copilot"],
  ["copilot-pat", null, "copilot"],
  ["api-key", "ANTHROPIC_API_KEY", "claude"],
  ["api-key", "GOOGLE_API_KEY", "gemini"],
  ["api-key", "OPENAI_API_KEY", "codex"],
  ["api-key", "OPENAI_API_KEY", "codex", "ai-adaptation"],
  ["api-key", "CUSTOM_PROVIDER_KEY", "claude"],
]) {
  test(`AC71 real compiler: ${mode}${secret ? `/${secret}` : ""} compiles a non-preset ${edgeMode} fleet on the ${engineId} engine and preserves credential wiring in its locks`, { skip }, async () => {
    const directory = scratchRepository();
    try {
      const manifest = minimalManifest();
      manifest.dependencyEdges[0].mode = edgeMode;
      if (secret) manifest.engineApiKeySecret = secret;
      fs.writeFileSync(path.join(directory, "sdlc.yaml"), toYaml(manifest));
      fs.mkdirSync(path.join(directory, ".github", "aw"), { recursive: true });
      fs.copyFileSync(abs(".github", "aw", "actions-lock.json"), path.join(directory, ".github", "aw", "actions-lock.json"));
      const result = await reconcile({ ...referenceRequest(), engineAuthMode: mode }, { cwd: directory, env });
      assert.equal(result.status, "ok", JSON.stringify(result.validationResults));
      assert.equal(result.generatedWorkflows.length, 4, "one mechanical, one drift, the implementation of its reports and onboarding");
      for (const pair of result.generatedWorkflows) {
        const text = fs.readFileSync(path.join(directory, pair.lockYml), "utf8");
        const lock = YAML.parse(text);
        assert.ok(lock.jobs.agent && lock.jobs.detection && lock.jobs.safe_outputs, `${pair.lockYml} is an actual compiled workflow`);
        assert.ok(text.includes(`"agent_id":"${engineId}"`), `${pair.lockYml}: compiled for the ${engineId} engine`);
        if (mode === "copilot-requests") {
          const permissions = JSON.stringify({ workflow: lock.permissions, agent: lock.jobs.agent.permissions });
          assert.ok(permissions.includes('"copilot-requests":"write"'), `${pair.lockYml}: request-based authentication is granted`);
        } else {
          const expected = secret ?? "COPILOT_GITHUB_TOKEN";
          assert.ok(text.includes(`secrets.${expected}`), `${pair.lockYml}: the credential is a secret reference`);
        }
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}
