// The Module Preset Protocol (SPEC-07 AC1-AC4, AC7): a module repository ships a data-only marker (.sdlc-module.yaml or .sdlc-module.json) that sdlc-onboard reads, validates
// against schemas/sdlc-module.schema.json and applies, field by field, over what the aiam detection and the standard inspection find. Reading it is the read-only inspection of
// AC45: nothing of the target is written and nothing of it is run. Every repository here is synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Ajv from "ajv";
import YAML from "yaml";
import { inspectRepository, localIdentity, localReader } from "../../bin/lib/inspect-repo.mjs";
import { MODULE_MARKER_FILES, edgePresetFor, projectPresetOf, readModulePreset, validateModulePreset } from "../../bin/lib/module-presets.mjs";
import { resolveMode, resolveStrategy, synthesizeEdge, synthesizeProject } from "../../bin/lib/synthesize.mjs";
import { REPO_ROOT, copyFixtureToGitRepo, createScenario, readFixture } from "./helpers/harness.mjs";

const MODULE = "example-owner/cloud-publish-module";
const UPSTREAM = "example-owner/upstream-skills";
const DOWNSTREAM = "example-owner/intake-module";
const INSTANCE = "example-owner/ai-assets";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SCHEMA_FILE = path.join(REPO_ROOT, "schemas", "sdlc-module.schema.json");
const SDLC_SCHEMA = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas", "sdlc.schema.json"), "utf8"));
const readSource = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), "utf8");

/** A reader over an object of { path: text }, as the inspection sees any repository; `reads` records what was read. */
function memoryReader(files, { failOn = [] } = {}) {
  const reads = [];
  return {
    reads,
    list: () => Object.keys(files),
    async read(file) {
      reads.push(file);
      if (failOn.includes(file)) throw new Error(`the reader failed on ${file}`);
      return Object.hasOwn(files, file) ? files[file] : null;
    },
  };
}
const identityOf = (repo) => ({ repo, defaultBranch: "main", headSha: "b".repeat(40) });
const inspect = (files, repo = MODULE, options) => inspectRepository(memoryReader(files), identityOf(repo), options);

// Every property of the marker, at the root, in a project preset, in an edge preset and in a publish hook.
const COMPLETE = Object.freeze({
  schemaVersion: "sdlc-module/v1",
  moduleType: "cloud-publish",
  verifyCommands: ["cloud-publish validate", "cloud-publish verify"],
  buildCommands: ["cloud-publish build"],
  codeownersPath: "docs/OWNERS",
  memoryPackPath: ".scns/memory-pack.md",
  publishHooks: [{ id: "release-receipt", event: "release", artifactPath: "receipts/release.json", description: "The receipt of a release." }],
  projects: [
    {
      projectKey: "cloud-publish-module",
      upkeepStrategy: "dependency-and-pattern-modernization",
      schedule: "7 5 * * 3",
      buildCommands: ["cloud-publish build --project"],
      verifyCommands: ["cloud-publish validate --project"],
      watchUrls: ["https://example.com/changelog"],
      packageManifests: ["package.json", "tools/package.json"],
      instructions: "Keep the publish module current.",
      draft: true,
      changePolicy: "corrections-and-additions",
      model: "example-model",
      agentSandbox: { installDependencies: true, bashCommands: ["npm"] },
      memoryPackPath: ".scns/project-pack.md",
    },
  ],
  dependencyEdges: [
    {
      upstreamRepo: UPSTREAM,
      mode: "ai-adaptation",
      provenanceFile: "provenance/source.json",
      provenanceJsonPointer: "/upstream/commit",
      importCommands: ["cloud-publish import"],
      preflightCommands: ["cloud-publish drift"],
      acceptCommands: ["cloud-publish accept"],
      buildCommands: ["cloud-publish build --edge"],
      verifyCommands: ["cloud-publish verify --edge"],
      allowedFiles: ["docs/**", "receipts/**"],
      installDirectories: ["."],
      pythonVersion: "3.12",
      nodeVersion: "22",
      setupSteps: [{ name: "Install the CLI", run: "python -m pip install cloud-publish" }],
      adaptationInstructions: "Adapt the documentation.",
      model: "example-edge-model",
      agentSandbox: { bashCommands: ["python"] },
      memoryPackPath: ".scns/edge-pack.md",
    },
  ],
});
const MINIMAL = Object.freeze({ moduleType: "intake", projects: [], dependencyEdges: [], verifyCommands: [] });
const clone = (value) => structuredClone(value);
const withChange = (base, change) => {
  const copy = clone(base);
  change(copy);
  return copy;
};

const REPO_FILES = {
  "package.json": JSON.stringify({ scripts: { test: "node --test", build: "node build.js" } }),
  ".github/CODEOWNERS": "* @lead-dev\n",
  "docs/OWNERS": "* @module-owner @example-owner/team\n",
  "provenance/source.json": JSON.stringify({ upstream: { commit: COMMIT } }),
};
/** A repository that has no provenance file at all. */
const NO_PROVENANCE = { "package.json": REPO_FILES["package.json"], ".github/CODEOWNERS": REPO_FILES[".github/CODEOWNERS"], "docs/OWNERS": REPO_FILES["docs/OWNERS"] };

/** Every file of a directory but the git directory, with its bytes: what "byte for byte as it was" means. */
function snapshotOf(directory) {
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (name === ".git") continue;
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else entries.push(`${path.relative(directory, full)}:${fs.readFileSync(full).toString("hex")}`);
    }
  };
  walk(directory);
  return entries.join("\n");
}

// --- AC1: the schema ---------------------------------------------------------------------------------------------------------------------------------------------------

test("AC1: schemas/sdlc-module.schema.json is a draft-07 document that compiles under Ajv strict mode without ajv-formats", () => {
  const schema = JSON.parse(readSource("schemas", "sdlc-module.schema.json"));
  assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#");
  assert.doesNotThrow(() => new Ajv({ allErrors: true, strict: true }).compile(schema));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), ["dependencyEdges", "moduleType", "projects", "verifyCommands"]);
  assert.equal(schema.properties.schemaVersion.const, "sdlc-module/v1");
  for (const name of ["moduleProjectPreset", "moduleEdgePreset"]) {
    assert.equal(schema.definitions[name].additionalProperties, false, name);
    assert.deepEqual(schema.definitions[name].required, [], name);
  }
  assert.equal(schema.properties.projects.items.$ref, "#/definitions/moduleProjectPreset");
  assert.equal(schema.properties.dependencyEdges.items.$ref, "#/definitions/moduleEdgePreset");
  assert.equal(schema.properties.verifyCommands.$ref, "#/definitions/commandList");
});

