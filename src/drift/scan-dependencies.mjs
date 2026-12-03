#!/usr/bin/env node
// The work list of the `dependency-and-pattern-modernization` strategy (SPEC-07 AC14). A pre-agent step of a drift workflow whose project has that upkeepStrategy, after the step that snapshots
// the watched sources and before the step that uploads the watch index:
//
//   node src/drift/scan-dependencies.mjs --out /tmp/gh-aw/agent --checkout <directory> [--previous /tmp/gh-aw/agent/previous]
//
// --previous is the directory that holds the watch index of the last successful run (the step before the snapshot, drift/previous-watch-index.mjs, writes it to <out>/previous, which is
// also what the flag defaults to); without a usable index there the work list says that this is the first run.
//
// The target checkout (<workspace>/<directory>) is only read, and no script of it runs: the step reads package.json, package-lock.json, pyproject.toml and requirements*.txt files,
// and it makes no network request (drift/lib/manifest-scan.mjs). What it writes, atomically, under --out:
//   sources/watch-index.json     the index that the snapshot step wrote (or a new one), with the key `manifestDependencies` added: what each manifest declares. The workflow uploads this
//                                file as the artifact that the next run reads, so the next run can say what changed in the dependencies since this one;
//   sources/changes.md           the work list: `## Manifest diff` (against --previous/watch-index.json, the artifact of the last successful run; without one, the first-run line),
//                                `## Outdated & pattern modernization candidates` and `## Lockfile advisory & hygiene signals`. What the snapshot step wrote to the file, the changes of the
//                                watched URLs, is kept between two markers at its end, and the markers are how a second run finds it again;
//   sources/dependency-scan.json the same findings in full, up to 500 per list, and the limitations of the scan.
// A manifest that cannot be read or parsed is a limitation of the scan, not a failure: it is in the work list, so the agent knows what the list does not cover. The step fails (exit 1)
// when there is no checkout, when sources/watch-index.json is not JSON, or when a file cannot be written; it exits 2 when it is called wrongly.

import path from "node:path";
import { parseFlags, UsageError } from "./lib/args.mjs";
import { writeFilesAtomically } from "./lib/atomic.mjs";
import { outDirectory, resolveIo, runAsMain, stableJson, workspaceOf } from "./lib/cli.mjs";
import { dependencyScanReport, renderDependencyWorkList, scanDependencies, usableDependencies } from "./lib/manifest-scan.mjs";
import { composeWorkList, DEPENDENCY_HEADING, plural, preservedWatchedSection } from "./lib/work-list.mjs";

const OPTIONS = {
  out: { type: "string" },
  checkout: { type: "string" },
  previous: { type: "string" },
};

const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const MAX_CHANGES_BYTES = 8 * 1024 * 1024;
const MAX_BASELINE_BYTES = 1024 * 1024;

class ScanFailure extends Error {}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @returns {{ state: "ok", value: unknown } | { state: "missing" | "unreadable" }} */
function readJson(fs, file, maxBytes) {
  let text;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return { state: "unreadable" };
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "unreadable" };
  }
  try {
    return { state: "ok", value: JSON.parse(text.replace(/^\uFEFF/, "")) };
  } catch {
    return { state: "unreadable" };
  }
}

/**
 * What --previous holds: the watch index of the last successful run (drift/previous-watch-index.mjs puts it there, with its baseline.json) and, when that index records
 * `manifestDependencies`, the baseline of this scan.
 */
