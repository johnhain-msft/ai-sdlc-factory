// AC6 and AC7: both entry points verify that the local gh-aw is >= 1.2.2 before anything else, by a numeric semantic-version
// comparison, and the accepted version (without a leading "v") is what S5 later sends as ghAwVersionPin.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertGhAwVersion, compareVersions, isAcceptableVersion, parseVersion } from "../../bin/lib/ghaw-version.mjs";
import { createGhRunner, ghEnvironment } from "../../bin/lib/gh-runner.mjs";
import { buildReconcileRequest } from "../../bin/lib/reconcile-client.mjs";
import { ghAwEnvironment } from "../../src/reconcile.mjs";
import { createScenario, runCli } from "./helpers/harness.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const REJECTED = [
  ["1.2.1", "gh aw version v1.2.1"],
  ["1.0.1, the floor of the releases before 0.3.0", "gh aw version v1.0.1"],
  ["1.0.0", "gh aw version v1.0.0"],
  ["0.86.2", "gh aw version v0.86.2"],
  ["0.85.4", "gh aw version v0.85.4"],
  ["an empty string", ""],
  ["not-a-version", "not-a-version"],
];

for (const [label, output] of REJECTED) {
  for (const entry of ["bootstrap", "onboard"]) {
    test(`AC6: ${entry} with a gh-aw reporting ${label} exits non-zero before any request, file write or listener`, async () => {
      const scenario = await createScenario({ gh: { versionOutput: output } });
      try {
        const argv = entry === "bootstrap" ? [] : ["--repo", "example-owner/some-repo"];
        const before = scenario.workspace.status();
        const run = await runCli(entry, argv, { env: scenario.env(scenario.appCredentials()), cwd: scenario.workspace.dir });
        assert.notEqual(run.code, 0);
        assert.match(run.stderr, /GHSA-8h78-hpm7-29gg/);
        assert.match(run.stderr, />= 1\.2\.2/);
        assert.match(run.stderr, /gh aw upgrade/);
        assert.match(run.stderr, /Detected version: /);
        assert.equal(run.stdout, "");
        assert.deepEqual(scenario.fake.log, [], "zero network calls");
        assert.deepEqual(run.trace.filter((event) => event.type === "write"), [], "zero file writes");
        assert.deepEqual(run.trace.filter((event) => event.type === "listen"), [], "zero listener binds");
        assert.equal(scenario.workspace.status(), before, "the working copy is untouched");
        assert.equal(scenario.gh.calls("aw", "version").length >= 1, true, "the version was read through gh aw version");
      } finally {
        await scenario.cleanup();
      }
    });
  }
}

test("AC6: the remediation names the install and upgrade commands and the lock files", async () => {
  const scenario = await createScenario({ gh: { version: "0.86.2" } });
  try {
    const run = await scenario.bootstrap([]);
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /gh extension install github\/gh-aw/);
    assert.match(run.stderr, /commit the regenerated \.lock\.yml files/);
    assert.match(run.stderr, /does not replace the SHA-pinned action references/);
    assert.match(run.stderr, /Detected version: 0\.86\.2/);
  } finally {
    await scenario.cleanup();
  }
});

test("AC6: a gh that cannot be found fails closed, naming the advisory", async () => {
  const scenario = await createScenario();
  try {
    const run = await scenario.bootstrap([], { env: { ...scenario.env(), PATH: "", Path: "" } });
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /GHSA-8h78-hpm7-29gg/);
    assert.match(run.stderr, /unreadable/);
    assert.deepEqual(scenario.fake.log, []);
  } finally {
    await scenario.cleanup();
  }
});

test("AC6: the gate runs before the flags are parsed, so no argument can skip it", async () => {
  const scenario = await createScenario({ gh: { version: "1.0.0" } });
  try {
    for (const entry of ["bootstrap", "onboard"]) {
      const run = await scenario[entry](["--bogus"]);
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /GHSA-8h78-hpm7-29gg/, entry);
    }
  } finally {
    await scenario.cleanup();
  }
});