test("AC1: a minimal and a complete marker are valid, as JSON and as YAML, and every property of the schema is exercised by the complete marker", () => {
  for (const marker of [MINIMAL, COMPLETE]) {
    assert.deepEqual(validateModulePreset(marker), { valid: true, errors: [] });
    assert.deepEqual(validateModulePreset(JSON.parse(JSON.stringify(marker))), { valid: true, errors: [] });
    assert.deepEqual(validateModulePreset(YAML.parse(YAML.stringify(marker))), { valid: true, errors: [] });
  }
  const schema = JSON.parse(readSource("schemas", "sdlc-module.schema.json"));
  assert.deepEqual(Object.keys(schema.properties).sort(), ["buildCommands", "codeownersPath", "dependencyEdges", "memoryPackPath", "moduleType", "projects", "publishHooks", "schemaVersion", "verifyCommands"]);
  assert.deepEqual(Object.keys(schema.definitions.moduleProjectPreset.properties).sort(), Object.keys(COMPLETE.projects[0]).sort(), "every property of a project preset is exercised by the complete marker");
  assert.deepEqual(Object.keys(schema.definitions.moduleEdgePreset.properties).sort(), Object.keys(COMPLETE.dependencyEdges[0]).sort(), "every property of an edge preset is exercised by the complete marker");
});

const INVALID = {
  "no moduleType": (marker) => delete marker.moduleType,
  "no projects": (marker) => delete marker.projects,
  "no dependencyEdges": (marker) => delete marker.dependencyEdges,
  "no verifyCommands": (marker) => delete marker.verifyCommands,
  "an unknown key at the root": (marker) => (marker.extra = 1),
  "an upper-case moduleType": (marker) => (marker.moduleType = "Cloud-Publish"),
  "a moduleType with an underscore": (marker) => (marker.moduleType = "cloud_publish"),
  "an empty moduleType": (marker) => (marker.moduleType = ""),
  "another schemaVersion": (marker) => (marker.schemaVersion = "sdlc-module/v2"),
  "a verify command that is not a string": (marker) => (marker.verifyCommands = [1]),
  "an unknown key in a project preset": (marker) => (marker.projects[0].extra = true),
  "an unknown key in an edge preset": (marker) => (marker.dependencyEdges[0].extra = true),
  "an unknown key in a publish hook": (marker) => (marker.publishHooks[0].extra = true),
  "a publish hook without an event": (marker) => delete marker.publishHooks[0].event,
  "a publish hook without an id": (marker) => delete marker.publishHooks[0].id,
  "an unknown key in a setup step": (marker) => (marker.dependencyEdges[0].setupSteps[0].workingDirectory = "."),
  "a setup step without a command": (marker) => delete marker.dependencyEdges[0].setupSteps[0].run,
  "an unknown key in an agent sandbox": (marker) => (marker.projects[0].agentSandbox.extra = true),
  "an unknown key in an edge agent sandbox": (marker) => (marker.dependencyEdges[0].agentSandbox.installDependencies = true),
  "an unknown upkeepStrategy": (marker) => (marker.projects[0].upkeepStrategy = "weekly"),
  "an unknown changePolicy": (marker) => (marker.projects[0].changePolicy = "everything"),
  "an unknown mode": (marker) => (marker.dependencyEdges[0].mode = "manual"),
  "a watch URL that is not http or https": (marker) => (marker.projects[0].watchUrls = ["ftp://example.com/x"]),
  "a watch URL with a space": (marker) => (marker.projects[0].watchUrls = ["https://example.com/a b"]),
  "an empty package manifest pattern": (marker) => (marker.projects[0].packageManifests = [""]),
  "a draft that is not a boolean": (marker) => (marker.projects[0].draft = "yes"),
  "an empty model": (marker) => (marker.projects[0].model = ""),
  "a projectKey in upper case": (marker) => (marker.projects[0].projectKey = "Cloud"),
  "an upstreamRepo that is not a slug": (marker) => (marker.dependencyEdges[0].upstreamRepo = "not a slug"),
  "an upstreamRepo without an owner": (marker) => (marker.dependencyEdges[0].upstreamRepo = "upstream-skills"),
  "a provenance JSON pointer that does not start with a slash": (marker) => (marker.dependencyEdges[0].provenanceJsonPointer = "upstream/commit"),
  "an empty allowedFiles entry": (marker) => (marker.dependencyEdges[0].allowedFiles = [""]),
  "an empty pythonVersion": (marker) => (marker.dependencyEdges[0].pythonVersion = ""),
  "an empty nodeVersion": (marker) => (marker.dependencyEdges[0].nodeVersion = ""),
  "a leading slash in codeownersPath": (marker) => (marker.codeownersPath = "/docs/OWNERS"),
  "a parent segment in memoryPackPath": (marker) => (marker.memoryPackPath = "../pack.md"),
  "a parent segment in the middle of a path": (marker) => (marker.memoryPackPath = "a/../b.md"),
  "a backslash in a path": (marker) => (marker.dependencyEdges[0].provenanceFile = "provenance\\source.json"),
  "a C0 control character in a path": (marker) => (marker.dependencyEdges[0].installDirectories = ["a\u0001b"]),
  "a DEL character in a path": (marker) => (marker.memoryPackPath = "a\u007fb.md"),
  "a C1 control character in a path": (marker) => (marker.publishHooks[0].artifactPath = "a\u0085b.json"),
  "an empty path": (marker) => (marker.codeownersPath = ""),
  "a drive-letter path": (marker) => (marker.codeownersPath = "C:/OWNERS"),
  "a root memoryPackPath longer than 240 characters": (marker) => (marker.memoryPackPath = `${"a/".repeat(120)}p.md`),
  "a project memoryPackPath longer than 240 characters": (marker) => (marker.projects[0].memoryPackPath = `${"a/".repeat(120)}p.md`),
  "an edge memoryPackPath longer than 240 characters": (marker) => (marker.dependencyEdges[0].memoryPackPath = `${"a/".repeat(120)}p.md`),
};
for (const [label, change] of Object.entries(INVALID)) {
  test(`AC1: a marker with ${label} is invalid`, () => {
    const verdict = validateModulePreset(withChange(COMPLETE, change));
    assert.equal(verdict.valid, false);
    assert.ok(verdict.errors.length > 0);
  });
}

test("AC1: a path that stays inside the repository is valid, whatever it is called", () => {
  for (const value of [".scns/memory-pack.md", "docs/OWNERS", "a.b/c..d/e", "...", "dir/.hidden", "a b/c d.md", "ünïcode/файл.md", `${"a".repeat(237)}.md`]) {
    assert.equal(validateModulePreset(withChange(COMPLETE, (marker) => (marker.memoryPackPath = value))).valid, true, value);
  }
});

// --- AC2: reading the marker, read-only and never an exception ----------------------------------------------------------------------------------------------------------

test("AC2: the marker is looked for at the root, .sdlc-module.yaml before .sdlc-module.json, and only the file list is consulted when there is none", async () => {
  assert.deepEqual([...MODULE_MARKER_FILES], [".sdlc-module.yaml", ".sdlc-module.json"]);
  const none = memoryReader({ "package.json": "{}", "sub/.sdlc-module.yaml": YAML.stringify(MINIMAL) });
  const warnings = [];
  assert.equal(await readModulePreset(none, none.list(), warnings), null);
  assert.deepEqual(none.reads, [], "no file is read when the list holds no marker (a marker below the root is none)");
  assert.deepEqual(warnings, []);
  const both = memoryReader({ ".sdlc-module.json": JSON.stringify({ ...MINIMAL, moduleType: "from-json" }), ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, moduleType: "from-yaml" }) });
  const bothWarnings = [];
  assert.equal((await readModulePreset(both, both.list(), bothWarnings)).moduleType, "from-yaml");
  assert.deepEqual(both.reads, [".sdlc-module.yaml"], "the second marker is not even read");
  assert.deepEqual(bothWarnings, [".sdlc-module.json is ignored because .sdlc-module.yaml exists: a repository has one module marker"]);
  const jsonOnly = memoryReader({ ".sdlc-module.json": JSON.stringify(MINIMAL) });
  assert.deepEqual(await readModulePreset(jsonOnly, jsonOnly.list(), []), MINIMAL);
});