function readPrevious(directory, fs) {
  const index = readJson(fs, path.join(directory, "watch-index.json"), MAX_INDEX_BYTES);
  if (index.state !== "ok" || !isObject(index.value)) {
    return { baseline: { found: false, reason: index.state === "missing" ? "the previous-run directory holds no watch-index.json" : "the previous watch-index.json cannot be read" }, dependencies: null };
  }
  const dependencies = usableDependencies(index.value.manifestDependencies);
  if (dependencies === null) return { baseline: { found: false, reason: "the previous watch-index.json records no manifestDependencies" }, dependencies: null };
  const baseline = { found: true };
  const run = readJson(fs, path.join(directory, "baseline.json"), MAX_BASELINE_BYTES);
  if (run.state === "ok" && isObject(run.value) && run.value.found === true) {
    if (typeof run.value.runId === "string" || typeof run.value.runId === "number") baseline.runId = String(run.value.runId);
    if (typeof run.value.runUrl === "string") baseline.runUrl = run.value.runUrl;
    if (typeof run.value.createdAt === "string") baseline.createdAt = run.value.createdAt;
  }
  return { baseline, dependencies };
}

const isDirectory = (fs, target) => {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

function readText(fs, file, maxBytes) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (size > maxBytes) throw new ScanFailure(`${path.basename(file)} under --out is larger than ${maxBytes} bytes`);
  return fs.readFileSync(file, "utf8");
}

/** @returns {Promise<number>} the exit code */
export async function run(argv, ioInput = {}) {
  const io = resolveIo(ioInput);
  try {
    const flags = parseFlags(argv, OPTIONS);
    const name = String(flags.checkout ?? "").trim();
    if (name === "") throw new UsageError("--checkout is required: the directory of the target checkout, relative to the workspace");
    const checkout = path.resolve(workspaceOf(io), name);
    if (!isDirectory(io.fs, checkout)) throw new ScanFailure(`the target checkout '${name}' does not exist`);
    const out = path.resolve(io.cwd, outDirectory(flags.out, io.env));
    // where the step before the snapshot left the watch index of the last successful run: <out>/previous unless --previous says otherwise
    const previous = readPrevious(flags.previous === undefined ? path.join(out, "previous") : path.resolve(io.cwd, flags.previous), io.fs);

    const scan = scanDependencies(checkout, { fs: io.fs, previous: previous.dependencies });

    const indexFile = path.join(out, "sources", "watch-index.json");
    let index = { version: 1, sources: [], citedPages: [] };
    const existingIndex = readJson(io.fs, indexFile, MAX_INDEX_BYTES);
    if (existingIndex.state === "ok" && isObject(existingIndex.value)) index = existingIndex.value;
    else if (existingIndex.state !== "missing") throw new ScanFailure("sources/watch-index.json under --out is not a JSON object: the step that snapshots the watched sources writes it, and has to run first");

    const changesFile = path.join(out, "sources", "changes.md");
    const watched = preservedWatchedSection(readText(io.fs, changesFile, MAX_CHANGES_BYTES));
    writeFilesAtomically(
      [
        { path: changesFile, data: composeWorkList({ heading: DEPENDENCY_HEADING, lines: renderDependencyWorkList(scan, previous.baseline), watched }) },
        { path: path.join(out, "sources", "dependency-scan.json"), data: stableJson(dependencyScanReport(scan, previous.baseline)) },
        { path: indexFile, data: stableJson({ ...index, manifestDependencies: scan.manifestDependencies }) },
      ],
      { fs: io.fs },
    );

    const { counts, diff } = scan;
    const changes = diff === null ? "no baseline to compare with" : `${plural(diff.added.length + diff.upgraded.length + diff.downgraded.length + diff.removed.length + diff.changed.length + diff.engines.length, "change")} since the baseline`;
    const signals = scan.signals.deprecated.length + scan.signals.unpinned.length + scan.signals.duplicateMajors.length;
    io.stdout(
      `scan-dependencies: ${plural(counts.manifests, "manifest")}, ${plural(counts.lockfiles, "lockfile")}, ${plural(counts.dependencies, "declared dependency", "declared dependencies")}; ${changes}; ${plural(scan.candidates.length, "candidate")}, ${plural(signals, "lockfile signal")}, ${plural(scan.limitations.length, "limitation")}; work list in ${changesFile}\n`,
    );
    return 0;
  } catch (error) {
    io.stderr(`scan-dependencies: ${error.message}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}

await runAsMain(import.meta.url, run);
