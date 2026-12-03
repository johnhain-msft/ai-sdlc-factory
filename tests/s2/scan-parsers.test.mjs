// SPEC-07 AC14: the two small readers that the dependency scan stands on. The TOML reader reads the part of TOML that a pyproject.toml uses, because the package has no TOML dependency and must
// not gain one; the version reader says which version a spec starts at and what kind of spec it is, because the scan has no registry to ask.
import assert from "node:assert/strict";
import test from "node:test";
import { parseToml, TomlError } from "../../src/drift/lib/toml-subset.mjs";
import { compareVersions, kindOfSpec, lowerBound, pinnedToCommit, versionText } from "../../src/drift/lib/version-spec.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));

// ---- TOML ------------------------------------------------------------------------------------------------------------------------------------

test("toml: a pyproject.toml as projects write it: tables, arrays over several lines with comments and a trailing comma, inline tables, dotted keys", () => {
  const document = parseToml(
    [
      "# a comment",
      "[build-system]",
      'requires = ["setuptools>=61", "wheel"]',
      'build-backend = "setuptools.build_meta"',
      "",
      "[project]",
      'name = "demo"  # trailing comment',
      'version = "1.2.3"',
      'requires-python = ">=3.9"',
      "dependencies = [",
      '  "requests>=2.0",  # keep',
      '  "pydantic>=1.10,<2",',
      "]",
      "classifiers = []",
      "",
      "[project.optional-dependencies]",
      'dev = ["pytest"]',
      "",
      "[tool.poetry.dependencies]",
      'python = "^3.9"',
      'rich = { version = "^13.0", extras = ["jupyter"], optional = true }',
      "",
      '[tool."quoted key".nested]',
      "a.b.c = 1",
      "flag = true",
      "ratio = 1.5e3",
      "big = 1_000",
      "when = 1979-05-27",
      "",
    ].join("\n"),
  );
  assert.deepEqual(plain(document), {
    "build-system": { requires: ["setuptools>=61", "wheel"], "build-backend": "setuptools.build_meta" },
    project: { name: "demo", version: "1.2.3", "requires-python": ">=3.9", dependencies: ["requests>=2.0", "pydantic>=1.10,<2"], classifiers: [], "optional-dependencies": { dev: ["pytest"] } },
    tool: {
      poetry: { dependencies: { python: "^3.9", rich: { version: "^13.0", extras: ["jupyter"], optional: true } } },
      "quoted key": { nested: { a: { b: { c: 1 } }, flag: true, ratio: 1500, big: 1000, when: "1979-05-27" } },
    },
  });
});

test("toml: strings: escapes, literal strings, multi-line strings and the line-ending backslash", () => {
  const document = parseToml(
    [
      'basic = "tab\\there \\"quoted\\" \\u00e9 \\U0001F600"',
      "literal = 'C:\\no\\escapes'",
      'multi = """',
      "first",
      'second \\',
      "   third",
      '"""',
      "rawmulti = '''",
      "keeps \\n as written",
      "'''",
      "",
    ].join("\n"),
  );
  assert.equal(document.basic, 'tab\there "quoted" é 😀');
  assert.equal(document.literal, "C:\\no\\escapes");
  assert.equal(document.multi, "first\nsecond third\n");
  assert.equal(document.rawmulti, "keeps \\n as written\n");
});

test("toml: arrays of tables, and an array of tables below a table", () => {
  const document = parseToml(["[[tool.items]]", 'name = "a"', "[[tool.items]]", 'name = "b"', "[tool.items.sub]", "x = 1", ""].join("\n"));
  assert.deepEqual(plain(document), { tool: { items: [{ name: "a" }, { name: "b", sub: { x: 1 } }] } });
});

test("toml: a key named __proto__ is an ordinary key, and the tables have no prototype", () => {
  const document = parseToml('[__proto__]\npolluted = true\n[a]\n__proto__ = "x"\nconstructor = "y"\n');
  assert.equal(Object.getPrototypeOf(document), null);
  assert.equal(Object.getPrototypeOf(document.a), null);
  assert.equal(Object.keys(document).includes("__proto__"), true);
  assert.equal(document.a.__proto__, "x");
  assert.equal({}.polluted, undefined);
});

test("toml: what is not understood is refused with the line, and nothing is guessed", () => {
  const refused = [
    ["an unterminated string", 'a = "open\n', /a string cannot hold a line break \(line 1\)/],
    ["an unterminated multi-line string", 'a = """open\n', /unterminated string \(line 2\)/],
    ["an unterminated array", "a = [1, 2\n", /unterminated array/],
    ["a missing =", "a 1\n", /expected '=' \(line 1\)/],
    ["a missing value", "a =\n", /expected a value/],
    ["text after a value", "a = 1 b\n", /unexpected text after a value \(line 1\)/],
    ["a bare word as a value", "a = nope\n", /unsupported value 'nope' \(line 1\)/],
    ["a bad header", "[a\nb = 1\n", /expected '\]' \(line 1\)/],
    ["a key that is a table", "a = 1\n[a.b]\nc = 1\n", /the key 'a' is not a table \(line 2\)/],
    ["a bad escape", 'a = "\\q"\n', /invalid escape/],
    ["a surrogate escape", 'a = "\\ud800"\n', /invalid unicode escape/],
    ["an empty key", " = 1\n", /expected a key/],
    ["a table that is deeper than the bound", `a = ${"[".repeat(40)}${"]".repeat(40)}\n`, /nested too deeply/],
  ];
  for (const [name, text, message] of refused) assert.throws(() => parseToml(text), (error) => error instanceof TomlError && message.test(error.message), name);
});