const BAD_MARKERS = {
  "an unreadable file": [{ ".sdlc-module.yaml": null }, ".sdlc-module.yaml could not be read; it is ignored"],
  "invalid YAML": [{ ".sdlc-module.yaml": "moduleType: [unclosed\n" }, ".sdlc-module.yaml is not valid YAML; it is ignored"],
  "YAML that is not a mapping": [{ ".sdlc-module.yaml": "- a\n- b\n" }, ".sdlc-module.yaml is not a YAML mapping; it is ignored"],
  "an empty YAML file": [{ ".sdlc-module.yaml": "" }, ".sdlc-module.yaml is not a YAML mapping; it is ignored"],
  "invalid JSON": [{ ".sdlc-module.json": "{ not json" }, ".sdlc-module.json is not valid JSON; it is ignored"],
  "JSON that is not an object": [{ ".sdlc-module.json": "[1, 2]" }, ".sdlc-module.json is not a JSON object; it is ignored"],
  "a document that breaks the schema": [{ ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, moduleType: "Not Kebab", extra: 1 }) }, [/^\.sdlc-module\.yaml is not a valid module marker \(/, /\/moduleType: must match pattern /, /\/extra: unknown key/, /\); it is ignored$/]],
  "a document without its required keys": [{ ".sdlc-module.json": "{}" }, [/^\.sdlc-module\.json is not a valid module marker \(/, /\/moduleType: required/, /\/projects: required/, /\/dependencyEdges: required/, /\/verifyCommands: required/, /\); it is ignored$/]],
  "an expression opener in a value": [
    { ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, verifyCommands: ["echo ${{ secrets.TOKEN }}"] }) },
    '.sdlc-module.yaml holds the GitHub Actions expression opener "${{", which no marker may hold; it is ignored',
  ],
  "an expression opener in a key": [
    { ".sdlc-module.json": JSON.stringify({ ...MINIMAL, projects: [{ agentSandbox: { "${{ x }}": 1 } }] }) },
    '.sdlc-module.json holds the GitHub Actions expression opener "${{", which no marker may hold; it is ignored',
  ],
};
for (const [label, [files, expected]] of Object.entries(BAD_MARKERS)) {
  test(`AC2: ${label} is a warning that names the file, and the marker is null, not an exception`, async () => {
    const file = Object.keys(files)[0];
    const reader = { list: () => [file], read: async () => files[file] };
    const warnings = [];
    assert.equal(await readModulePreset(reader, reader.list(), warnings), null);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    if (typeof expected === "string") assert.equal(warnings[0], expected);
    else for (const pattern of expected) assert.match(warnings[0], pattern);
  });
}

test("AC2: a read that throws or rejects is the warning that the file could not be read, and the inspection goes on without a marker", async () => {
  for (const failing of [
    { list: () => [".sdlc-module.yaml"], read: async () => Promise.reject(new Error("rejected")) },
    { list: () => [".sdlc-module.yaml"], read: () => { throw new Error("thrown"); } },
  ]) {
    const warnings = [];
    assert.equal(await readModulePreset(failing, failing.list(), warnings), null);
    assert.deepEqual(warnings, [".sdlc-module.yaml could not be read; it is ignored"]);
  }
  const reader = memoryReader({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) }, { failOn: [".sdlc-module.yaml"] });
  const inspection = await inspectRepository(reader, identityOf(MODULE));
  assert.equal("modulePreset" in inspection, false);
  assert.deepEqual(inspection.verifyCommands, ["npm test"], "the standard inspection stands");
  assert.ok(inspection.warnings.includes(".sdlc-module.yaml could not be read; it is ignored"));
});

test("AC2: a warning never echoes what the marker holds: not a value that breaks the schema and not a parser message", async () => {
  const secret = "Visible_Value_That_Must_Not_Be_Echoed";
  for (const text of [YAML.stringify({ ...MINIMAL, moduleType: secret }), `moduleType: ${secret}\n  broken: [`, JSON.stringify({ ...MINIMAL, projects: [{ upkeepStrategy: secret }] }), `{"a": "${secret}`]) {
    const file = text.startsWith("{") ? ".sdlc-module.json" : ".sdlc-module.yaml";
    const warnings = [];
    await readModulePreset({ list: () => [file], read: async () => text }, [file], warnings);
    assert.ok(warnings.length > 0);
    assert.equal(warnings.join("\n").includes(secret), false, warnings.join("\n"));
  }
});

