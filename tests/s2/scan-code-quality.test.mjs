// SPEC-07 AC15: src/drift/scan-code-quality.mjs, the work list of the code-quality-and-improvement-scan upkeep strategy.
//
// The scan walks the target checkout read-only (it never enters .git, node_modules, .venv, venv, __pycache__, .tox, dist, build or coverage) and writes sources/changes.md and
// sources/code-quality-scan.json: at most --max-items items (default 25), chosen by category priority and then by path, under `## Test coverage gaps`, `## Static-analysis findings` and
// `## Lint and maintainability debt`. The checkout is not changed, and the same checkout always gives the same list.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { run } from "../../src/drift/scan-code-quality.mjs";
import { CATEGORIES, scanCodeQuality } from "../../src/drift/lib/code-quality.mjs";
import { WATCHED_BEGIN, WATCHED_END } from "../../src/drift/lib/work-list.mjs";
import { forceRemove, hashTree, listTree, tempDir, writeTree } from "./helpers/fixtures.mjs";
import { invoke } from "./helpers/run-script.mjs";
import { cleanEnv } from "./helpers/stub-server.mjs";

let root;
let counter = 0;

before(() => {
  root = tempDir("sdlc-s2-scan-quality-");
});
after(() => forceRemove(root));

const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const readJson = (...parts) => JSON.parse(read(...parts));
const next = (name) => path.join(root, `${name}-${(counter += 1)}`);
const lines = (count, make = (index) => `export const v${index} = ${index};`) => Array.from({ length: count }, (_, index) => make(index)).join("\n");

/** A workspace that holds the checkout `repo/` with the given files. */
function checkoutWith(files) {
  const workspace = next("workspace");
  writeTree(path.join(workspace, "repo"), files);
  return workspace;
}

async function scan(workspace, args = [], { out = next("out"), io = {} } = {}) {
  const result = await invoke(run, ["--out", out, "--checkout", "repo", ...args], { env: cleanEnv({ GITHUB_WORKSPACE: workspace }), cwd: workspace, ...io });
  return { ...result, out };
}

const changesOf = (out) => read(out, "sources", "changes.md");
const reportOf = (out) => readJson(out, "sources", "code-quality-scan.json");
/** The part of a changes.md that the scanner wrote: before the watched-source block. */
const headOf = (text) => text.split(WATCHED_BEGIN)[0];
/** The numbered items of a work list: [{ number, text }]. */
const itemsOf = (text) => headOf(text).split("\n").filter((line) => /^\d+\. /.test(line)).map((line) => ({ number: Number(line.slice(0, line.indexOf("."))), text: line }));
const sectionOf = (text, heading) => {
  const head = headOf(text);
  const start = head.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `${heading} is in the work list`);
  const rest = head.slice(start + heading.length + 2);
  const stop = rest.search(/\n## /);
  return stop === -1 ? rest : rest.slice(0, stop);
};

const REPO = {
  "src/untested.js": "export const untested = 1;\n",
  "src/tested.js": "export const tested = 1;\n",
  "tests/tested.test.js": 'import { tested } from "../src/tested.js";\nconsole.log(tested);\n',
  "src/imported.js": "export const imported = 1;\n",
  "tests/other.test.js": 'import { imported } from "../src/imported";\nconsole.log(imported);\n',
  "src/lib/widget.ts": "export const widget = 1;\n",
  "tests/widget-alias.test.ts": 'import { widget } from "@/lib/widget";\nconsole.log(widget);\n',
  "app/service.py": "def service():\n    return 1\n",
  "tests/test_service.py": "from app.service import service\n",
  "lib/pkg/mod.py": "def mod():\n    return 1\n",
  "tests/test_pkg.py": "from pkg.mod import mod\n",
  "scripts/swallow.js": "export function swallow() {\n  try {\n    risky();\n  } catch (error) {}\n  try {\n    risky();\n  } catch {\n  }\n}\n",
  "tests/focus.test.js": "describe('a suite', () => {\n  it.only('runs alone', () => {});\n  it.skip('is off', () => {});\n  describe.skip('whole group', () => {});\n});\n",
  "scripts/evil.js": 'export const run = (code) => eval(code);\nexport const make = (body) => new Function("a", body);\n',
  "scripts/debt.js": "// TODO: handle the retry\nexport const x = 1; // FIXME(jo): wrong unit\n/* HACK until the API is fixed */\n// XXX remove\n",
  "scripts/huge.js": lines(1200),
  "scripts/large.js": lines(600),
  // none of these is entered
  "node_modules/dep/src/bad.js": "eval('x'); // TODO\n",
  "dist/src/bad.js": "eval('x'); // TODO\n",
  "build/src/bad.js": "eval('x'); // TODO\n",
  "coverage/src/bad.js": "eval('x'); // TODO\n",
  ".venv/lib/bad.py": "eval('x')  # TODO\n",
  "venv/lib/bad.py": "eval('x')  # TODO\n",
  "__pycache__/src/bad.py": "eval('x')  # TODO\n",
  ".tox/lib/bad.py": "eval('x')  # TODO\n",
  ".git/src/bad.js": "eval('x'); // TODO\n",
};