test("AC6: the version command is recorded as gh aw version, and gh aw --version is the fallback", async () => {
  const scenario = await createScenario();
  try {
    const runner = createGhRunner({ env: scenario.env() });
    assert.equal(await assertGhAwVersion(runner), "1.2.2");
    assert.deepEqual(scenario.gh.log().map((entry) => entry.args), [["aw", "version"]]);
    scenario.gh.reset();
    // a CLI that rejects the subcommand but reports through the flag
    const calls = [];
    const flagOnly = async (args) => {
      calls.push(args.join(" "));
      return args.includes("--version") ? { code: 0, stdout: "gh aw version v1.2.3\n", stderr: "" } : { code: 1, stdout: "", stderr: "unknown command" };
    };
    assert.equal(await assertGhAwVersion(flagOnly), "1.2.3");
    assert.deepEqual(calls, ["aw version", "aw --version"]);
  } finally {
    await scenario.cleanup();
  }
});

// gh-aw v0.86.2 prints "gh aw version v0.86.2" on stderr and nothing on stdout; v1.2.2 prints it on stdout. The gate reads both streams, stdout first, so a gh-aw
// that is too old is refused BY NAME instead of as "unreadable", and one that is new enough is not refused for the stream it prints on.
const printing = (stdout, stderr, code = 0) => async () => ({ code, stdout, stderr });

test("AC6: a gh-aw that prints its version on stderr and is too old is refused by that version, not as unreadable", async () => {
  await assert.rejects(assertGhAwVersion(printing("", "gh aw version v0.86.2\n")), (error) => {
    assert.equal(error.code, "gh-aw-version");
    assert.match(error.message, /GHSA-8h78-hpm7-29gg/);
    assert.match(error.message, /Detected version: 0\.86\.2\. /);
    assert.doesNotMatch(error.message, /unreadable/);
    return true;
  });
});

test("AC6: a gh-aw that prints a version that is new enough on stderr passes, and that version is the pin", async () => {
  assert.equal(await assertGhAwVersion(printing("", "gh aw version v1.2.3\n")), "1.2.3");
});

test("AC6: stdout is read first: a version on stdout is not replaced by a version-like text on stderr", async () => {
  assert.equal(await assertGhAwVersion(printing("gh aw version v1.2.2\n", "warning: built with go1.0.0\n")), "1.2.2");
  await assert.rejects(assertGhAwVersion(printing("gh aw version v0.86.2\n", "gh aw version v1.2.2\n")), /Detected version: 0\.86\.2\. /);
});

test("AC6: a command that failed is not trusted, whatever its stderr says: the next command is tried, and no version at all is unreadable", async () => {
  const calls = [];
  const failing = async (args) => {
    calls.push(args.join(" "));
    return { code: 1, stdout: "", stderr: "error: this gh-aw (v9.9.9) does not know that command\n" };
  };
  await assert.rejects(assertGhAwVersion(failing), /Detected version: unreadable \(/);
  assert.deepEqual(calls, ["aw version", "aw --version"]);
});

for (const entry of ["bootstrap", "onboard"]) {
  test(`AC6: ${entry} with a gh-aw that prints v0.86.2 on stderr exits non-zero before any request and names that version`, async () => {
    const scenario = await createScenario({ gh: { version: "0.86.2", versionStream: "stderr" } });
    try {
      const argv = entry === "bootstrap" ? [] : ["--repo", "example-owner/some-repo"];
      const run = await scenario[entry](argv, { env: scenario.env(scenario.appCredentials()) });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /GHSA-8h78-hpm7-29gg/);
      assert.match(run.stderr, /Detected version: 0\.86\.2\. /);
      assert.doesNotMatch(run.stderr, /unreadable/);
      assert.equal(run.stdout, "");
      assert.deepEqual(scenario.fake.log, [], "zero network calls");
    } finally {
      await scenario.cleanup();
    }
  });
}