test("AC2: the modules of the protocol read and parse, and never write, run or evaluate anything (AC45)", () => {
  const presets = readSource("bin", "lib", "module-presets.mjs");
  assert.equal(/node:child_process/.test(presets), false, "no child process");
  assert.equal((presets.match(/readFileSync\(/g) ?? []).length, 1, "the one read of a file is the schema's");
  assert.match(presets, /readFileSync\(SCHEMA_FILE, "utf8"\)/);
  for (const forbidden of [/writeFile/, /appendFile/, /\bunlink/, /\brm(?:Sync|dir)?\(/, /\bmkdir/, /\brename/, /\bcopyFile/, /\beval\(/, /new Function/, /\bimport\(/, /\bexec(?:Sync|File|FileSync)?\(/, /\bspawn/, /\bfork\(/, /\bfetch\(/]) {
    assert.equal(forbidden.test(presets), false, String(forbidden));
  }
  const inspection = readSource("bin", "lib", "inspect-repo.mjs");
  assert.deepEqual([...new Set([...inspection.matchAll(/\bfs\.(\w+)\(/g)].map((match) => match[1]))].sort(), ["existsSync", "readFileSync", "readdirSync", "statSync"]);
  const requests = [...inspection.matchAll(/\bapi\.request\(([^,)]*)/g)].map((match) => match[1].trim());
  assert.ok(requests.length >= 4);
  assert.deepEqual([...new Set(requests)], ['"GET"'], "every request of the inspection is a GET");
  assert.deepEqual([...inspection.matchAll(/\bspawnSync\(([^,]*),\s*\[([^\]]*)\]/g)].map((match) => [match[1], match[2].split(",")[0].trim()]), [['"git"', '"-C"']], "the one process is git -C <directory>");
  assert.equal(inspection.split("\n").filter((line) => line.includes("spawnSync(")).length, 1);
  assert.match(inspection, /function git\(directory, args\) \{\s*const outcome = spawnSync\("git", \["-C", directory, \.\.\.args\]/);
  assert.deepEqual(
    [...inspection.matchAll(/git\(directory, \[("[^\]]*)\]\)/g)].map((match) => match[1].split(",")[0].replace(/"/g, "")),
    ["remote", "symbolic-ref", "symbolic-ref", "rev-parse"],
    "four read-only git subcommands",
  );
  for (const forbidden of [/\bexecSync\(/, /\bexecFile(?:Sync)?\(/, /\bfork\(/, /\beval\(/, /new Function/, /\bimport\(/]) assert.equal(forbidden.test(inspection), false, String(forbidden));
  assert.equal(/node:child_process|node:fs/.test(readSource("bin", "lib", "synthesize.mjs")), false, "the synthesis touches neither the file system nor a process");
});

test("AC2: inspecting a repository that holds scripts and a marker with commands runs none of them and leaves the repository byte for byte as it was", async () => {
  const target = copyFixtureToGitRepo("node-app", "https://github.com/example-owner/cloud-publish-module.git");
  try {
    const sentinel = path.join(target.root, "ran.txt");
    const script = `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`;
    fs.writeFileSync(path.join(target.dir, "package.json"), JSON.stringify({ scripts: { test: script, build: script, postinstall: script, prepare: script } }));
    fs.writeFileSync(path.join(target.dir, ".sdlc-module.yaml"), YAML.stringify({ ...MINIMAL, verifyCommands: [script], buildCommands: [script], projects: [{ upkeepStrategy: "custom" }] }));
    execFileSync("git", ["add", "-A"], { cwd: target.dir });
    execFileSync("git", ["commit", "-q", "-m", "scripts"], { cwd: target.dir });
    const before = snapshotOf(target.dir);
    const inspection = await inspectRepository(localReader(target.dir), localIdentity(target.dir));
    assert.deepEqual(inspection.verifyCommands, [script], "the command of the marker is data of the inspection");
    assert.equal(fs.existsSync(sentinel), false, "none of the scripts and commands was run");
    assert.equal(snapshotOf(target.dir), before, "the target is byte for byte what it was");
    assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: target.dir, encoding: "utf8" }), "");
  } finally {
    target.cleanup();
  }
});

// --- AC3 (i): inspection, and the precedence of the marker over aiam and over the standard inspection -----------------------------------------------------------------------

const AIAM_POLICY = YAML.stringify({ surfaces_by_kind: { skill: ["github-copilot-marketplace"] }, classification_rank: ["public", "general"], codeowners_path: ".github/AIAM_OWNERS" });
const AIAM_PROVENANCE = JSON.stringify({ format: "aiam-upstream/1", repository: UPSTREAM, commit: COMMIT, assets: {} });
const AIAM_FILES = {
  "governance/policy.yaml": AIAM_POLICY,
  "governance/upstream-sync.yaml": YAML.stringify({ upstream_repository: UPSTREAM, provenance_file: "governance/upstream-provenance.json" }),
  "governance/upstream-provenance.json": AIAM_PROVENANCE,
  ".github/AIAM_OWNERS": "* @aiam-owner\n",
  ".github/CODEOWNERS": "* @lead-dev\n",
  "package.json": JSON.stringify({ scripts: { test: "node --test", build: "node build.js" } }),
};

test("AC3: a marker with no project preset applies its own verify and build commands and its codeownersPath over the standard inspection", async () => {
  const inspection = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, verifyCommands: ["intake validate"], buildCommands: ["intake build"], codeownersPath: "docs/OWNERS" }) });
  assert.deepEqual(inspection.verifyCommands, ["intake validate"]);
  assert.deepEqual(inspection.buildCommands, ["intake build"]);
  assert.deepEqual(inspection.codeowners, { present: true, individuals: ["module-owner"], teams: ["@example-owner/team"] });
  assert.deepEqual(inspection.modulePreset, { ...MINIMAL, verifyCommands: ["intake validate"], buildCommands: ["intake build"], codeownersPath: "docs/OWNERS" });
  assert.deepEqual(inspection.warnings, []);
});

test("AC3: the project preset's commands come before the marker's own, and a command list that is empty replaces nothing", async () => {
  const withProject = await inspect({ ...REPO_FILES, ".sdlc-module.json": JSON.stringify({ ...COMPLETE, projects: [{ verifyCommands: ["project verify"], buildCommands: ["project build"] }] }) });
  assert.deepEqual([withProject.verifyCommands, withProject.buildCommands], [["project verify"], ["project build"]]);
  const emptyProject = await inspect({ ...REPO_FILES, ".sdlc-module.json": JSON.stringify({ ...COMPLETE, projects: [{ verifyCommands: [], buildCommands: [] }] }) });
  assert.deepEqual([emptyProject.verifyCommands, emptyProject.buildCommands], [["npm test"], ["npm run build"]], "an empty list of the project preset replaces nothing");
  const emptyMarker = await inspect({ ...REPO_FILES, ".sdlc-module.json": JSON.stringify({ ...MINIMAL, projects: [{}] }) });
  assert.deepEqual([emptyMarker.verifyCommands, emptyMarker.buildCommands], [["npm test"], ["npm run build"]], "a marker with no command keeps the standard inspection's");
  assert.deepEqual(emptyMarker.codeowners.individuals, ["lead-dev"], "and the default CODEOWNERS file");
  assert.deepEqual(emptyMarker.warnings, []);
});

test("AC3: a marker wins field by field over an aiam instance, and what it leaves out falls back to the aiam detection and then to the standard inspection", async () => {
  const aiamOnly = await inspect(AIAM_FILES);
  assert.deepEqual(aiamOnly.verifyCommands, ["aiam validate", "aiam governance codeowners"]);
  assert.deepEqual(aiamOnly.codeowners.individuals, ["aiam-owner"], "the policy names the CODEOWNERS file");
  assert.equal(aiamOnly.aiam.upstreamRepo, UPSTREAM);
  assert.equal("modulePreset" in aiamOnly, false, "a repository without a marker is inspected as it always was");

  // the marker gives verify commands only: the build commands, the CODEOWNERS file, the provenance and the cascade of aiam stay
  const verifyOnly = await inspect({ ...AIAM_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, verifyCommands: ["module verify"] }) });
  assert.deepEqual(verifyOnly.verifyCommands, ["module verify"], "the marker wins");
  assert.deepEqual(verifyOnly.buildCommands, ["npm run build"], "the build commands fall back to the standard inspection");
  assert.deepEqual(verifyOnly.codeowners.individuals, ["aiam-owner"], "the CODEOWNERS file falls back to the aiam policy");
  assert.deepEqual(verifyOnly.aiam, aiamOnly.aiam, "the aiam detection is unchanged");
  assert.deepEqual(verifyOnly.provenanceFiles, aiamOnly.provenanceFiles);

  // the marker gives the CODEOWNERS file: it is the one that is read, and the allowed files of the cascade name it
  const withOwners = await inspect({ ...AIAM_FILES, "docs/OWNERS": "* @module-owner\n", ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, codeownersPath: "docs/OWNERS" }) });
  assert.deepEqual(withOwners.codeowners.individuals, ["module-owner"]);
  assert.deepEqual(withOwners.verifyCommands, ["aiam validate", "aiam governance codeowners"], "an empty verifyCommands of the marker replaces nothing");
  assert.ok(withOwners.aiam.allowedFiles.includes("docs/OWNERS") && !withOwners.aiam.allowedFiles.includes(".github/AIAM_OWNERS"), withOwners.aiam.allowedFiles.join(","));
});

test("AC3: the provenance file that an edge preset names is listed with the commit at the pointer that it names (and the first commit key without one)", async () => {
  const named = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) });
  assert.deepEqual(named.provenanceFiles, [{ path: "provenance/source.json", commit: COMMIT, pointer: "/upstream/commit" }]);
  const unpointed = await inspect({
    ...REPO_FILES,
    "provenance/source.json": JSON.stringify({ other: { commit: "f".repeat(40) }, upstream: { commit: COMMIT } }),
    ".sdlc-module.yaml": YAML.stringify(withChange(COMPLETE, (marker) => delete marker.dependencyEdges[0].provenanceJsonPointer)),
  });
  assert.deepEqual(unpointed.provenanceFiles.map((entry) => [entry.path, entry.pointer]), [["provenance/source.json", "/other/commit"]], "the first commit key, as the name scan finds it");
  const wrongPointer = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(withChange(COMPLETE, (marker) => (marker.dependencyEdges[0].provenanceJsonPointer = "/nothing/here"))) });
  assert.deepEqual(wrongPointer.provenanceFiles, [{ path: "provenance/source.json", commit: null, pointer: "/nothing/here" }]);
  const missingFile = await inspect({ ".github/CODEOWNERS": "* @lead-dev\n", ".sdlc-module.yaml": YAML.stringify(COMPLETE) });
  assert.deepEqual(missingFile.provenanceFiles, []);
  assert.ok(missingFile.warnings.includes(".sdlc-module.yaml names the provenance file provenance/source.json, which the repository does not contain"), missingFile.warnings.join("\n"));
});

// --- AC3 (ii): synthesis ----------------------------------------------------------------------------------------------------------------------------------------------

const upstreamInspection = (extra = {}) => ({
  repo: UPSTREAM,
  defaultBranch: "main",
  headSha: "c".repeat(40),
  packageManifests: [],
  scriptNames: [],
  buildCommands: [],
  verifyCommands: [],
  importScripts: [],
  workflows: [],
  provenanceFiles: [],
  codeowners: { present: false, individuals: [], teams: [] },
  warnings: [],
  ...extra,
});

test("AC3: the project preset supplies the schedule, the watch URLs, the package manifests, the instructions, the draft flag, the change policy, the model, the sandbox and the memory pack", async () => {
  const inspection = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) });
  const strategy = resolveStrategy("auto", { watchUrls: [], inspection });
  assert.equal(strategy, "dependency-and-pattern-modernization", "auto resolves to the strategy of the preset");
  assert.equal(resolveStrategy("custom", { watchUrls: [], inspection }), "custom", "a strategy that was asked for is not replaced");
  const project = synthesizeProject({ inspection, strategy });
  assert.equal(project.projectKey, "cloud-publish-module");
  assert.equal(project.memoryPack, ".scns/project-pack.md", "the preset's own path comes before the marker's");
  assert.deepEqual(project.driftAudit, {
    enabled: true,
    schedule: "7 5 * * 3",
    upkeepStrategy: "dependency-and-pattern-modernization",
    instructions: "Keep the publish module current.",
    instructionsFile: null,
    knowledgeSources: {
      watchUrls: [{ url: "https://example.com/changelog", label: "example.com/changelog", kind: "changelog" }],
      packageManifests: ["package.json", "tools/package.json"],
      mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp@latest"] } },
    },
    buildCommands: ["cloud-publish build --project"],
    verifyCommands: ["cloud-publish validate --project"],
    draft: true,
    reviewers: ["module-owner"],
    changePolicy: "corrections-and-additions",
    model: "example-model",
    agentSandbox: { installDependencies: true, bashCommands: ["npm"] },
  });
  const modulePack = synthesizeProject({ inspection: await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, memoryPackPath: ".scns/module-pack.md", projects: [{}] }) }), strategy: "custom" });
  assert.equal(modulePack.memoryPack, ".scns/module-pack.md", "the marker's path when the preset has none");
});

