// The world that the zero-install fallback of the failure escalation runs in (SPEC-07 AC12, AC13): a bash that has `gh` and `jq` and nothing else of the toolchain, a fake
// `gh api` that keeps the issues of one repository in a file, and the environment of a runner. The script under test is the rendered text of a step, run for real.
//
//   const world = createFallbackWorld(t);
//   const run = world.run(step, world.envOf(step, { correlation_id: "..." }));
//   world.issues();  world.comments(number);  world.calls();  world.seed([...]);  world.comment(number, text);
//
// jq is the real one when the machine has it (a runner does); otherwise it is the stand-in of jq-fallback-shim.mjs, which runs exactly the programs that the fallback uses.
// The PATH holds the two launchers and the tools that bash itself needs (sed, grep, tail, date): no node, no npm and no git, as in a job whose install step failed.
// Each permitted host tool has its own launcher in this world's bin. Adding its parent directory to PATH would also expose any Node, npm or git installed there.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBash } from "../s3/helpers/git-world.mjs";
import { BashSandbox } from "../s1/helpers/bash-runtime.mjs";

const GH_SHIM = fileURLToPath(new URL("./fallback-gh-shim.mjs", import.meta.url));
const JQ_SHIM = fileURLToPath(new URL("./jq-fallback-shim.mjs", import.meta.url));
const forward = (value) => value.replace(/\\/g, "/");

export const CENTRAL = "example-org/orchestrator";

const whichJq = () => {
  const found = spawnSync(process.platform === "win32" ? "where" : "which", ["jq"], { encoding: "utf8", windowsHide: true });
  return found.status === 0 ? found.stdout.split(/\r?\n/)[0] : null;
};
const JQ_PROGRAM = whichJq();

/** True when a real jq answers on PATH: the tests then run the script against it, and the stand-in is not used. */
export const HAS_REAL_JQ = JQ_PROGRAM !== null;

/** Expose only the host programs that the fallback needs, not the other programs in their installation directories. */
function systemTools(directory) {
  const bashDirectory = process.platform === "win32" ? path.dirname(findBash()) : null;
  const roots = bashDirectory === null ? ["/usr/bin", "/bin"] : [bashDirectory, path.resolve(bashDirectory, "..", "usr", "bin")];
  for (const name of ["date", "sed", "grep", "tail"]) {
    const source = roots.map((root) => path.join(root, `${name}${process.platform === "win32" ? ".exe" : ""}`)).find((file) => fs.existsSync(file));
    if (source === undefined) throw new Error(`the fallback runtime tests require ${name}`);
    programLauncher(directory, name, source);
  }
  if (HAS_REAL_JQ) programLauncher(directory, "jq", JQ_PROGRAM);
}

function programLauncher(directory, name, executable) {
  const file = path.join(directory, name);
  const flags = name === "jq" && process.platform === "win32" ? " --binary" : "";
  fs.writeFileSync(file, `#!/bin/sh\nexec "${forward(executable)}"${flags} "$@"\n`);
  fs.chmodSync(file, 0o755);
}

function launcher(directory, name, script) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, `#!/bin/sh\nexec "${forward(process.execPath)}" "${forward(script)}" "$@"\n`);
  fs.chmodSync(file, 0o755);
}

export function createFallbackWorld(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-fallback-"));
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  launcher(bin, "gh", GH_SHIM);
  if (!HAS_REAL_JQ) launcher(bin, "jq", JQ_SHIM);
  systemTools(bin);
  const box = new BashSandbox();
  const store = path.join(directory, "store.json");
  const write = (value) => fs.writeFileSync(store, JSON.stringify(value));
  write({ issues: [], next: 1, calls: [], comments: [], nextComment: 1 });
  t.after(() => {
    box.cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const searchPath = bin;
  const read = () => JSON.parse(fs.readFileSync(store, "utf8"));
  // the push errors of safe_outputs reach the escalation through its environment (SPEC-02 AC31): empty for a run whose pushes all went through
  const runner = { "secrets.GITHUB_TOKEN": "ghs_fixturejobtoken", "github.server_url": "https://github.com", "github.repository": CENTRAL, "github.run_id": "1001", "needs.safe_outputs.outputs.code_push_failure_errors": "" };
  return {
    box,
    store,
    /**
     * The environment of a step with the values that the runner gives its expressions: the token of the job, the server, the repository and the run, and what the dispatch carried
     * (`inputs`: correlation_id, upstream_sha). An expression that this does not know throws, so that a step that starts to need another one is noticed.
     */
    envOf(step, inputs = {}) {
      return Object.fromEntries(
        Object.entries(step.env ?? {}).map(([name, value]) => [
          name,
          String(value).replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (_, expression) => {
            if (expression.startsWith("inputs.")) return inputs[expression.slice("inputs.".length)] ?? "";
            if (Object.hasOwn(runner, expression)) return runner[expression];
            throw new Error(`cannot resolve ${expression}`);
          }),
        ]),
      );
    },
    /**
     * Issues that exist already: { title, body, labels: [name], state, pull_request, comments: [text] } (the number is given when it is not). The comments, oldest first, are
     * the texts that the issue carries before the step runs.
     */
    seed(issues) {
      const state = read();
      for (const { comments = [], ...issue } of issues) {
        const number = issue.number ?? state.next++;
        state.next = Math.max(state.next, number + 1);
        state.issues.push({ number, state: "open", body: "", ...issue, labels: (issue.labels ?? ["sdlc-gate-failure"]).map((name) => ({ name })) });
        for (const body of comments) state.comments.push({ id: state.nextComment++, issue: number, body });
      }
      write(state);
    },
    /** Adds a comment to the issue `number`, as someone who is not the step under test would. */
    comment(number, body) {
      const state = read();
      state.comments.push({ id: state.nextComment++, issue: number, body });
      write(state);
    },
    issues: () => read().issues,
    /** The comments that the issues carry, oldest first: those of the issue `number`, or all of them. */
    comments: (number) => read().comments.filter((comment) => number === undefined || comment.issue === number),
    calls: () => read().calls,
    /** Runs the script of a step. `env` is the step's environment with the values of its expressions; the runner's own variables are added. */
    run(step, env = {}, { fail } = {}) {
      // Git Bash can prepend its own Git directories while starting. Reassert the controlled PATH after startup, before any command of the step can run.
      const shellPath = process.platform === "win32" ? forward(searchPath).replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`) : searchPath;
      const script = `export PATH='${shellPath.replaceAll("'", "'\\''")}'\n${step.run}`;
      return box.run(script, {
        PATH: searchPath,
        Path: searchPath,
        GH_FAKE_STORE: forward(store),
        GITHUB_REPOSITORY: CENTRAL,
        GITHUB_RUN_ID: "1001",
        GITHUB_RUN_ATTEMPT: "1",
        ...(fail === undefined ? {} : { GH_FAKE_FAIL: fail }),
        ...env,
      });
    },
  };
}