test("AC7: a gh-aw that prints v1.2.3 on stderr passes the gate of bootstrap, and the pin that is sent is 1.2.3", async () => {
  const scenario = await createScenario({ gh: { version: "1.2.3", versionStream: "stderr" } });
  try {
    const run = await scenario.bootstrap([], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(scenario.reconcile.calls[0].request.ghAwVersionPin, "1.2.3");
  } finally {
    await scenario.cleanup();
  }
});

const CASES = [
  ["1.0.0", false],
  ["v1.0.0", false],
  ["1.0.1", false],
  ["v1.0.1", false],
  ["1.2.1", false],
  ["v1.2.1", false],
  ["0.86.2", false],
  ["0.85.4", false],
  ["1.2.2-rc.1", false],
  ["v1.2.2-rc.1", false],
  ["1.2.2", true],
  ["v1.2.2", true],
  ["1.2.3", true],
  ["v1.2.3", true],
  ["1.2.10", true],
  ["1.3.0", true],
  ["2.0.0", true],
  ["10.0.0", true],
  ["", false],
  ["not-a-version", false],
  ["gh aw version v1.2.2", true],
  ["gh aw version v1.0.1", false],
  ["gh aw version v0.86.2", false],
];

for (const [text, accepted] of CASES) {
  test(`AC7: ${JSON.stringify(text)} is ${accepted ? "accepted" : "rejected"}`, () => {
    assert.equal(isAcceptableVersion(text), accepted);
  });
}

test("AC7: the comparison is numeric, ignores a leading v and orders a pre-release below its release", () => {
  const v = (text) => parseVersion(text);
  assert.equal(compareVersions(v("1.0.10"), v("1.0.9")), 1);
  assert.equal(compareVersions(v("v1.0.1"), v("1.0.1")), 0);
  assert.equal(compareVersions(v("1.0.1-rc.1"), v("1.0.1")), -1);
  assert.equal(compareVersions(v("1.0.1-rc.2"), v("1.0.1-rc.10")), -1, "numeric pre-release identifiers compare numerically");
  assert.equal(compareVersions(v("1.0.1-alpha"), v("1.0.1-1")), 1, "alphanumeric identifiers rank above numeric ones");
  assert.equal(compareVersions(v("1.0.1-rc"), v("1.0.1-rc.1")), -1, "a shorter pre-release ranks lower");
  assert.equal(compareVersions(v("2.0.0"), v("1.99.99")), 1);
  assert.equal(compareVersions(v("1.0.1+build.5"), v("1.0.1")), 0, "build metadata is ignored");
});

test("AC7: a passing v1.2.3 yields ghAwVersionPin 1.2.3, in the request builder and in the request each entry point sends", async () => {
  assert.equal(
    buildReconcileRequest({ manifestPath: "sdlc.yaml", appSlug: "x", engineAuthMode: "copilot-requests", ghAwVersionPin: "1.2.3" }).ghAwVersionPin,
    "1.2.3",
  );
  const scenario = await createScenario({ gh: { version: "1.2.3", versionOutput: "gh aw version v1.2.3" } });
  try {
    const run = await scenario.bootstrap([], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(scenario.reconcile.calls[0].request.ghAwVersionPin, "1.2.3");
  } finally {
    await scenario.cleanup();
  }
});

test("AC6: GH_AW_BIN replaces gh for the version check and still fails closed for an old binary", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-s5-awbin-"));
  try {
    const stand = installFakeGh(directory, { version: "1.0.0" });
    const executable = path.join(stand.directory, process.platform === "win32" ? "gh.cmd" : "gh");
    const runner = createGhRunner({ env: { ...process.env, GH_AW_BIN: executable, SDLC_FAKE_GH_CONFIG: stand.env().SDLC_FAKE_GH_CONFIG } });
    await assert.rejects(assertGhAwVersion(runner), /GHSA-8h78-hpm7-29gg[\s\S]*Detected version: 1\.0\.0/);
    assert.deepEqual(stand.log().map((entry) => entry.args), [["aw", "version"]]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("AC6: a GH_AW_BIN named gh-aw is the extension binary itself and receives the subcommand without the leading aw", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-s5-awbin-"));
  try {
    const stand = installFakeGh(directory, { version: "1.2.2" });
    const launcher = path.join(stand.directory, process.platform === "win32" ? "gh.cmd" : "gh");
    const direct = path.join(stand.directory, process.platform === "win32" ? "gh-aw.cmd" : "gh-aw");
    fs.copyFileSync(launcher, direct);
    if (process.platform !== "win32") fs.chmodSync(direct, 0o755);
    const runner = createGhRunner({ env: { ...process.env, GH_AW_BIN: direct, SDLC_FAKE_GH_CONFIG: stand.env().SDLC_FAKE_GH_CONFIG } });
    await runner(["aw", "version"]);
    assert.deepEqual(stand.log().map((entry) => entry.args), [["version"]]);
    // other gh commands never use GH_AW_BIN
    stand.reset();
    await runner(["auth", "token"]).catch(() => {});
    assert.deepEqual(stand.log().filter((entry) => entry.args[0] === "version"), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// SDLC_GH_AW_DATA_HOME names the directory of an isolated gh-aw installation, for a machine whose globally installed gh aw is older than 1.2.2. It becomes the XDG_DATA_HOME of a gh
// invocation only when XDG_DATA_HOME is unset and that directory exists; no directory is built in. Two functions apply the rule, because src/reconcile.mjs is self-contained
// (SPEC-01 AC59) and cannot import bin/lib/gh-runner.mjs, so one table of cases drives both and the two copies cannot drift apart.
const DATA_HOME_RULE = [
  ["ghEnvironment of bin/lib/gh-runner.mjs", ghEnvironment],
  ["ghAwEnvironment of src/reconcile.mjs", ghAwEnvironment],
];

for (const [label, environmentOf] of DATA_HOME_RULE) {
  test(`${label}: SDLC_GH_AW_DATA_HOME becomes XDG_DATA_HOME only when XDG_DATA_HOME is unset and the directory exists`, () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-s5-data-home-"));
    try {
      const given = { SDLC_GH_AW_DATA_HOME: directory };
      assert.equal(environmentOf(given).XDG_DATA_HOME, directory);
      assert.deepEqual(given, { SDLC_GH_AW_DATA_HOME: directory }, "the environment that was given is not changed");
      assert.equal(environmentOf({ SDLC_GH_AW_DATA_HOME: directory, XDG_DATA_HOME: "" }).XDG_DATA_HOME, directory, "an empty XDG_DATA_HOME is unset");
      assert.equal(environmentOf({ SDLC_GH_AW_DATA_HOME: path.join(directory, "missing") }).XDG_DATA_HOME, undefined, "a directory that does not exist is no default");
      assert.equal(environmentOf({ SDLC_GH_AW_DATA_HOME: "" }).XDG_DATA_HOME, undefined, "an empty SDLC_GH_AW_DATA_HOME is unset");
      assert.equal(environmentOf({ SDLC_GH_AW_DATA_HOME: directory, XDG_DATA_HOME: "C:\\elsewhere" }).XDG_DATA_HOME, "C:\\elsewhere", "an explicit XDG_DATA_HOME wins");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`${label}: with SDLC_GH_AW_DATA_HOME unset there is no XDG_DATA_HOME default, the rest of the environment is kept and the given one is not changed`, () => {
    const given = { PATH: "x", GH_TOKEN: "t" };
    const merged = environmentOf(given);
    assert.equal(merged.XDG_DATA_HOME, undefined, "no directory is built in");
    assert.deepEqual(merged, { PATH: "x", GH_TOKEN: "t" });
    assert.deepEqual(given, { PATH: "x", GH_TOKEN: "t" });
  });
}

test("ghEnvironment asks about the directory that SDLC_GH_AW_DATA_HOME names and has no default of its own, whatever exists", () => {
  const asked = [];
  const exists = (directory) => {
    asked.push(directory);
    return true;
  };
  assert.equal(ghEnvironment({}, exists).XDG_DATA_HOME, undefined, "no directory is built in, even where everything exists");
  assert.deepEqual(asked, [], "and none is looked up");
  assert.equal(ghEnvironment({ SDLC_GH_AW_DATA_HOME: "isolated-gh-aw" }, exists).XDG_DATA_HOME, "isolated-gh-aw");
  assert.deepEqual(asked, ["isolated-gh-aw"]);
  assert.equal(ghEnvironment({ SDLC_GH_AW_DATA_HOME: "" }, exists).XDG_DATA_HOME, undefined, "an empty value names no directory");
  assert.deepEqual(asked, ["isolated-gh-aw"], "and none is looked up for it");
  assert.equal(ghEnvironment({ SDLC_GH_AW_DATA_HOME: "isolated-gh-aw" }, () => false).XDG_DATA_HOME, undefined);
});
