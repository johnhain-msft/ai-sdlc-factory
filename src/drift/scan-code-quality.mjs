#!/usr/bin/env node
// The work list of the `code-quality-and-improvement-scan` strategy (SPEC-07 AC15). A pre-agent step of a drift workflow whose project has that upkeepStrategy, after the step that snapshots
// the watched sources and before the step that uploads the watch index:
//
//   node src/drift/scan-code-quality.mjs --out /tmp/gh-aw/agent --checkout <directory> [--max-items <n>]
//
// The target checkout (<workspace>/<directory>) is only read, no script of it runs, and nothing is fetched (drift/lib/code-quality.mjs). The step writes, atomically, under --out:
//   sources/changes.md            the work list, at most --max-items items (default 25, at most 1000) across `## Test coverage gaps`, `## Static-analysis findings` and
//                                 `## Lint and maintainability debt`, chosen by category priority and then by path. What the snapshot step wrote to the file, the changes of the watched
//                                 URLs, is kept between two markers at its end, and the markers are how a second run finds it again;
//   sources/code-quality-scan.json the totals of every category, the items that are listed, and the limitations of the scan.
// A file that cannot be read, or that is larger than the bound, is a limitation of the scan, not a failure: it is in the work list. The step fails (exit 1) when there is no checkout or when a
// file cannot be written; it exits 2 when it is called wrongly.

import path from "node:path";
import { parseFlags, UsageError } from "./lib/args.mjs";
import { writeFilesAtomically } from "./lib/atomic.mjs";
import { outDirectory, resolveIo, runAsMain, stableJson, workspaceOf } from "./lib/cli.mjs";
import { codeQualityReport, DEFAULT_MAX_ITEMS, MAX_ITEMS_LIMIT, renderCodeQualityWorkList, scanCodeQuality } from "./lib/code-quality.mjs";
import { CODE_QUALITY_HEADING, composeWorkList, plural, preservedWatchedSection } from "./lib/work-list.mjs";

const OPTIONS = {
  out: { type: "string" },
  checkout: { type: "string" },
  "max-items": { type: "string" },
};

const MAX_CHANGES_BYTES = 8 * 1024 * 1024;

class ScanFailure extends Error {}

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
    let maxItems = DEFAULT_MAX_ITEMS;
    if (flags["max-items"] !== undefined) {
      const given = String(flags["max-items"]).trim();
      maxItems = /^[0-9]{1,6}$/.test(given) ? Number(given) : Number.NaN;
      if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_ITEMS_LIMIT) throw new UsageError(`--max-items must be a whole number from 1 to ${MAX_ITEMS_LIMIT}, got '${given.slice(0, 40)}'`);
    }
    const checkout = path.resolve(workspaceOf(io), name);
    if (!isDirectory(io.fs, checkout)) throw new ScanFailure(`the target checkout '${name}' does not exist`);
    const out = path.resolve(io.cwd, outDirectory(flags.out, io.env));

    const scan = scanCodeQuality(checkout, { fs: io.fs, maxItems });

    const changesFile = path.join(out, "sources", "changes.md");
    const watched = preservedWatchedSection(readText(io.fs, changesFile, MAX_CHANGES_BYTES));
    writeFilesAtomically(
      [
        { path: changesFile, data: composeWorkList({ heading: CODE_QUALITY_HEADING, lines: renderCodeQualityWorkList(scan), watched }) },
        { path: path.join(out, "sources", "code-quality-scan.json"), data: stableJson(codeQualityReport(scan)) },
      ],
      { fs: io.fs },
    );
    io.stdout(
      `scan-code-quality: ${plural(scan.scanned.files, "source file")} scanned; ${plural(scan.findings.length, "finding")}, ${scan.listed.length} listed (at most ${maxItems}); ${plural(scan.limitations.length, "limitation")}; work list in ${changesFile}\n`,
    );
    return 0;
  } catch (error) {
    io.stderr(`scan-code-quality: ${error.message}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}

await runAsMain(import.meta.url, run);