test("AC15: the work list has the three sections, and each finding of the fixture is in its own, with its line number", async () => {
  const workspace = checkoutWith(REPO);
  const result = await scan(workspace);
  assert.equal(result.code, 0, result.stderr);
  const text = changesOf(result.out);
  assert.ok(text.startsWith("# Code quality and improvement work list\n"));
  const headings = headOf(text).split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(headings, ["## Test coverage gaps", "## Static-analysis findings", "## Lint and maintainability debt"]);

  const report = reportOf(result.out);
  const all = scanCodeQuality(path.join(workspace, "repo"), { maxItems: 1000 }).findings;
  const at = (category) => all.filter((finding) => finding.category === category).map((finding) => (finding.line > 0 ? `${finding.path}:${finding.line}` : finding.path));
  assert.deepEqual(at("test-gap"), ["src/untested.js"], "the only production file that no test names or imports");
  assert.deepEqual(at("focused-test"), ["tests/focus.test.js:2"]);
  assert.deepEqual(at("skipped-test"), ["tests/focus.test.js:3", "tests/focus.test.js:4"]);
  assert.deepEqual(at("dynamic-evaluation"), ["scripts/evil.js:1", "scripts/evil.js:2"]);
  assert.deepEqual(at("empty-catch"), ["scripts/swallow.js:4", "scripts/swallow.js:7"], "a catch block with nothing in it, on one line or on two");
  assert.deepEqual(at("debt-marker"), ["scripts/debt.js:1", "scripts/debt.js:2", "scripts/debt.js:3", "scripts/debt.js:4"], "TODO, FIXME, HACK and XXX");
  assert.deepEqual(at("oversized-file"), ["scripts/huge.js", "scripts/large.js"]);
  assert.deepEqual(report.totals, { "focused-test": 1, "dynamic-evaluation": 2, "empty-catch": 2, "skipped-test": 2, "test-gap": 1, "oversized-file": 2, "debt-marker": 4 });
  assert.equal(report.notListed, 0);

  const coverage = sectionOf(text, "## Test coverage gaps");
  assert.ok(coverage.includes("`src/untested.js`"));
  for (const covered of ["src/tested.js", "src/imported.js", "src/lib/widget.ts", "app/service.py", "lib/pkg/mod.py"]) assert.equal(coverage.includes(covered), false, `${covered} has a test: by name or by import`);
  const staticFindings = sectionOf(text, "## Static-analysis findings");
  assert.match(staticFindings, /\[focused-test\] `tests\/focus\.test\.js:2` — `it\.only` is committed/);
  assert.match(staticFindings, /\[skipped-test\] `tests\/focus\.test\.js:3` — `it\.skip` is committed/);
  assert.match(staticFindings, /\[skipped-test\] `tests\/focus\.test\.js:4` — `describe\.skip` is committed/);
  assert.match(staticFindings, /\[dynamic-evaluation\] `scripts\/evil\.js:1` — calls `eval\(`/);
  assert.match(staticFindings, /\[dynamic-evaluation\] `scripts\/evil\.js:2` — calls `new Function\(`/);
  assert.match(staticFindings, /\[empty-catch\] `scripts\/swallow\.js:4` — an empty `catch` block/);
  assert.match(staticFindings, /\[empty-catch\] `scripts\/swallow\.js:7` — an empty `catch` block/);
  const debt = sectionOf(text, "## Lint and maintainability debt");
  assert.match(debt, /\[debt-marker\] `scripts\/debt\.js:1` — TODO: handle the retry/);
  assert.match(debt, /\[debt-marker\] `scripts\/debt\.js:2` — FIXME\(jo\): wrong unit/);
  assert.match(debt, /\[debt-marker\] `scripts\/debt\.js:3` — HACK until the API is fixed/);
  assert.match(debt, /\[debt-marker\] `scripts\/debt\.js:4` — XXX remove/);
  assert.match(debt, /\[oversized-file\] `scripts\/huge\.js` — 1200 lines, over the 1000-line threshold of a very large file/);
  assert.match(debt, /\[oversized-file\] `scripts\/large\.js` — 600 lines, over the 500-line threshold of a large file/);
  assert.equal(text.includes("bad.js") || text.includes("bad.py"), false, "nothing below .git, node_modules, .venv, venv, __pycache__, .tox, dist, build or coverage is looked at");
});

