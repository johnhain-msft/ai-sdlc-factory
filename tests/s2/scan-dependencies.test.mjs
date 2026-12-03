// SPEC-07 AC14: src/drift/scan-dependencies.mjs, the work list of the dependency-and-pattern-modernization upkeep strategy.
//
// The scan reads the manifests and lockfiles of the target checkout (package.json, package-lock.json, pyproject.toml, requirements*.txt), compares them with the `manifestDependencies` that the
// watch index of the last successful run recorded, and writes sources/changes.md, sources/dependency-scan.json and the watch index with the key `manifestDependencies` merged in. It never
// changes the target, runs nothing of it and makes no network request. The first test is the two-run cycle that the workflow makes: run 1 on checkout v1, its watch index handed on as
// `--previous`, run 2 on checkout v2.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { run } from "../../src/drift/scan-dependencies.mjs";
import { NO_BASELINE } from "../../src/drift/lib/manifest-scan.mjs";
import { WATCHED_BEGIN, WATCHED_END } from "../../src/drift/lib/work-list.mjs";
import { forceRemove, hashTree, listTree, tempDir, writeTree } from "./helpers/fixtures.mjs";
import { invoke, recordingFs } from "./helpers/run-script.mjs";
import { cleanEnv } from "./helpers/stub-server.mjs";

let root;
let counter = 0;

before(() => {
  root = tempDir("sdlc-s2-scan-deps-");
});
after(() => forceRemove(root));

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const readJson = (...parts) => JSON.parse(read(...parts));
const next = (name) => path.join(root, `${name}-${(counter += 1)}`);

/** A workspace with the given checkouts: { "<checkout>/<path>": text | object }. */
function workspaceWith(files) {
  const workspace = next("workspace");
  fs.mkdirSync(workspace, { recursive: true });
  writeTree(workspace, Object.fromEntries(Object.entries(files).map(([file, value]) => [file, typeof value === "string" ? value : json(value)])));
  return workspace;
}

/** Runs the scanner in a workspace: { code, stdout, stderr, out }. */
async function scan(workspace, args, { out = next("out"), io = {} } = {}) {
  const result = await invoke(run, ["--out", out, ...args], { env: cleanEnv({ GITHUB_WORKSPACE: workspace }), cwd: workspace, ...io });
  return { ...result, out };
}

/** The `## ` sections of a changes.md that a scanner wrote, before the watched-source block: { heading: body }. */
function sectionsOf(text) {
  const head = text.split(WATCHED_BEGIN)[0];
  const sections = {};
  let current = null;
  for (const line of head.split("\n")) {
    if (line.startsWith("## ")) {
      current = line.slice(3);
      sections[current] = [];
    } else if (current !== null) sections[current].push(line);
  }
  return Object.fromEntries(Object.entries(sections).map(([heading, lines]) => [heading, lines.join("\n")]));
}
const changesOf = (out) => read(out, "sources", "changes.md");

const V1 = {
  "v1/package.json": {
    name: "app",
    engines: { node: ">=18" },
    dependencies: { react: "^17.0.2", "left-pad": "1.3.0", "removed-pkg": "^2.0.0", "down-pkg": "^3.1.0" },
    devDependencies: { vitest: "^0.34.0" },
  },
  "v1/requirements.txt": "requests==2.28.0\nflask>=2.0\n",
  "v1/pyproject.toml": '[project]\nname = "x"\nrequires-python = ">=3.9"\ndependencies = ["pydantic>=1.10,<2"]\n',
};
const V2 = {
  "v2/package.json": {
    name: "app",
    engines: { node: ">=20" },
    dependencies: { react: "^18.2.0", "left-pad": "1.3.0", "added-pkg": "^1.0.0", "down-pkg": "^2.9.0" },
    devDependencies: { vitest: "^1.0.0" },
  },
  "v2/requirements.txt": "requests==2.31.0\nflask>=2.0\nnumpy\n",
  "v2/pyproject.toml": '[project]\nname = "x"\nrequires-python = ">=3.11"\ndependencies = ["pydantic>=2.0,<3"]\n',
};