test("AC3: a flag wins over the preset (the schedule, the watch URLs and the instructions), and a project without a marker is the entry that it always was", async () => {
  const inspection = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) });
  const flagged = { url: "https://news.example.org/blog", label: "news.example.org/blog", kind: "blog" };
  const byFlag = synthesizeProject({ inspection, strategy: "custom", watchUrls: [flagged], schedule: "1 2 * * 4", instructions: "From the flag.", explicit: new Set(["watch-url", "schedule", "instructions"]) });
  assert.equal(byFlag.driftAudit.schedule, "1 2 * * 4");
  assert.deepEqual(byFlag.driftAudit.knowledgeSources.watchUrls, [flagged]);
  assert.equal(byFlag.driftAudit.instructions, "From the flag.");
  const fileInstructions = synthesizeProject({ inspection, strategy: "custom", instructions: "", explicit: new Set(["instructions"]) });
  assert.equal(fileInstructions.driftAudit.instructions, "", "--instructions that names a file leaves the inline instructions empty: the preset's are not added to it");
  const plain = await inspect(REPO_FILES);
  assert.equal("modulePreset" in plain, false);
  const project = synthesizeProject({ inspection: plain, strategy: "custom" });
  assert.deepEqual(Object.keys(project), ["projectKey", "repo", "defaultBranch", "deconflictInRepoSchedules", "deconflictWorkflowIds", "driftAudit"]);
  assert.deepEqual(Object.keys(project.driftAudit), ["enabled", "schedule", "upkeepStrategy", "instructions", "instructionsFile", "knowledgeSources", "buildCommands", "verifyCommands", "draft", "reviewers"]);
  assert.equal(project.driftAudit.draft, false);
});

test("AC3: a watch URL of the marker that --watch-url would refuse is still written, with the label and the kind of its text, for the reconciler to judge", async () => {
  const inspection = await inspect({ ...REPO_FILES, ".sdlc-module.json": JSON.stringify({ ...MINIMAL, projects: [{ watchUrls: ["http://example.com/releases", "https://example.com/blog/feed.atom"] }] }) });
  const project = synthesizeProject({ inspection, strategy: "custom" });
  assert.deepEqual(project.driftAudit.knowledgeSources.watchUrls, [
    { url: "http://example.com/releases", label: "http://example.com/releases", kind: "changelog" },
    { url: "https://example.com/blog/feed.atom", label: "example.com/blog/feed.atom", kind: "blog" },
  ]);
});