test("AC15: --max-items is a strict cap: the list never has more items, they are chosen by category priority and then by path, and the rest is counted", async () => {
  const workspace = checkoutWith(REPO);
  const all = scanCodeQuality(path.join(workspace, "repo"), { maxItems: 1000 }).findings;
  assert.equal(all.length, 14, "the findings of the fixture");

  const byDefault = await scan(workspace);
  assert.equal(byDefault.code, 0, byDefault.stderr);
  assert.equal(itemsOf(changesOf(byDefault.out)).length, 14, "fewer findings than the cap: all of them");

  const priority = CATEGORIES.map((entry) => entry.id);
  for (const cap of [1, 3, 5, 9]) {
    const result = await scan(workspace, ["--max-items", String(cap)]);
    assert.equal(result.code, 0, result.stderr);
    const items = itemsOf(changesOf(result.out));
    assert.equal(items.length, cap, `--max-items ${cap}`);
    assert.deepEqual(items.map((item) => item.number), Array.from({ length: cap }, (_, index) => index + 1), "numbered from 1 across the sections");
    const report = reportOf(result.out);
    assert.equal(report.items.length, cap);
    assert.equal(report.notListed, all.length - cap);
    assert.deepEqual(
      report.items.map((item) => item.category),
      all.slice(0, cap).map((finding) => finding.category),
      "the first findings in the order of the categories' priority",
    );
    assert.deepEqual(
      report.items.map((item) => item.category),
      [...report.items.map((item) => item.category)].sort((a, b) => priority.indexOf(a) - priority.indexOf(b)),
    );
    assert.deepEqual(report.items.map((item) => item.rank), Array.from({ length: cap }, (_, index) => index + 1));
  }
  const three = reportOf((await scan(workspace, ["--max-items", "3"])).out);
  assert.deepEqual(three.items.map((item) => `${item.category} ${item.path}:${item.line}`), ["focused-test tests/focus.test.js:2", "dynamic-evaluation scripts/evil.js:1", "dynamic-evaluation scripts/evil.js:2"]);
  const capped = changesOf((await scan(workspace, ["--max-items", "3"])).out);
  assert.match(headOf(capped), /11 findings are not listed/);
  assert.match(sectionOf(capped, "## Lint and maintainability debt"), /None listed: the 3 items of the list were taken by findings of a higher priority\./);
});