test("AC14: a two-run cycle: run 1 records the dependency baseline in the watch index, run 2 lists what was added, upgraded, downgraded and removed, and the engine changes", async () => {
  const workspace = workspaceWith({ ...V1, ...V2 });
  const before = hashTree(workspace);

  const first = await scan(workspace, ["--checkout", "v1"]);
  assert.equal(first.code, 0, first.stderr);
  const index1 = readJson(first.out, "sources", "watch-index.json");
  assert.deepEqual(index1, {
    version: 1,
    sources: [],
    citedPages: [],
    manifestDependencies: {
      "package.json": {
        dependencies: { "down-pkg": "^3.1.0", "left-pad": "1.3.0", react: "^17.0.2", "removed-pkg": "^2.0.0" },
        devDependencies: { vitest: "^0.34.0" },
        peerDependencies: {},
        optionalDependencies: {},
        engines: { node: ">=18" },
      },
      "pyproject.toml": { dependencies: { pydantic: ">=1.10,<2" }, devDependencies: {}, peerDependencies: {}, optionalDependencies: {}, engines: { python: ">=3.9" } },
      "requirements.txt": { dependencies: { flask: ">=2.0", requests: "==2.28.0" }, devDependencies: {}, peerDependencies: {}, optionalDependencies: {}, engines: {} },
    },
  });
  const firstText = changesOf(first.out);
  assert.ok(firstText.startsWith("# Dependency and pattern modernization work list\n"));
  assert.deepEqual(Object.keys(sectionsOf(firstText)), ["Manifest diff", "Outdated & pattern modernization candidates", "Lockfile advisory & hygiene signals"]);
  assert.ok(sectionsOf(firstText)["Manifest diff"].includes(NO_BASELINE), "without a baseline the diff says so");

  // what the workflow does between the two runs: the uploaded watch index becomes the `previous` directory of the next run
  const previous = next("previous");
  fs.mkdirSync(previous, { recursive: true });
  fs.copyFileSync(path.join(first.out, "sources", "watch-index.json"), path.join(previous, "watch-index.json"));
  fs.writeFileSync(path.join(previous, "baseline.json"), json({ found: true, runId: 4242, runUrl: "https://github.com/example-org/example/actions/runs/4242", createdAt: "2026-05-01T00:00:00Z" }));

  const second = await scan(workspace, ["--checkout", "v2", "--previous", previous]);
  assert.equal(second.code, 0, second.stderr);
  const text = changesOf(second.out);
  const sections = sectionsOf(text);
  assert.deepEqual(Object.keys(sections), ["Manifest diff", "Outdated & pattern modernization candidates", "Lockfile advisory & hygiene signals"]);
  const diff = sections["Manifest diff"];
  assert.ok(diff.includes("run 4242"), "the baseline that the previous run left is named");
  assert.equal(diff.includes(NO_BASELINE), false);
  const lines = diff.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(lines, [
    "- `package.json` (dependencies) `added-pkg` `^1.0.0`",
    "- `requirements.txt` (dependencies) `numpy` `(no version)`",
    "- `package.json` (dependencies) `react` `^17.0.2` → `^18.2.0` (major version change)",
    "- `package.json` (devDependencies) `vitest` `^0.34.0` → `^1.0.0` (major version change)",
    "- `pyproject.toml` (dependencies) `pydantic` `>=1.10,<2` → `>=2.0,<3` (major version change)",
    "- `requirements.txt` (dependencies) `requests` `==2.28.0` → `==2.31.0`",
    "- `package.json` (dependencies) `down-pkg` `^3.1.0` → `^2.9.0` (major version change)",
    "- `package.json` (dependencies) `removed-pkg` (was `^2.0.0`)",
    "- `package.json` engines: `node` `>=18` → `>=20`",
    "- `pyproject.toml` engines: `python` `>=3.9` → `>=3.11`",
  ]);
  for (const heading of ["### Added (2)", "### Upgraded (4)", "### Downgraded (1)", "### Removed (1)", "### Engine constraints (2)"]) assert.ok(diff.includes(heading), heading);

  const report = readJson(second.out, "sources", "dependency-scan.json");
  assert.deepEqual(report.diff.totals, { added: 2, upgraded: 4, downgraded: 1, removed: 1, changed: 0, engines: 2 });
  assert.deepEqual(report.diff.added.map((item) => `${item.manifest}:${item.name}`), ["package.json:added-pkg", "requirements.txt:numpy"]);
  assert.deepEqual(report.diff.engines, [
    { manifest: "package.json", engine: "node", from: ">=18", to: ">=20" },
    { manifest: "pyproject.toml", engine: "python", from: ">=3.9", to: ">=3.11" },
  ]);
  assert.deepEqual(report.baseline, { found: true, runId: "4242", runUrl: "https://github.com/example-org/example/actions/runs/4242", createdAt: "2026-05-01T00:00:00Z" });
  assert.deepEqual(Object.keys(readJson(second.out, "sources", "watch-index.json").manifestDependencies), ["package.json", "pyproject.toml", "requirements.txt"], "the baseline for the run after this one");
  assert.ok(sections["Outdated & pattern modernization candidates"].includes("**major-upgrade** `react`"), "a major upgrade since the baseline is a pattern-migration candidate");

  assert.equal(hashTree(workspace), before, "the checkouts are not changed: no file is written, changed or removed below the workspace");
  assert.deepEqual(listTree(previous), ["baseline.json", "watch-index.json"], "and neither is the previous-run directory");
});