test("AC3: the edge preset is the entry whose upstreamRepo is the upstream, without regard to case, or the first entry when that names none", async () => {
  const marker = (edges) => ({ ...MINIMAL, dependencyEdges: edges });
  const [first, second] = [{ upstreamRepo: "Example-Owner/Other", mode: "mechanical" }, { upstreamRepo: "EXAMPLE-OWNER/UPSTREAM-SKILLS", mode: "ai-adaptation" }];
  assert.deepEqual(edgePresetFor(marker([first, second]), UPSTREAM), { preset: second, refused: null });
  assert.deepEqual(edgePresetFor(marker([{ mode: "mechanical" }, second]), "example-owner/someone-else"), { preset: { mode: "mechanical" }, refused: null }, "the first entry that names no upstream");
  assert.deepEqual(edgePresetFor(marker([first, second]), "example-owner/someone-else"), { preset: null, refused: ["Example-Owner/Other", "EXAMPLE-OWNER/UPSTREAM-SKILLS"] });
  assert.deepEqual(edgePresetFor(marker([]), UPSTREAM), { preset: null, refused: null });
  assert.deepEqual(edgePresetFor(null, UPSTREAM), { preset: null, refused: null });
  assert.equal(projectPresetOf(null), null);
  assert.deepEqual(projectPresetOf({ projects: [{ draft: true }, { draft: false }] }), { draft: true }, "the first project entry");
  assert.equal(resolveMode("auto", { importScripts: [], aiam: undefined }, { mode: "mechanical" }), "mechanical", "auto resolves to the mode of the preset");
  assert.equal(resolveMode("ai-adaptation", { importScripts: [], aiam: undefined }, { mode: "mechanical" }), "ai-adaptation", "a mode that was asked for is not replaced");
  assert.equal(resolveMode("auto", { importScripts: [1], aiam: undefined }, {}), "mechanical", "a preset with no mode leaves the standard resolution");
});

test("AC3: the edge is synthesized from the edge preset of the downstream marker, which wins over what the downstream inspection finds, and every field of the preset reaches it", async () => {
  const downstream = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) }, DOWNSTREAM);
  const synthesized = synthesizeEdge({ upstream: upstreamInspection(), downstream, mode: "auto" });
  assert.deepEqual(synthesized.missing, []);
  assert.equal(synthesized.baselineSource, "the commit recorded by the downstream provenance file provenance/source.json");
  assert.deepEqual(synthesized.edge, {
    edgeId: "upstream-skills",
    upstreamRepo: UPSTREAM,
    upstreamKey: "upstream-skills",
    upstreamSlug: "UPSTREAM_SKILLS",
    upstreamDefaultBranch: "main",
    initialBaselineSha: COMMIT,
    downstreamRepo: DOWNSTREAM,
    mode: "ai-adaptation",
    schedule: null,
    onCommitOnlyAdvance: "noop",
    stateVariable: "SDLC_SYNC_STATE_UPSTREAM_SKILLS",
    provenanceFile: "provenance/source.json",
    provenanceJsonPointer: "/upstream/commit",
    branchName: "sdlc/cascade-upstream-skills",
    closeOlderKey: "sdlc-cascade-upstream-skills",
    reviewers: ["module-owner"],
    installDirectories: ["."],
    pythonVersion: "3.12",
    nodeVersion: "22",
    setupSteps: [{ name: "Install the CLI", run: "python -m pip install cloud-publish" }],
    importCommands: ["cloud-publish import"],
    preflightCommands: ["cloud-publish drift"],
    acceptCommands: ["cloud-publish accept"],
    buildCommands: ["cloud-publish build --edge"],
    verifyCommands: ["cloud-publish verify --edge"],
    adaptationInstructions: "Adapt the documentation.",
    allowedFiles: ["docs/**", "receipts/**"],
    protectedFilesExclude: [],
    autoMerge: false,
    immutableGates: { zeroDiffPaths: [] },
    model: "example-edge-model",
    agentSandbox: { bashCommands: ["python"] },
    memoryPack: ".scns/edge-pack.md",
  });
  const asked = synthesizeEdge({ upstream: upstreamInspection(), downstream, mode: "mechanical" });
  assert.equal(asked.edge.mode, "mechanical", "--mode wins over the preset");
  const moduleLevel = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(withChange(COMPLETE, (value) => delete value.dependencyEdges[0].memoryPackPath)) }, DOWNSTREAM);
  assert.equal(synthesizeEdge({ upstream: upstreamInspection(), downstream: moduleLevel, mode: "auto" }).edge.memoryPack, ".scns/memory-pack.md", "the marker's own path when the preset has none");
});

test("AC3: an edge preset that is nearly empty falls back to the downstream inspection for everything that it leaves out", async () => {
  const downstream = await inspect(
    { ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, dependencyEdges: [{ provenanceFile: "provenance/source.json", provenanceJsonPointer: "/upstream/commit" }] }) },
    DOWNSTREAM,
  );
  const { edge, missing } = synthesizeEdge({ upstream: upstreamInspection(), downstream, mode: "auto" });
  assert.deepEqual(missing, []);
  assert.equal(edge.mode, "ai-adaptation");
  assert.deepEqual([edge.importCommands, edge.preflightCommands, edge.acceptCommands, edge.adaptationInstructions], [[], [], [], ""]);
  assert.deepEqual([edge.buildCommands, edge.verifyCommands], [["npm run build"], ["npm test"]]);
  assert.deepEqual(edge.allowedFiles, ["provenance/**"]);
  for (const key of ["installDirectories", "pythonVersion", "nodeVersion", "setupSteps", "model", "agentSandbox", "memoryPack"]) assert.equal(Object.hasOwn(edge, key), false, key);
});

test("AC3: a marker whose edge presets all name another upstream refuses the edge and says which upstream it names, and a preset that names none is applied", async () => {
  const downstream = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) }, DOWNSTREAM);
  const refused = synthesizeEdge({ upstream: upstreamInspection({ repo: "example-owner/some-other-repo" }), downstream, mode: "auto" });
  assert.equal(refused.edge, null);
  assert.deepEqual(refused.missing, [`upstreamRepo (the module marker of ${DOWNSTREAM} names ${UPSTREAM} as its upstream, not example-owner/some-other-repo; onboard ${UPSTREAM}, or correct that file)`]);
  const unnamed = await inspect({ ...NO_PROVENANCE, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, dependencyEdges: [{ mode: "mechanical" }] }) }, DOWNSTREAM);
  const applied = synthesizeEdge({ upstream: upstreamInspection({ repo: "example-owner/some-other-repo" }), downstream: unnamed, mode: "auto" });
  assert.deepEqual(applied.missing, [`provenanceFile, provenanceJsonPointer and allowedFiles (no provenance file found in ${DOWNSTREAM}; exactly one is needed)`], "the standard checks still apply to what the preset leaves out");
});

test("AC3: a preset that names a provenance file that is not there is refused with the reason, and one whose pointer holds no commit yet starts from the upstream head", async () => {
  const gone = await inspect({ ...NO_PROVENANCE, ".sdlc-module.yaml": YAML.stringify(COMPLETE) }, DOWNSTREAM);
  assert.deepEqual(synthesizeEdge({ upstream: upstreamInspection(), downstream: gone, mode: "auto" }).missing, [`provenanceFile (provenance/source.json, named by the module marker of ${DOWNSTREAM}, is not a file of ${DOWNSTREAM} that can be read as JSON)`]);
  const noCommit = await inspect({ ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(withChange(COMPLETE, (marker) => (marker.dependencyEdges[0].provenanceJsonPointer = "/upstream/missing"))) }, DOWNSTREAM);
  const started = synthesizeEdge({ upstream: upstreamInspection(), downstream: noCommit, mode: "auto" });
  assert.deepEqual(started.missing, []);
  assert.equal(started.edge.provenanceJsonPointer, "/upstream/missing", "the pointer is the preset's: it is the module that says where its provenance is");
  assert.equal(started.edge.initialBaselineSha, "c".repeat(40), "there is no commit at it, so the baseline is the head of the upstream");
  assert.match(started.baselineSource, /^the head of example-owner\/upstream-skills@main at inspection time$/);
});

