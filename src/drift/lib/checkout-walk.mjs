// A bounded, read-only walk of a target checkout, for the scanners of the upkeep strategies (SPEC-07 AC14, AC15).
//
// The order is the order of the names, so that the same checkout always gives the same list and a walk that stops at its limit stops at the same file. A symbolic link is never
// followed and never listed, a directory that holds dependencies, build output or a cache is not entered, and neither the depth nor the number of entries is unbounded: a walk that
// reaches a limit says so (`truncated`) and the scanner reports it as a limitation, instead of failing the run or reading without end.

import nodeFs from "node:fs";
import path from "node:path";

/** The directories that hold what the checkout does not own or does not keep: version control, installed dependencies, virtual environments, caches, build output and coverage. */
export const SKIPPED_DIRECTORIES = Object.freeze([".git", "node_modules", ".venv", "venv", "__pycache__", ".tox", "dist", "build", "coverage"]);
export const DEFAULT_MAX_DEPTH = 12;
export const DEFAULT_MAX_ENTRIES = 100000;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {string} root the checkout
 * @param {{ fs?: typeof nodeFs, skip?: readonly string[], maxDepth?: number, maxEntries?: number }} [options]
 * @returns {{ files: string[], truncated: boolean, visited: number }} the regular files as POSIX paths relative to `root`, sorted
 */
export function walkCheckout(root, { fs = nodeFs, skip = SKIPPED_DIRECTORIES, maxDepth = DEFAULT_MAX_DEPTH, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const skipped = new Set(skip);
  const files = [];
  let visited = 0;
  let truncated = false;
  const walk = (relative, depth) => {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      if (truncated) return;
      visited += 1;
      if (visited > maxEntries) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (skipped.has(entry.name)) continue;
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        walk(child, depth + 1);
      } else if (entry.isFile()) {
        files.push(child);
      }
    }
  };
  walk("", 0);
  return { files: files.sort(compare), truncated, visited };
}

/** The bytes of a regular file of the checkout that is not larger than `maxBytes`, or null (a link, a file that is too large, a file that cannot be read). */
export function readBounded(root, relative, { fs = nodeFs, maxBytes }) {
  const file = path.join(root, ...relative.split("/"));
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}