test("AC14: the scan makes no network request and runs no program: none of its modules can reach a socket or start a process", async () => {
  const workspace = workspaceWith(V2);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls.push(args);
    throw new Error("a request was made");
  };
  try {
    const result = await scan(workspace, ["--checkout", "v2"], { io: { fetch: async (...args) => calls.push(args) } });
    assert.equal(result.code, 0, result.stderr);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(calls, []);
  const modules = ["src/drift/scan-dependencies.mjs", "src/drift/lib/manifest-scan.mjs", "src/drift/lib/checkout-walk.mjs", "src/drift/lib/toml-subset.mjs", "src/drift/lib/version-spec.mjs", "src/drift/lib/work-list.mjs"];
  for (const file of modules) {
    const text = fs.readFileSync(path.join(import.meta.dirname, "..", "..", ...file.split("/")), "utf8");
    assert.doesNotMatch(
      text,
      /(?<![.\w$])fetch\s*\(|node:(?:https?|http2|net|tls|dns|dgram|child_process|worker_threads|vm|cluster)\b|(?<![.\w$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|(?<![.\w$])eval\s*\(|\bnew\s+Function\s*\(/,
      `${file} reaches no network and starts no process`,
    );
  }
});

test("AC14: the output is deterministic: the same checkout and baseline give the same three files, byte for byte, and a second run on the same --out writes nothing", async () => {
  const workspace = workspaceWith({ ...V1, ...V2 });
  const previous = next("previous");
  const seed = await scan(workspace, ["--checkout", "v1"]);
  fs.mkdirSync(previous, { recursive: true });
  fs.copyFileSync(path.join(seed.out, "sources", "watch-index.json"), path.join(previous, "watch-index.json"));
  const a = await scan(workspace, ["--checkout", "v2", "--previous", previous]);
  const b = await scan(workspace, ["--checkout", "v2", "--previous", previous]);
  assert.equal(hashTree(path.join(a.out, "sources")), hashTree(path.join(b.out, "sources")));
  assert.deepEqual(listTree(a.out), ["sources/changes.md", "sources/dependency-scan.json", "sources/watch-index.json"], "the three files that the work list is made of, and nothing else");

  const recording = recordingFs();
  const again = await scan(workspace, ["--checkout", "v2", "--previous", previous], { out: a.out, io: { fs: recording.fs } });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(recording.renames, [], "identical content is not rewritten");
});

test("AC14: --previous defaults to <out>/previous, where the step before the snapshot leaves the index of the last successful run", async () => {
  const workspace = workspaceWith({ ...V1, ...V2 });
  const seed = await scan(workspace, ["--checkout", "v1"]);
  const out = next("out");
  writeTree(out, { "previous/watch-index.json": read(seed.out, "sources", "watch-index.json") });
  const result = await scan(workspace, ["--checkout", "v2"], { out });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out, "sources", "dependency-scan.json");
  assert.deepEqual(report.diff.totals, { added: 2, upgraded: 4, downgraded: 1, removed: 1, changed: 0, engines: 2 });
  assert.equal(sectionsOf(changesOf(out))["Manifest diff"].includes(NO_BASELINE), false);
  const explicit = await scan(workspace, ["--checkout", "v2", "--previous", path.join(out, "previous")]);
  assert.equal(read(explicit.out, "sources", "changes.md"), changesOf(out), "the flag and the default read the same directory");
});

test("AC14: the work list is added to what the snapshot step wrote: the watch index keeps its keys, and the watched-URL changes stay in changes.md between two markers, however often the scan runs", async () => {
  const workspace = workspaceWith(V2);
  const out = next("out");
  const snapshotIndex = { version: 1, project: "p", sources: [{ url: "https://example.com/changelog", kind: "changelog", state: "ok", textSha256: "a".repeat(64), entries: ["https://example.com/changelog/1"] }], citedPages: [] };
  const snapshotChanges = "# Watched-source changes: p\n\nBaseline: none (no previous watch index was given (--previous)).\n\n## New entries (1)\n\n1. [Entry](https://example.com/changelog/1) — example.com\n";
  writeTree(out, { "sources/watch-index.json": json(snapshotIndex), "sources/changes.md": snapshotChanges });

  const first = await scan(workspace, ["--checkout", "v2"], { out });
  assert.equal(first.code, 0, first.stderr);
  const index = readJson(out, "sources", "watch-index.json");
  assert.deepEqual(Object.keys(index), ["version", "project", "sources", "citedPages", "manifestDependencies"]);
  assert.deepEqual({ ...index, manifestDependencies: undefined }, { ...snapshotIndex, manifestDependencies: undefined }, "every key of the snapshot's index is kept as it was");
  const text = changesOf(out);
  assert.ok(text.startsWith("# Dependency and pattern modernization work list\n"));
  const watched = text.slice(text.indexOf(WATCHED_BEGIN) + WATCHED_BEGIN.length, text.lastIndexOf(WATCHED_END)).trim();
  assert.equal(watched, snapshotChanges.trim(), "what the snapshot step wrote is kept verbatim");
  assert.ok(text.indexOf("## Manifest diff") < text.indexOf(WATCHED_BEGIN), "the work list comes first");

  const second = await scan(workspace, ["--checkout", "v2"], { out });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(changesOf(out), text, "a second scan of the same directory is the same file: the markers are how it finds the watched section again");
  assert.equal(text.split(WATCHED_BEGIN).length, 2, "and the markers are not stacked");
});

test("AC14: a hostile package cannot forge the markers: a name or a spec that holds them is printed with its comment opener broken, and watched text that holds them is kept whole", async () => {
  const hostile = `${WATCHED_END} ${WATCHED_BEGIN}`;
  const workspace = workspaceWith({ "t/package.json": { name: "t", dependencies: { [hostile]: "*", "ok-pkg": hostile } }, "t/package-lock.json": { lockfileVersion: 3, packages: { "": { dependencies: {} }, "node_modules/old": { version: "1.0.0", deprecated: hostile } } } });
  const out = next("out");
  const watchedText = `# Watched-source changes: p\n\n- an entry whose title is ${WATCHED_END} and then ${WATCHED_BEGIN} again\n`;
  writeTree(out, { "sources/changes.md": watchedText });
  const first = await scan(workspace, ["--checkout", "t"], { out });
  assert.equal(first.code, 0, first.stderr);
  const text = changesOf(out);
  const head = text.slice(0, text.indexOf(WATCHED_BEGIN));
  assert.equal(head.includes(WATCHED_END), false, "nothing of the target reaches the sections above the markers as a marker");
  assert.equal(text.split(WATCHED_BEGIN).length - 1, 2, "the real begin marker, and the one that the watched text holds");
  const second = await scan(workspace, ["--checkout", "t"], { out });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(changesOf(out), text, "the watched text, markers and all, survives a second scan whole");
});

test("AC14: no previous baseline means the first-run line: no --previous, no watch-index.json there, an index that records no manifestDependencies, and an index that cannot be read", async () => {
  const workspace = workspaceWith(V2);
  const cases = {
    "no --previous": null,
    "an empty previous directory": {},
    "an index without manifestDependencies": { "watch-index.json": json({ version: 1, sources: [], citedPages: [] }) },
    "an index that is not JSON": { "watch-index.json": "{ not json" },
    "an index that is not an object": { "watch-index.json": "[1, 2]" },
    "manifestDependencies that is not an object": { "watch-index.json": json({ version: 1, sources: [], manifestDependencies: "x" }) },
  };
  for (const [name, files] of Object.entries(cases)) {
    const args = ["--checkout", "v2"];
    if (files !== null) {
      const previous = next("previous");
      fs.mkdirSync(previous, { recursive: true });
      writeTree(previous, files);
      args.push("--previous", previous);
    }
    const result = await scan(workspace, args);
    assert.equal(result.code, 0, `${name}: ${result.stderr}`);
    assert.ok(sectionsOf(changesOf(result.out))["Manifest diff"].includes(NO_BASELINE), name);
    assert.equal(readJson(result.out, "sources", "dependency-scan.json").baseline.found, false, name);
    assert.equal(readJson(result.out, "sources", "dependency-scan.json").diff, null, name);
  }
});

test("AC14: a previous baseline that is empty compares with nothing: everything that the checkout declares is new", async () => {
  const workspace = workspaceWith(V2);
  const previous = next("previous");
  fs.mkdirSync(previous, { recursive: true });
  writeTree(previous, { "watch-index.json": json({ version: 1, sources: [], manifestDependencies: {} }) });
  const result = await scan(workspace, ["--checkout", "v2", "--previous", previous]);
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(result.out, "sources", "dependency-scan.json");
  assert.equal(report.diff.totals.added, 9);
  assert.equal(report.diff.totals.removed, 0);
});

const LOCK_FIXTURE = {
  "t/package.json": {
    name: "t",
    dependencies: { react: "^17.0.2", "floaty": "*", "tagged": "latest", "pre-one": "^0.4.1", "git-branch": "github:user/repo#main", "git-pinned": `github:user/repo#${"a".repeat(40)}`, "tarball": "https://example.com/pkg.tgz", openended: ">=2.0.0", "locked-ok": "^1.0.0", "newly-added": "^3.0.0" },
    devDependencies: { vitest: "^1.0.0" },
    peerDependencies: { "peer-star": "*" },
  },
  "t/services/api/package.json": { name: "api", dependencies: { react: "^18.2.0" } },
  "t/package-lock.json": {
    name: "t",
    lockfileVersion: 3,
    packages: {
      "": { name: "t", dependencies: { react: "^17.0.2", floaty: "*", tagged: "latest", "pre-one": "^0.4.1", "git-branch": "github:user/repo#main", "git-pinned": `github:user/repo#${"a".repeat(40)}`, tarball: "https://example.com/pkg.tgz", openended: ">=2.0.0", "locked-ok": "^1.0.0", "gone-from-manifest": "^1.0.0" }, devDependencies: { vitest: "^0.34.0" } },
      "node_modules/react": { version: "17.0.2", resolved: "https://registry.npmjs.org/react/-/react-17.0.2.tgz" },
      "node_modules/old-thing": { version: "1.0.0", resolved: "http://registry.example.com/old-thing-1.0.0.tgz", deprecated: "old-thing is no longer maintained; use new-thing" },
      "node_modules/semver": { version: "7.5.4" },
      "node_modules/legacy/node_modules/semver": { version: "5.7.2" },
      "node_modules/git-branch": { version: "1.0.0", resolved: "git+ssh://git@github.com/user/repo.git#main" },
      "node_modules/linked": { link: true, resolved: "packages/linked" },
    },
  },
};

test("AC14: the candidates and the lockfile signals: floating and open-ended ranges, versions below 1.0, a package at two majors, a lockfile that disagrees with its manifest, deprecated packages, git and URL dependencies that are not pinned, duplicate majors", async () => {
  const workspace = workspaceWith(LOCK_FIXTURE);
  const result = await scan(workspace, ["--checkout", "t"]);
  assert.equal(result.code, 0, result.stderr);
  const sections = sectionsOf(changesOf(result.out));
  const candidates = sections["Outdated & pattern modernization candidates"];
  const find = (kind, name) => candidates.split("\n").find((line) => line.startsWith(`- **${kind}** \`${name}\``));
  assert.ok(find("floating", "floaty"), "a wildcard");
  assert.ok(find("floating", "tagged"), "a dist-tag");
  assert.equal(find("floating", "peer-star"), undefined, "a peer range is left alone: a library declares a wide one on purpose");
  assert.ok(find("open-ended", "openended"), "a lower bound and no upper one");
  assert.ok(find("pre-1.0", "pre-one"), "below 1.0");
  assert.ok(find("split-major", "react")?.includes("major 17") && find("split-major", "react")?.includes("major 18"), "one package at two majors in two manifests");
  assert.ok(find("lockfile-mismatch", "vitest")?.includes("`^1.0.0` in `package.json`") && find("lockfile-mismatch", "vitest")?.includes("`^0.34.0`"), "the spec of package.json is not the one of the lockfile root");
  assert.ok(find("lockfile-mismatch", "newly-added")?.includes("not in the root entry"), "declared and not locked");
  assert.ok(find("lockfile-mismatch", "gone-from-manifest")?.includes("no longer declares"), "locked and no longer declared");
  assert.equal(find("lockfile-mismatch", "react"), undefined, "a lockfile that agrees is no finding");
  assert.equal(find("lockfile-mismatch", "locked-ok"), undefined);
  assert.equal(find("floating", "locked-ok"), undefined);

  const signals = sections["Lockfile advisory & hygiene signals"];
  assert.match(signals, /### Deprecated packages \(1\)\n\n- `old-thing@1\.0\.0` \(transitive, in `package-lock\.json`\): old-thing is no longer maintained; use new-thing/);
  assert.match(signals, /### Git and URL dependencies that are not pinned \(\d+\)/);
  assert.ok(signals.includes("`git-branch` `github:user/repo#main` in `package.json (dependencies)`: a git dependency that is not pinned to a commit"), "a branch can move");
  assert.ok(signals.includes("`tarball` `https://example.com/pkg.tgz` in `package.json (dependencies)`: a URL dependency with no hash"), "and so can a tarball");
  assert.ok(signals.includes("`old-thing` `http://registry.example.com/old-thing-1.0.0.tgz` in `package-lock.json`: fetched over plain http"));
  assert.ok(signals.includes("`git-branch` `git+ssh://***@github.com/user/repo.git#main` in `package-lock.json`: a git dependency that is not pinned to a commit"), "a resolution without a commit; the user-info of a URL is never printed");
  assert.equal(signals.includes("git-pinned"), false, "a dependency pinned to a commit is fine");
  assert.match(signals, /### Duplicate major versions \(1\)\n\n- `semver` \(transitive, in `package-lock\.json`\): major 5 \(1 copy\), major 7 \(1 copy\)/);

  const report = readJson(result.out, "sources", "dependency-scan.json");
  assert.equal(report.lockfileSignals.totals.deprecated, 1);
  assert.deepEqual(report.lockfileSignals.deprecated.map((item) => [item.name, item.version, item.direct]), [["old-thing", "1.0.0", false]]);
  assert.deepEqual(report.lockfileSignals.duplicateMajors, [{ lockfile: "package-lock.json", name: "semver", direct: false, majors: [{ major: 5, copies: 1 }, { major: 7, copies: 1 }] }]);
  assert.deepEqual(report.manifests, ["package.json", "services/api/package.json"]);
  assert.deepEqual(report.lockfiles, ["package-lock.json"]);
});

test("AC14: python manifests: requirements*.txt and pyproject.toml (PEP 621, dependency groups and Poetry) are read into the same map, and a requirement is named as PEP 503 names it", async () => {
  const workspace = workspaceWith({
    "t/requirements.txt": "# a comment\nFlask_Cors==4.0.0  # trailing\nrequests[security]>=2.0, <3 ; python_version >= '3.8'\n-r other.txt\n--index-url https://pypi.example.com/simple\nlib @ git+https://github.com/org/lib.git@v1.2.3\n-e git+https://github.com/org/editable.git#egg=editable\nplain\n",
    "t/requirements-dev.txt": "pytest>=7\n",
    "t/pyproject.toml": [
      "[project]",
      'name = "t"',
      'requires-python = ">=3.10"',
      "dependencies = [",
      '  "pydantic>=2,<3", # inline comment',
      '  "httpx ~= 0.27",',
      "]",
      "[project.optional-dependencies]",
      'cli = ["click>=8"]',
      "[dependency-groups]",
      'test = ["pytest-cov>=4", { include-group = "lint" }]',
      "[tool.poetry.dependencies]",
      'python = "^3.10"',
      'rich = { version = "^13.0", extras = ["jupyter"] }',
      'fastapi = "^0.110"',
      "[tool.poetry.group.dev.dependencies]",
      'black = "*"',
      "",
    ].join("\n"),
  });
  const result = await scan(workspace, ["--checkout", "t"]);
  assert.equal(result.code, 0, result.stderr);
  const map = readJson(result.out, "sources", "watch-index.json").manifestDependencies;
  assert.deepEqual(map["requirements.txt"].dependencies, {
    "flask-cors": "==4.0.0",
    requests: ">=2.0,<3",
    lib: "@ git+https://github.com/org/lib.git@v1.2.3",
    editable: "@ git+https://github.com/org/editable.git#egg=editable",
    plain: "",
  });
  assert.deepEqual(map["requirements-dev.txt"].dependencies, { pytest: ">=7" });
  assert.deepEqual(map["pyproject.toml"], {
    dependencies: { pydantic: ">=2,<3", httpx: "~=0.27", rich: "^13.0", fastapi: "^0.110" },
    devDependencies: { "pytest-cov": ">=4", black: "*" },
    peerDependencies: {},
    optionalDependencies: { click: ">=8" },
    engines: { python: "^3.10" },
  });
});

test("AC14: a spec that carries credentials is never written anywhere: the user-info of a URL is replaced in the watch index, the work list and the scan record", async () => {
  const workspace = workspaceWith({
    "t/package.json": { name: "t", dependencies: { priv: "git+https://user:s3cr3t-token@github.com/org/priv.git#main", tgz: "https://deploy-token@example.com/x.tgz" } },
    "t/requirements.txt": "lib @ git+https://bot:hunter2@github.com/org/lib.git@main\n",
  });
  const result = await scan(workspace, ["--checkout", "t"]);
  assert.equal(result.code, 0, result.stderr);
  for (const file of listTree(result.out)) {
    const text = read(result.out, file);
    for (const secret of ["s3cr3t-token", "deploy-token", "hunter2", "user:", "bot:"]) assert.equal(text.includes(secret), false, `${file} holds ${secret}`);
  }
  assert.ok(readJson(result.out, "sources", "watch-index.json").manifestDependencies["package.json"].dependencies.priv.startsWith("git+https://***@github.com/org/priv.git"));
});

test("AC14: what the scan cannot read is a limitation that the work list names, not a failure; links, node_modules, .git and build output are not entered", async () => {
  const workspace = workspaceWith({
    "t/package.json": "{ not json",
    "t/ok/package.json": { name: "ok", dependencies: { a: "^1.0.0" } },
    "t/py/pyproject.toml": "[project\nname = 1",
    "t/lock/package-lock.json": "[1]",
    "t/node_modules/dep/package.json": { name: "dep", dependencies: { hidden: "^9.0.0" } },
    "t/dist/package.json": { name: "dist", dependencies: { hidden: "^9.0.0" } },
    "t/build/requirements.txt": "hidden==9\n",
    "t/.git/package.json": { name: "git", dependencies: { hidden: "^9.0.0" } },
  });
  const result = await scan(workspace, ["--checkout", "t"]);
  assert.equal(result.code, 0, result.stderr);
  const text = changesOf(result.out);
  const limitations = sectionsOf(text)["Scan limitations"];
  assert.ok(limitations.includes("`package.json`") === false && limitations.includes("package.json was not read: could not parse package.json"), limitations);
  assert.ok(limitations.includes("py/pyproject.toml was not read:"), limitations);
  assert.ok(limitations.includes("lock/package-lock.json was not read: it is not a JSON object"), limitations);
  assert.deepEqual(readJson(result.out, "sources", "dependency-scan.json").manifests, ["ok/package.json"]);
  assert.equal(text.includes("hidden"), false, "a manifest below a skipped directory is not read");
});

test("AC14: a list that is longer than the work list shows is cut and says how many are left, and dependency-scan.json holds them", async () => {
  const dependencies = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`wild-${String(index).padStart(2, "0")}`, "*"]));
  const workspace = workspaceWith({ "t/package.json": { name: "t", dependencies } });
  const result = await scan(workspace, ["--checkout", "t"]);
  assert.equal(result.code, 0, result.stderr);
  const candidates = sectionsOf(changesOf(result.out))["Outdated & pattern modernization candidates"];
  assert.equal(candidates.split("\n").filter((line) => line.startsWith("- **floating**")).length, 40);
  assert.ok(candidates.includes("(+30 more in dependency-scan.json)"));
  assert.equal(readJson(result.out, "sources", "dependency-scan.json").candidates.items.length, 70);
});

test("AC14: a manifest with the names of Object.prototype in it changes no prototype, and the names are kept like any other", async () => {
  const workspace = workspaceWith({ "t/package.json": '{"name":"t","dependencies":{"__proto__":"^1.0.0","constructor":"^2.0.0","toString":"*"}}\n' });
  const first = await scan(workspace, ["--checkout", "t"]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.keys({}).length, 0);
  const map = readJson(first.out, "sources", "watch-index.json").manifestDependencies["package.json"].dependencies;
  assert.deepEqual(Object.keys(map).sort(), ["__proto__", "constructor", "toString"]);
  const previous = next("previous");
  fs.mkdirSync(previous, { recursive: true });
  fs.copyFileSync(path.join(first.out, "sources", "watch-index.json"), path.join(previous, "watch-index.json"));
  const second = await scan(workspace, ["--checkout", "t", "--previous", previous]);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(readJson(second.out, "sources", "dependency-scan.json").diff.totals, { added: 0, upgraded: 0, downgraded: 0, removed: 0, changed: 0, engines: 0 });
});

test("AC14: the usage and the failures: a missing --checkout or an unknown option exits 2, a checkout that does not exist or an index that is not JSON exits 1 and writes nothing", async () => {
  const workspace = workspaceWith(V2);
  for (const args of [[], ["--checkout", ""], ["--checkout", "v2", "--bogus", "1"], ["--checkout"], ["v2"]]) {
    const result = await scan(workspace, args);
    assert.equal(result.code, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.match(result.stderr, /^scan-dependencies: /);
    assert.equal(fs.existsSync(result.out), false);
  }
  const missing = await scan(workspace, ["--checkout", "nope"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /the target checkout 'nope' does not exist/);
  assert.equal(fs.existsSync(missing.out), false);

  const out = next("out");
  writeTree(out, { "sources/watch-index.json": "{ not json" });
  const broken = await scan(workspace, ["--checkout", "v2"], { out });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /sources\/watch-index\.json under --out is not a JSON object/);
  assert.equal(read(out, "sources", "watch-index.json"), "{ not json", "and the file is left as it was");
  assert.deepEqual(listTree(out), ["sources/watch-index.json"]);
});

test("AC14: the checkout is the directory below GITHUB_WORKSPACE that --checkout names, and a relative --out is resolved from the current directory", async () => {
  const workspace = workspaceWith({ "target/package.json": { name: "t", dependencies: { a: "^1.0.0" } } });
  const result = await invoke(run, ["--out", "relative-out", "--checkout", "target"], { env: cleanEnv({ GITHUB_WORKSPACE: workspace }), cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(root, "relative-out", "sources", "changes.md")));
  assert.match(result.stdout, /^scan-dependencies: 1 manifest, 0 lockfiles, 1 declared dependency; no baseline to compare with;/);
  fs.rmSync(path.join(root, "relative-out"), { recursive: true, force: true });
});