test("AC3: an edge preset wins over an aiam library's upstream-sync.yaml, and one that names neither the provenance file nor the upstream still answers to it", async () => {
  const aiam = await inspect({ ...AIAM_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, dependencyEdges: [{ mode: "ai-adaptation", importCommands: ["module import"] }] }) }, DOWNSTREAM);
  const fromAiam = synthesizeEdge({ upstream: upstreamInspection(), downstream: aiam, mode: "auto" });
  assert.deepEqual(fromAiam.missing, []);
  assert.equal(fromAiam.edge.mode, "ai-adaptation", "the marker's mode wins over the mechanical mode that the aiam import command gives");
  assert.deepEqual(fromAiam.edge.importCommands, ["module import"], "the marker's import commands win over aiam sync-upstream");
  assert.equal(fromAiam.edge.provenanceFile, "governance/upstream-provenance.json", "the provenance file that the preset leaves out is the aiam one");
  assert.deepEqual(fromAiam.edge.allowedFiles, aiam.aiam.allowedFiles, "so are the allowed files");
  const elsewhere = synthesizeEdge({ upstream: upstreamInspection({ repo: "example-owner/some-other-repo" }), downstream: aiam, mode: "auto" });
  assert.match(elsewhere.missing.join("\n"), /upstreamRepo \(governance\/upstream-sync\.yaml of example-owner\/intake-module names example-owner\/upstream-skills as its upstream/, "a preset with no upstream leaves that check to aiam");
  const named = await inspect(
    { ...AIAM_FILES, "provenance/source.json": JSON.stringify({ upstream: { commit: "e".repeat(40) } }), ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, dependencyEdges: [{ upstreamRepo: "example-owner/some-other-repo", provenanceFile: "provenance/source.json" }] }) },
    DOWNSTREAM,
  );
  const wins = synthesizeEdge({ upstream: upstreamInspection({ repo: "example-owner/some-other-repo" }), downstream: named, mode: "auto" });
  assert.deepEqual(wins.missing, [], "a preset that names its upstream and its provenance file is not compared with the library's own configuration");
  assert.equal(wins.edge.provenanceFile, "provenance/source.json");
  assert.equal(wins.edge.initialBaselineSha, "e".repeat(40));
});

// --- AC3 (iii) and the whole of onboarding ----------------------------------------------------------------------------------------------------------------------------------

const repo = (id, files) => ({ id, defaultBranch: "main", headSha: "a".repeat(40), files });

test("AC3: sdlc-onboard --repo <a cloud-publish module> writes the project of its marker (YAML), with a memory pack, as a schema-valid entry", async () => {
  const scenario = await createScenario({
    fake: { repos: { [MODULE]: repo(9101, { ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify(COMPLETE) }) } },
    workspace: { manifest: readFixture("manifest.empty.yaml") },
  });
  try {
    const result = await scenario.onboard(["--repo", MODULE], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /example-owner\/cloud-publish-module ships a module marker \(moduleType cloud-publish\)/);
    assert.doesNotMatch(result.stderr, /warning/);
    const data = YAML.parse(scenario.workspace.read("sdlc.yaml"));
    assert.deepEqual(data.projects.map((entry) => entry.projectKey), ["cloud-publish-module"]);
    const [project] = data.projects;
    assert.equal(project.driftAudit.upkeepStrategy, "dependency-and-pattern-modernization");
    assert.equal(project.driftAudit.schedule, "7 5 * * 3");
    assert.equal(project.driftAudit.changePolicy, "corrections-and-additions");
    assert.deepEqual(project.driftAudit.verifyCommands, ["cloud-publish validate --project"]);
    assert.equal(project.memoryPack, ".scns/project-pack.md");
    assert.equal(project.driftAudit.draft, true);
    assertSdlcValid(data);
    assert.equal(scenario.reconcile.calls.length, 1);
    // every request of the inspection was a GET: the target is read through the API and never written
    const targetRequests = scenario.fake.log.filter((entry) => entry.path.includes("/example-owner/cloud-publish-module"));
    assert.ok(targetRequests.length > 0);
    assert.deepEqual([...new Set(targetRequests.map((entry) => entry.method))], ["GET"]);
  } finally {
    await scenario.cleanup();
  }
});