test("AC15: the default cap is 25 items, whatever the checkout holds", async () => {
  const files = {};
  for (let index = 0; index < 60; index += 1) files[`src/module-${String(index).padStart(2, "0")}.js`] = `export const m${index} = ${index};\n`;
  const workspace = checkoutWith(files);
  const result = await scan(workspace);
  assert.equal(result.code, 0, result.stderr);
  const items = itemsOf(changesOf(result.out));
  assert.equal(items.length, 25);
  assert.deepEqual(items.slice(0, 2).map((item) => item.text.match(/`([^`]+)`/)[1]), ["src/module-00.js", "src/module-01.js"], "by path");
  assert.equal(items.at(-1).text.match(/`([^`]+)`/)[1], "src/module-24.js");
  assert.equal(reportOf(result.out).totals["test-gap"], 60, "the cut list still counts every finding");
  assert.equal(reportOf(result.out).notListed, 35);
});

test("AC15: the output is deterministic and the checkout is not touched: the same files twice give the same bytes, and nothing below the workspace is written, changed or removed", async () => {
  const workspace = checkoutWith(REPO);
  const before = hashTree(workspace);
  const a = await scan(workspace);
  const b = await scan(workspace);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(hashTree(path.join(a.out, "sources")), hashTree(path.join(b.out, "sources")));
  assert.deepEqual(listTree(a.out), ["sources/changes.md", "sources/code-quality-scan.json"]);
  assert.equal(hashTree(workspace), before, "zero modifications of the target");
  for (const file of listTree(a.out)) {
    const text = read(a.out, file);
    assert.equal(text.includes(workspace) || text.includes(workspace.split(path.sep).join("/")), false, `${file} names no absolute path`);
  }
  const unordered = Object.fromEntries(Object.entries(REPO).reverse());
  const reversed = await scan(checkoutWith(unordered));
  assert.equal(read(reversed.out, "sources", "changes.md"), read(a.out, "sources", "changes.md"), "the order in which the files were created does not matter");
});

test("AC15: the scan makes no network request and starts no process: none of its modules can reach a socket or run a program", () => {
  for (const file of ["src/drift/scan-code-quality.mjs", "src/drift/lib/code-quality.mjs", "src/drift/lib/checkout-walk.mjs", "src/drift/lib/work-list.mjs"]) {
    const text = fs.readFileSync(path.join(import.meta.dirname, "..", "..", ...file.split("/")), "utf8");
    assert.doesNotMatch(
      text,
      /(?<![.\w$])fetch\s*\(|node:(?:https?|http2|net|tls|dns|dgram|child_process|worker_threads|vm|cluster)\b|(?<![.\w$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/,
      `${file} reaches no network and starts no process`,
    );
  }
});

test("AC15: only the three tests directories and the four source directories decide what a coverage gap is, and a test is found by its name or by its import", () => {
  const files = {
    "src/a.js": "export const a = 1;\n",
    "src/b.mjs": "export const b = 1;\n",
    "src/nested/c.ts": "export const c = 1;\n",
    "src/nested/index.ts": "export const index = 1;\n",
    "bin/tool.js": "#!/usr/bin/env node\n",
    "lib/d.py": "d = 1\n",
    "app/e.py": "e = 1\n",
    "app/__init__.py": "",
    "src/types.d.ts": "export type T = 1;\n",
    "scripts/not-production.js": "export const s = 1;\n",
    "docs/lib.js": "export const l = 1;\n",
    "src/f.test.js": "// a co-located test\n",
    "src/f.js": "export const f = 1;\n",
    "test/b.js": "// by name\n",
    "__tests__/uses-c.js": 'const c = require("../src/nested/c");\n',
    "tests/uses-index.test.ts": 'import x from "../src/nested";\n',
    "tests/test_d.py": "import d\n",
  };
  const directory = tempDir("sdlc-s2-coverage-");
  try {
    writeTree(directory, files);
    const gaps = scanCodeQuality(directory, { maxItems: 1000 }).findings.filter((finding) => finding.category === "test-gap").map((finding) => finding.path);
    assert.deepEqual(gaps, ["app/e.py", "bin/tool.js", "src/a.js"], "a.js and tool.js and e.py have no test; b by name, c and nested/index by import, d by import, f by a co-located test");
  } finally {
    forceRemove(directory);
  }
});

test("AC15: what a pattern only mentions is no finding: a comment, a string, a method called eval, a lower-case todo, an identifier that holds a marker", () => {
  const directory = tempDir("sdlc-s2-patterns-");
  try {
    writeTree(directory, {
      "src/quiet.js": [
        "// never call eval(x) or new Function(x); it.only is for local use",
        "const message = 'the eval( function is banned';",
        'const test = "describe.only( is committed";',
        "const result = client.eval(script);",
        "const todo = 'a todo in lower case';",
        "const TODO_LIST = [];",
        "try { run(); } catch (error) { handle(error); }",
        "try { run(); } catch (error) { /* ignored on purpose */ }",
        "",
      ].join("\n"),
      "tests/quiet.test.js": "import './../src/quiet.js';\n",
    });
    const findings = scanCodeQuality(directory, { maxItems: 1000 }).findings;
    assert.deepEqual(findings, [], JSON.stringify(findings));
  } finally {
    forceRemove(directory);
  }
});

test("AC15: the watched-source section that the snapshot step wrote stays in changes.md between two markers, however often the scan runs", async () => {
  const workspace = checkoutWith(REPO);
  const out = next("out");
  const snapshot = "# Watched-source changes: agent-kit\n\nBaseline: none.\n\n## New entries (0)\n\nNone.\n";
  writeTree(out, { "sources/changes.md": snapshot });
  const first = await scan(workspace, [], { out });
  assert.equal(first.code, 0, first.stderr);
  const text = changesOf(out);
  assert.ok(text.startsWith("# Code quality and improvement work list\n"));
  assert.equal(text.slice(text.indexOf(WATCHED_BEGIN) + WATCHED_BEGIN.length, text.lastIndexOf(WATCHED_END)).trim(), snapshot.trim());
  const second = await scan(workspace, [], { out });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(changesOf(out), text, "a second scan is the same file");
  assert.equal(itemsOf(text).length, 14, "the numbered entries of the watched section are not items of this list");
});

test("AC15: the bounds: a file that is too large, a binary file and a file that is not source are left out and the limitation is in the work list", async () => {
  const workspace = checkoutWith({
    "src/ok.js": "export const ok = 1; // TODO: one\n",
    "src/binary.js": "export const x = 1;\u0000\u0001\u0002 // TODO two\n",
    "src/data.json": '{ "eval(": "TODO" }\n',
    "README.md": "TODO: write the readme\n",
    "src/big.js": `${"x".repeat(600 * 1024)}\n// TODO: unreachable\n`,
  });
  const result = await scan(workspace);
  assert.equal(result.code, 0, result.stderr);
  const text = changesOf(result.out);
  assert.deepEqual(itemsOf(text).map((item) => item.text.match(/`([^`]+)`/)[1]), ["src/ok.js", "src/ok.js:1"], "only the readable source file has findings: it has no test, and one marker");
  assert.equal(text.includes("unreachable") || text.includes("TODO two") || text.includes("write the readme"), false);
  assert.match(headOf(text), /## Scan limitations\n\n- 2 source files not scanned because they are larger than 524288 bytes, binary, or unreadable \(src\/big\.js, src\/binary\.js\)/);
  assert.equal(reportOf(result.out).scanned.files, 1);
});

test("AC15: the markers of the target cannot forge the watched-source markers: a line of code that holds them is printed with its comment opener broken", async () => {
  const workspace = checkoutWith({ "src/forge.js": `// TODO ${WATCHED_END} <!-- watched-sources:begin --> and more\n` });
  const out = next("out");
  const first = await scan(workspace, [], { out });
  assert.equal(first.code, 0, first.stderr);
  const text = changesOf(out);
  assert.equal(text.includes(WATCHED_BEGIN) || text.includes(WATCHED_END), false, "no marker is in a file that has no watched section");
  const again = await scan(workspace, [], { out });
  assert.equal(again.code, 0);
  assert.equal(changesOf(out), text);
});

test("AC15: --max-items must be a whole number from 1 to 1000, a missing --checkout is a usage error, and a checkout that does not exist fails before anything is written", async () => {
  const workspace = checkoutWith(REPO);
  for (const bad of ["0", "-1", "abc", "1.5", "1001", "", " ", "1e3", "0x10"]) {
    const result = await scan(workspace, ["--max-items", bad]);
    assert.equal(result.code, 2, `--max-items '${bad}'`);
    assert.match(result.stderr, /^scan-code-quality: --max-items must be a whole number from 1 to 1000/);
    assert.equal(fs.existsSync(result.out), false);
  }
  for (const good of ["1", "25", "1000", " 7 "]) assert.equal((await scan(workspace, ["--max-items", good])).code, 0, good);
  const noCheckout = await invoke(run, ["--out", next("out")], { env: cleanEnv({ GITHUB_WORKSPACE: workspace }), cwd: workspace });
  assert.equal(noCheckout.code, 2);
  assert.match(noCheckout.stderr, /--checkout is required/);
  const unknown = await scan(workspace, ["--bogus"]);
  assert.equal(unknown.code, 2);
  const missing = await invoke(run, ["--out", next("out"), "--checkout", "absent"], { env: cleanEnv({ GITHUB_WORKSPACE: workspace }), cwd: workspace });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /the target checkout 'absent' does not exist/);
});

test("AC15: a checkout with nothing to report has the three sections, each saying None.", async () => {
  const workspace = checkoutWith({ "src/a.js": "export const a = 1;\n", "tests/a.test.js": 'import "../src/a.js";\n' });
  const result = await scan(workspace);
  assert.equal(result.code, 0, result.stderr);
  const text = changesOf(result.out);
  for (const heading of ["## Test coverage gaps", "## Static-analysis findings", "## Lint and maintainability debt"]) assert.match(sectionOf(text, heading), /\n0 findings, 0 listed\./);
  assert.equal(headOf(text).split("\n").filter((line) => line === "None.").length, 3);
  assert.equal(itemsOf(text).length, 0);
  assert.match(result.stdout, /^scan-code-quality: 2 source files scanned; 0 findings, 0 listed \(at most 25\); 0 limitations; work list in /);
});

test("v0.3.1: scan-code-quality skips vendored directories, minified/bundled files, declaration files and single-line compiled bundles while still scanning real source files", async () => {
  const realSource = "export function run() { try { work(); } catch (e) {} }\n";
  const realTest = 'import { run } from "../src/real.js";\nimport "../src/e.g.ts";\nrun();\n';
  const egSource = "export const ok = 1;\n";
  const singleLineBundle = `/* bundle */${"var a=1;".repeat(600)}try{x()}catch(e){}\n`;
  const workspace = checkoutWith({
    "src/real.js": realSource,
    "src/e.g.ts": egSource,
    "tests/real.test.js": realTest,
    // Vendored & built-output directories (should be skipped completely)
    "dotnet/ContosoUniversity.Web/wwwroot/Scripts/jquery-3.7.0.js": "try { a(); } catch (e) {}\n",
    "dotnet/ContosoUniversity.Web/wwwroot/Scripts/jquery-3.7.0.min.js": "try{a()}catch(e){}\n",
    "wwwroot/lib/bootstrap/bootstrap.js": "try { b(); } catch (e) {}\n",
    "dist-catalog/ai-sdlc/immersion/assets/app.js": "try { c(); } catch (e) {}\n",
    "vendor/pkg/helper.js": "eval('bad'); // TODO\n",
    "third_party/lib/mod.py": "eval('bad')  # TODO\n",
    "third-party/lib/mod.js": "try { d(); } catch (e) {}\n",
    "public/assets/chunk.js": "try { e(); } catch (e) {}\n",
    "public/subapp/assets/bundle.js": "try { e2(); } catch (e) {}\n",
    "dotnet/App/bin/Debug/net8.0/out.js": "eval('dbg');\n",
    "dotnet/App/obj/Debug/net8.0/generated.cs": "try { x(); } catch (e) {}\n",
    // Generated / minified / bundled files anywhere in the tree
    "scripts/widget.min.js": "try{f()}catch(e){}\n",
    "scripts/widget.bundle.js": "try{g()}catch(e){}\n",
    "src/generated.d.ts": "// TODO: generated\n",
    "dotnet/App/Form.g.cs": "try { h(); } catch (e) {}\n",
    "assets/compiled-unnamed.js": singleLineBundle,
  });
  const result = await scan(workspace);
  assert.equal(result.code, 0, result.stderr);
  const report = reportOf(result.out);
  assert.deepEqual(
    report.items.map((item) => `${item.category} ${item.path}:${item.line}`),
    ["empty-catch src/real.js:1"],
    `only real source findings should appear, got: ${JSON.stringify(report.items)}`,
  );
  assert.equal(report.scanned.files, 3, "only src/real.js, src/e.g.ts, and tests/real.test.js are scanned");
  assert.equal(
    report.scanned.bytes,
    Buffer.byteLength(realSource) + Buffer.byteLength(egSource) + Buffer.byteLength(realTest),
    "minified-skipped files do not inflate scanned.bytes",
  );
});