test("toml: a document of many lines is read in a time that does not grow with the square of its size", () => {
  const text = Array.from({ length: 20000 }, (_, index) => `key-${index} = "value ${index}" # comment`).join("\n");
  const started = process.hrtime.bigint();
  const document = parseToml(text);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(Object.keys(document).length, 20000);
  assert.ok(elapsedMs < 5000, `${elapsedMs} ms`);
});

// ---- versions --------------------------------------------------------------------------------------------------------------------------------

const bound = (spec) => {
  const version = lowerBound(spec);
  return version === null ? null : versionText(version);
};

test("versions: the lowest version that a spec allows", () => {
  const cases = {
    "^1.2.3": "1.2.3",
    "~1.2": "1.2.0",
    "1.2.3": "1.2.3",
    "v1.2.3": "1.2.3",
    ">=1.0.0 <2.0.0": "1.0.0",
    ">= 2.0.0": "2.0.0",
    ">1.4": "1.4.0",
    "1.x": "1.0.0",
    "1.2.x": "1.2.0",
    "1.2.3 - 2.3.4": "1.2.3",
    "^1.0.0 || ^2.0.0": "1.0.0",
    "^1.2.3-beta.1": "1.2.3-beta.1",
    "^1.2.3+build.5": "1.2.3",
    "npm:alias@^2.1.0": "2.1.0",
    "==1.2.3": "1.2.3",
    "~=1.2": "1.2.0",
    ">=1.0,<2": "1.0.0",
    ">=1,<2,!=1.5": "1.0.0",
    "1.2.3.4": "1.2.3",
    "1.0.0rc1": "1.0.0-rc1",
    "<2.0.0": null,
    "<=3": null,
    "*": null,
    latest: null,
    "": null,
    "github:user/repo": null,
    "workspace:*": null,
    "file:../x": null,
    "https://example.com/x.tgz": null,
    "@ git+https://example.com/x.git": null,
    "not a version": null,
  };
  for (const [spec, expected] of Object.entries(cases)) assert.equal(bound(spec), expected, JSON.stringify(spec));
});

test("versions: the kind of a spec", () => {
  const cases = {
    "^1.2.3": "range",
    "1.2.3": "range",
    "1.x": "range",
    ">=1 <2": "range",
    "~=1.2": "range",
    "==1.2.3": "range",
    ">=1.0,<2": "range",
    "^1 || ^2": "range",
    ">=1.2": "open-ended",
    ">1": "open-ended",
    ">=1 <2 || >=3": "open-ended",
    "*": "floating",
    x: "floating",
    latest: "floating",
    next: "floating",
    beta: "floating",
    "": "floating",
    "workspace:^": "workspace",
    "file:../pkg": "path",
    "link:../pkg": "path",
    "../pkg": "path",
    "github:user/repo": "git",
    "user/repo#main": "git",
    "git+https://github.com/user/repo.git": "git",
    "git@github.com:user/repo.git": "git",
    "@ git+https://github.com/user/repo.git@v1": "git",
    "https://example.com/pkg.tgz": "url",
    "@ https://example.com/pkg.whl": "url",
    "npm:alias@^1.0.0": "range",
    "npm:alias@>=1.0.0": "open-ended",
    "npm:alias": "floating",
    "???": "unknown",
  };
  for (const [spec, expected] of Object.entries(cases)) assert.equal(kindOfSpec(spec), expected, JSON.stringify(spec));
});

test("versions: ordering: by major, minor and patch, and a pre-release before the release", () => {
  const order = (a, b) => compareVersions(lowerBound(a), lowerBound(b));
  assert.equal(order("1.2.3", "1.2.3"), 0);
  assert.equal(order("1.2.3", "1.2.4"), -1);
  assert.equal(order("2.0.0", "1.9.9"), 1);
  assert.equal(order("1.10.0", "1.9.0"), 1, "numerically, not as text");
  assert.equal(order("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(order("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(order("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(order("^1.2.3", "~1.2.3"), 0, "two specs that start at the same version");
});

test("versions: a git spec is pinned only to a commit", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  for (const pinned of [`github:user/repo#${sha}`, `git+https://github.com/user/repo.git#${sha}`, `@ git+https://github.com/user/repo.git@${sha}`, `user/repo#${sha}`]) assert.equal(pinnedToCommit(pinned), true, pinned);
  for (const moving of ["github:user/repo#main", "github:user/repo", "github:user/repo#v1.2.3", `github:user/repo#${sha.slice(0, 39)}`, `github:user/repo#semver:^1.0`, `github:user/repo#${sha}-branch`]) assert.equal(pinnedToCommit(moving), false, moving);
});