test("AC3: sdlc-onboard --repo <upstream> --downstream <an intake module> writes the edge of the downstream's marker (JSON), and the flags still win", async () => {
  const marker = withChange(COMPLETE, (value) => {
    value.moduleType = "intake";
    value.dependencyEdges[0].upstreamRepo = UPSTREAM.toUpperCase();
    delete value.dependencyEdges[0].memoryPackPath;
  });
  const scenario = await createScenario({
    fake: { repos: { [UPSTREAM]: repo(9001, { "README.md": "# upstream\n" }), [DOWNSTREAM]: repo(9102, { ...REPO_FILES, ".sdlc-module.json": JSON.stringify(marker) }) } },
    workspace: { manifest: readFixture("manifest.empty.yaml") },
  });
  try {
    const result = await scenario.onboard(["--repo", UPSTREAM, "--downstream", DOWNSTREAM, "--mode", "mechanical"], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(result.code, 0, result.stderr);
    const data = YAML.parse(scenario.workspace.read("sdlc.yaml"));
    const [edge] = data.dependencyEdges;
    assert.equal(edge.edgeId, "upstream-skills");
    assert.equal(edge.mode, "mechanical", "--mode wins over the marker");
    assert.deepEqual([edge.importCommands, edge.allowedFiles, edge.provenanceJsonPointer, edge.initialBaselineSha], [["cloud-publish import"], ["docs/**", "receipts/**"], "/upstream/commit", COMMIT]);
    assert.equal(edge.memoryPack, ".scns/memory-pack.md");
    assert.deepEqual(edge.setupSteps, [{ name: "Install the CLI", run: "python -m pip install cloud-publish" }]);
    const hub = data.projects.find((entry) => entry.repo === DOWNSTREAM);
    assert.equal(hub.driftAudit.enabled, false, "the downstream is a hub, not a project that gains a workflow");
    assert.equal(hub.driftAudit.upkeepStrategy, "dependency-and-pattern-modernization", "its own marker's strategy");
    assertSdlcValid(data);
  } finally {
    await scenario.cleanup();
  }
});

test("AC3: a scns marker with a memory pack at the module level and no project preset onboards, and an unrelated flag set does not lose it", async () => {
  const marker = { moduleType: "scns", projects: [], dependencyEdges: [], verifyCommands: ["scns check"], memoryPackPath: ".scns/memory-pack.md" };
  const scenario = await createScenario({
    fake: { repos: { "example-owner/scns": repo(9103, { ".sdlc-module.yaml": YAML.stringify(marker), "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }) } },
    workspace: { manifest: readFixture("manifest.empty.yaml") },
  });
  try {
    const result = await scenario.onboard(["--repo", "example-owner/scns", "--schedule", "0 7 * * 3", "--instructions", "Follow the module."], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(result.code, 0, result.stderr);
    const [project] = YAML.parse(scenario.workspace.read("sdlc.yaml")).projects;
    assert.equal(project.memoryPack, ".scns/memory-pack.md");
    assert.deepEqual(project.driftAudit.verifyCommands, ["scns check"]);
    assert.equal(project.driftAudit.schedule, "0 7 * * 3");
    assert.equal(project.driftAudit.instructions, "Follow the module.");
    assert.equal(project.driftAudit.upkeepStrategy, "dependency-and-pattern-modernization", "auto resolves as it does for a repository without a marker: it has a package manifest");
    assert.match(scenario.workspace.read("instructions/scns.md"), /Verify: `scns check`/);
  } finally {
    await scenario.cleanup();
  }
});

test("AC3/AC4: an aiam library that carries a marker and its aiam files is onboarded with the marker first and the aiam cascade for the rest", async () => {
  const marker = { moduleType: "aiam-library", verifyCommands: ["module verify"], projects: [], dependencyEdges: [{ upstreamRepo: UPSTREAM }] };
  const scenario = await createScenario({
    fake: {
      repos: {
        [UPSTREAM]: repo(9001, { "README.md": "# upstream\n" }),
        [DOWNSTREAM]: repo(9104, { ...AIAM_FILES, ".sdlc-module.json": JSON.stringify(marker) }),
      },
    },
    workspace: { manifest: readFixture("manifest.empty.yaml") },
  });
  try {
    const result = await scenario.onboard(["--repo", UPSTREAM, "--downstream", DOWNSTREAM], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(result.code, 0, result.stderr);
    const [edge] = YAML.parse(scenario.workspace.read("sdlc.yaml")).dependencyEdges;
    assert.deepEqual(edge.verifyCommands, ["module verify"], "the marker wins");
    assert.deepEqual(edge.importCommands, ["aiam sync-upstream --from <checkout>"], "and what it leaves out is the aiam value");
    assert.equal(edge.provenanceFile, "governance/upstream-provenance.json");
    assert.equal(edge.pythonVersion, "3.12");
    assert.deepEqual(edge.reviewers, ["aiam-owner"]);
  } finally {
    await scenario.cleanup();
  }
});

test("AC3: a marker that holds a credential is refused as soon as it is read: nothing is printed, written or sent, and the credential is never echoed", async () => {
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const scenario = await createScenario({
    fake: { repos: { [MODULE]: repo(9105, { ...REPO_FILES, ".sdlc-module.yaml": YAML.stringify({ ...MINIMAL, projects: [{ instructions: `use ${token} to publish` }] }) }) } },
    workspace: { manifest: readFixture("manifest.empty.yaml") },
  });
  try {
    const result = await scenario.onboard(["--repo", MODULE], { env: scenario.env(scenario.appCredentials()) });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /a name or a path detected in the inspected repository appears to contain a credential/);
    assert.equal(`${result.stdout}${result.stderr}`.includes(token), false);
    assert.equal(scenario.workspace.read("sdlc.yaml"), readFixture("manifest.empty.yaml"));
    assert.equal(scenario.workspace.exists("instructions"), false);
    assert.equal(scenario.reconcile.calls.length, 0);
    assert.deepEqual(scenario.fake.requests("POST /repos/:owner/:repo/actions/variables"), []);
  } finally {
    await scenario.cleanup();
  }
});

// --- AC4: the aiam repositories that carry no usable marker ----------------------------------------------------------------------------------------------------------------

for (const [label, marker] of [
  ["a marker that is not valid YAML", "moduleType: [unclosed\n"],
  ["a marker that breaks the schema", YAML.stringify({ moduleType: "BAD", verifyCommands: [] })],
  ["a marker that holds an expression opener", YAML.stringify({ ...MINIMAL, verifyCommands: ["echo ${{ github.token }}"] })],
]) {
  test(`AC4: an aiam instance with ${label} is inspected exactly as one without, plus the warning that names the marker`, async () => {
    const plain = await inspect(AIAM_FILES, INSTANCE);
    const marked = await inspect({ ...AIAM_FILES, ".sdlc-module.yaml": marker }, INSTANCE);
    assert.equal("modulePreset" in marked, false);
    assert.equal(marked.warnings.length, plain.warnings.length + 1);
    assert.match(marked.warnings[0], /^\.sdlc-module\.yaml /);
    assert.deepEqual({ ...marked, warnings: plain.warnings }, plain);
  });
}

test("AC4: the three markers of an aiam repository still make it one: policy.yaml (an instance), upstream-sync.yaml (its cascade) and a pyproject.toml of the package (the toolkit)", async () => {
  const instance = await inspect(AIAM_FILES, INSTANCE);
  assert.equal(instance.aiam.kind, "instance");
  assert.deepEqual(instance.verifyCommands, ["aiam validate", "aiam governance codeowners"]);
  assert.deepEqual([instance.aiam.upstreamRepo, instance.aiam.provenanceFile, instance.aiam.importCommands, instance.aiam.pythonVersion], [UPSTREAM, "governance/upstream-provenance.json", ["aiam sync-upstream --from <checkout>"], "3.12"]);
  assert.deepEqual(instance.aiam.allowedFiles, ["assets/**", "governance/cowork-preferences-source.md", ".github/AIAM_OWNERS", "governance/upstream-provenance.json"]);
  const toolkit = await inspect({ "pyproject.toml": '[project]\nname = "aiam"\n' }, "example-owner/aiam");
  assert.deepEqual([toolkit.aiam, toolkit.verifyCommands], [{ kind: "engine" }, ["python -m pytest -q"]]);
});

// --- AC7: the schema is part of the package ---------------------------------------------------------------------------------------------------------------------------------

test("AC7: the schema is reachable through the exports of the package (./schemas/*), which keeps its five export keys, and it is in the package files", () => {
  const pkg = JSON.parse(readSource("package.json"));
  assert.deepEqual(Object.keys(pkg.exports).sort(), ["./drift-lib", "./package.json", "./reconcile", "./schemas/*", "./script-kit"]);
  assert.equal(pkg.exports["./schemas/*"], "./schemas/*");
  assert.ok(pkg.files.includes("schemas") && pkg.files.includes("bin"));
  const resolved = import.meta.resolve("ai-sdlc-factory/schemas/sdlc-module.schema.json");
  assert.ok(resolved.endsWith("/schemas/sdlc-module.schema.json"), resolved);
  assert.equal(fs.existsSync(new URL(resolved)), true);
});

/** The projects and edges of an entry that onboarding wrote are valid against schemas/sdlc.schema.json (with the roots that the manifest has). */
function assertSdlcValid(data) {
  const validate = new Ajv({ allErrors: true, strict: true }).compile(SDLC_SCHEMA);
  assert.equal(validate(data), true, JSON.stringify(validate.errors));
}
