// What a read of a checkout shows about its quality, without running any of it (SPEC-07 AC15): the work list of the `code-quality-and-improvement-scan` strategy.
//
// scanCodeQuality() walks the checkout (checkout-walk.mjs: no .git, node_modules, .venv, venv, __pycache__, .tox, dist, build or coverage, no link followed, bounded in depth and
// entries) and reads each source file once, with a bound on the size of a file, on the number of files and on the bytes in all. It finds, by patterns and not by parsing:
//  - static-analysis findings: a committed `.only` (it silently turns the rest of the suite off), `eval(` and `new Function(`, an empty `catch` block, a `.skip`;
//  - test coverage gaps: production source files that no test file of the same name and no test import covers;
//  - lint and maintainability debt: TODO, FIXME, HACK and XXX markers, and source files over a line threshold.
// Every finding has a category, the categories have a priority, and the list that the agent gets is cut at `maxItems`: the findings of the category of the highest priority first, and within
// a category by path and line. The same checkout always gives the same list. External supply-chain tools (npm audit, pip-audit, trivy, checkov, bicep lint) are not run here; they belong to
// the security workflows of a later release.

import nodeFs from "node:fs";
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_ENTRIES, readBounded, SKIPPED_DIRECTORIES, walkCheckout } from "./checkout-walk.mjs";
import { clean, code, plural } from "./work-list.mjs";

/** Directories skipped by code-quality scans in addition to checkout-walk defaults: vendored libraries and built static outputs. */
export const CODE_QUALITY_SKIPPED_DIRECTORIES = Object.freeze([
  ...SKIPPED_DIRECTORIES,
  "vendor",
  "third_party",
  "third-party",
  "bower_components",
  "jspm_packages",
  "dist-catalog",
  "obj",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".playwright",
  ".sandbox",
  ".turbo",
  ".vite",
  "storybook-static",
]);

export const DEFAULT_MAX_ITEMS = 25;
export const MAX_ITEMS_LIMIT = 1000;
export const MAX_SCANNED_FILES = 5000;
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const LARGE_FILE_LINES = 500;
export const VERY_LARGE_FILE_LINES = 1000;
const MAX_MARKER_TEXT = 100;

/** The categories of finding, in the order of their priority: what the list keeps first when it has to be cut. */
export const CATEGORIES = [
  { id: "focused-test", section: "static" },
  { id: "dynamic-evaluation", section: "static" },
  { id: "empty-catch", section: "static" },
  { id: "skipped-test", section: "static" },
  { id: "test-gap", section: "coverage" },
  { id: "oversized-file", section: "debt" },
  { id: "debt-marker", section: "debt" },
];

/** The sections of the work list, in the order in which the file prints them. */
export const SECTIONS = [
  { id: "coverage", heading: "## Test coverage gaps" },
  { id: "static", heading: "## Static-analysis findings" },
  { id: "debt", heading: "## Lint and maintainability debt" },
];

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".c", ".h", ".cc", ".cpp", ".hpp", ".swift", ".scala", ".sh", ".ps1"]);
/** The languages whose tests live in the directories below and whose imports are read: the rule for a coverage gap is stated for them. */
const COVERAGE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".py"]);
const TEST_DIRECTORIES = new Set(["tests", "test", "__tests__"]);
const SOURCE_DIRECTORIES = new Set(["src", "bin", "lib", "app"]);

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const baseOf = (file) => file.slice(file.lastIndexOf("/") + 1);
const directoryOf = (file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");
const extensionOf = (file) => {
  const base = baseOf(file);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
};
const withoutExtension = (file) => file.slice(0, file.length - extensionOf(file).length);

const isTestFile = (file) => {
  const base = baseOf(file);
  return (
    file.split("/").slice(0, -1).some((part) => TEST_DIRECTORIES.has(part)) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base) ||
    /^test_.+\.py$/i.test(base) ||
    /_test\.py$/i.test(base) ||
    base === "conftest.py"
  );
};
const isGenerated = (file) =>
  /\.(?:min|bundle)\.[a-z0-9]+$/i.test(baseOf(file)) ||
  /\.d\.[cm]?ts$/i.test(baseOf(file)) ||
  /\.generated\.[a-z0-9]+$/i.test(baseOf(file)) ||
  /\.(?:g|designer)\.(?:cs|vb)$/i.test(baseOf(file));
const isVendoredStaticPath = (file) =>
  /(?:^|\/)wwwroot\/(?:lib|scripts|dist|vendor)(?:\/|$)/i.test(file) ||
  /(?:^|\/)(?:public|static)\/(?:[^/]+\/)*(?:assets|vendor|dist|build)(?:\/|$)/i.test(file) ||
  /(?:^|\/)bin\/(?:Debug|Release)(?:\/|$)/i.test(file);
const isVendoredOrGenerated = (file) => isGenerated(file) || isVendoredStaticPath(file);
const isMinifiedContent = (text) => {
  if (text.length <= 4000) return false;
  const lines = text.split("\n");
  const nonEmpty = lines.filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return false;
  let longest = 0;
  for (const line of nonEmpty) if (line.length > longest) longest = line.length;
  return (nonEmpty.length <= 5 && longest > 2000) || text.length / nonEmpty.length > 500;
};
const isProductionSource = (file) =>
  COVERAGE_EXTENSIONS.has(extensionOf(file)) && !isTestFile(file) && !isVendoredOrGenerated(file) && baseOf(file) !== "__init__.py" && file.split("/").slice(0, -1).some((part) => SOURCE_DIRECTORIES.has(part));

/** What a test file is called when its name is stripped of what marks it as a test: `foo.test.ts`, `test_foo.py` and `foo_test.py` are `foo`. */
const stemOf = (file) =>
  withoutExtension(baseOf(file))
    .toLowerCase()
    .replace(/\.(?:test|spec)$/, "")
    .replace(/^test[_-]/, "")
    .replace(/[_-]test$/, "");

// ---- imports ---------------------------------------------------------------------------------------------------------------------------------

const JS_SPECIFIERS = [
  /\bimport\s+(?:[^'";]{0,300}?\s+from\s+)?["']([^"'\n]+)["']/g,
  /\bexport\s+[^'";]{0,300}?\s+from\s+["']([^"'\n]+)["']/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
];
const PY_FROM = /^[ \t]*from[ \t]+(\.*)([A-Za-z_][\w.]*)?[ \t]+import[ \t]+([^\n#]+)/gm;
const PY_IMPORT = /^[ \t]*import[ \t]+([A-Za-z_][\w.]*(?:[ \t]*,[ \t]*[A-Za-z_][\w.]*)*)/gm;

/** `a/b/../c` as `a/c`; null when the path leaves the checkout. */
function normalize(posix) {
  const out = [];
  for (const part of posix.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** The paths that a test file imports, as an exact set (relative imports) and a map from the last segment to the paths that end there (imports that are not relative). */
function importsOf(file, text, imports) {
  const here = directoryOf(file);
  const exact = (path) => {
    if (path !== null) imports.exact.add(path);
  };
  const suffix = (path) => {
    const last = path.slice(path.lastIndexOf("/") + 1);
    if (last === "") return;
    const set = imports.suffix.get(last) ?? new Set();
    set.add(path);
    imports.suffix.set(last, set);
  };
  if (extensionOf(file) === ".py") {
    for (const match of text.matchAll(PY_FROM)) {
      const module = (match[2] ?? "").replaceAll(".", "/");
      const names = match[3].replace(/[()]/g, "").split(",").map((name) => name.trim().split(/\s+/)[0]).filter((name) => /^[A-Za-z_]\w*$/.test(name));
      const dots = match[1].length;
      const candidates = [module, ...names.map((name) => (module === "" ? name : `${module}/${name}`))].filter((path) => path !== "");
      if (dots > 0) {
        const up = Array(dots - 1).fill("..").join("/");
        for (const path of candidates) exact(normalize(`${here}/${up}/${path}`));
      } else for (const path of candidates) suffix(path);
    }
    for (const match of text.matchAll(PY_IMPORT)) for (const name of match[1].split(",")) suffix(name.trim().replaceAll(".", "/"));
    return;
  }
  for (const pattern of JS_SPECIFIERS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1].replace(/[?#].*$/, "");
      if (specifier.startsWith(".")) {
        const resolved = normalize(`${here}/${specifier}`);
        exact(resolved === null ? null : CODE_EXTENSIONS.has(extensionOf(resolved)) ? withoutExtension(resolved) : resolved);
      } else {
        const aliased = specifier.replace(/^(?:@|~|#)\//, "").replace(/\/$/, "");
        if (aliased.includes("/")) suffix(CODE_EXTENSIONS.has(extensionOf(aliased)) ? withoutExtension(aliased) : aliased);
      }
    }
  }
}

/** True when a test of the checkout covers the source file: a test file with its name, or a test that imports it. */
function covered(file, { stems, imports }) {
  if (stems.has(stemOf(file))) return true;
  const keys = [withoutExtension(file)];
  if (withoutExtension(baseOf(file)) === "index") keys.push(directoryOf(file));
  return keys.some((key) => {
    if (imports.exact.has(key)) return true;
    const last = key.slice(key.lastIndexOf("/") + 1);
    for (const path of imports.suffix.get(last) ?? []) if (key === path || key.endsWith(`/${path}`)) return true;
    return false;
  });
}

// ---- findings --------------------------------------------------------------------------------------------------------------------------------

const EVAL = /(?<![\w$.])eval\s*\(/;
const NEW_FUNCTION = /\bnew\s+Function\s*\(/;
const FOCUS = /\b(?:describe|it|test|suite|context|specify)\.(only|skip)\b/;
const MARKER = /\b(TODO|FIXME|HACK|XXX)\b/;
const EMPTY_CATCH = /\bcatch\s*(?:\([^()]*\))?\s*\{\s*\}/g;

/** True when `index` of a line lies inside a string literal that starts earlier on the line (a pattern that a message or a test name only mentions is not a use of it). */
function insideString(line, index) {
  let quote = null;
  for (let at = 0; at < index; at += 1) {
    const char = line[at];
    if (quote !== null) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
  }
  return quote !== null;
}

/** The first match of `pattern` in `line` that is not inside a string literal, or null. */
function codeMatch(line, pattern) {
  const match = pattern.exec(line);
  return match !== null && !insideString(line, match.index) ? match : null;
}

/** Where each line of a text starts, so that an offset can be turned into a line number. */
function lineStartsOf(text) {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}
function lineAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** The findings of one file's text; `add(category, line, detail)`. */
function scanText(text, add) {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const number = index + 1;
    const marker = MARKER.exec(line);
    if (marker !== null) add("debt-marker", number, clean(line.slice(marker.index), MAX_MARKER_TEXT));
    if (!/^(?:\/\/|\/\*|\*|#)/.test(line.trimStart())) {
      if (line.includes("eval") && codeMatch(line, EVAL) !== null) add("dynamic-evaluation", number, "calls `eval(`, which runs a string as code");
      if (line.includes("Function") && codeMatch(line, NEW_FUNCTION) !== null) add("dynamic-evaluation", number, "calls `new Function(`, which builds code from a string");
      const focus = line.includes(".") ? codeMatch(line, FOCUS) : null;
      if (focus !== null) add(focus[1] === "only" ? "focused-test" : "skipped-test", number, focus[1] === "only" ? `\`${focus[0]}\` is committed: it runs only this and silently turns the rest of the suite off` : `\`${focus[0]}\` is committed: the test is turned off`);
    }
  }
  if (text.includes("catch")) {
    const starts = lineStartsOf(text);
    for (const match of text.matchAll(EMPTY_CATCH)) add("empty-catch", lineAt(starts, match.index), "an empty `catch` block swallows the error");
  }
  const total = lines.length - (lines.at(-1) === "" ? 1 : 0);
  if (total > LARGE_FILE_LINES) add("oversized-file", 0, `${plural(total, "line")}, over the ${total > VERY_LARGE_FILE_LINES ? `${VERY_LARGE_FILE_LINES}-line threshold of a very large file` : `${LARGE_FILE_LINES}-line threshold of a large file`}`);
}

/**
 * @param {string} root the target checkout
 * @param {{ fs?: typeof nodeFs, maxItems?: number }} [options]
 */
export function scanCodeQuality(root, { fs = nodeFs, maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const walk = walkCheckout(root, { fs, skip: CODE_QUALITY_SKIPPED_DIRECTORIES });
  const limitations = [];
  if (walk.truncated) limitations.push(`the checkout has more than ${DEFAULT_MAX_ENTRIES} entries or directories deeper than ${DEFAULT_MAX_DEPTH} levels: the files beyond that limit were not looked at`);

  const findings = [];
  const production = [];
  const stems = new Set();
  const imports = { exact: new Set(), suffix: new Map() };
  const skipped = [];
  let scanned = 0;
  let readBytes = 0;
  let bytes = 0;
  let stopped = null;
  for (const file of walk.files) {
    if (!CODE_EXTENSIONS.has(extensionOf(file))) continue;
    if (isVendoredOrGenerated(file)) continue;
    if (scanned >= MAX_SCANNED_FILES) {
      stopped = `more than ${MAX_SCANNED_FILES} source files: only the first ${MAX_SCANNED_FILES} (by path) were scanned`;
      break;
    }
    const data = readBounded(root, file, { fs, maxBytes: MAX_FILE_BYTES });
    if (data === null) {
      skipped.push(file);
      continue;
    }
    readBytes += data.length;
    if (readBytes > MAX_TOTAL_BYTES) {
      stopped = `the source files add up to more than ${MAX_TOTAL_BYTES} bytes: the scan stopped at ${file}, so the files after it (by path) were not scanned`;
      break;
    }
    const text = data.toString("utf8").replace(/^\uFEFF/, "");
    if (text.includes("\u0000")) {
      skipped.push(file);
      continue;
    }
    const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
    if (isMinifiedContent(normalized)) continue;
    bytes += data.length;
    scanned += 1;
    scanText(normalized, (category, line, detail) => findings.push({ category, path: file, line, detail }));
    if (COVERAGE_EXTENSIONS.has(extensionOf(file))) {
      if (isTestFile(file)) {
        stems.add(stemOf(file));
        importsOf(file, normalized, imports);
      } else if (isProductionSource(file)) production.push(file);
    }
  }
  if (stopped !== null) limitations.push(stopped);
  if (skipped.length > 0) limitations.push(`${plural(skipped.length, "source file")} not scanned because ${skipped.length === 1 ? "it is" : "they are"} larger than ${MAX_FILE_BYTES} bytes, binary, or unreadable (${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ", ..." : ""})`);

  for (const file of production) {
    if (!covered(file, { stems, imports })) findings.push({ category: "test-gap", path: file, line: 0, detail: "no test file has its name, and no test under tests/, test/ or __tests__/ imports it" });
  }

  const priority = (category) => CATEGORIES.findIndex((entry) => entry.id === category);
  findings.sort((a, b) => priority(a.category) - priority(b.category) || compare(a.path, b.path) || a.line - b.line || compare(a.detail, b.detail));
  const listed = findings.slice(0, maxItems);
  const totals = Object.fromEntries(CATEGORIES.map((entry) => [entry.id, findings.filter((finding) => finding.category === entry.id).length]));
  const listedTotals = Object.fromEntries(CATEGORIES.map((entry) => [entry.id, listed.filter((finding) => finding.category === entry.id).length]));
  return { maxItems, findings, listed, totals, listedTotals, scanned: { files: scanned, bytes }, limitations };
}

// ---- the work list ---------------------------------------------------------------------------------------------------------------------------

const SECTION_SCOPE = {
  coverage: "Production source files (JavaScript, TypeScript and Python) under `src/`, `bin/`, `lib/` or `app/` that no test file of the same name covers and that no test under `tests/`, `test/` or `__tests__/` imports. The check is by name and by import: a test that runs the file as a child process, or covers it by another route, is not seen.",
  static: "Patterns that are bugs or risks: a committed `.only` or `.skip` on a test, a call of `eval(` or `new Function(`, and an empty `catch` block.",
  debt: `TODO, FIXME, HACK and XXX markers, with their line, and source files of more than ${LARGE_FILE_LINES} lines (more than ${VERY_LARGE_FILE_LINES} is a very large file).`,
};

const reference = (finding) => code(finding.line > 0 ? `${finding.path}:${finding.line}` : finding.path, 200);

/**
 * The sections of the work list, as lines. The items are numbered from 1 across the sections, and there are never more than `maxItems` of them.
 * @param {ReturnType<typeof scanCodeQuality>} scan
 */
export function renderCodeQualityWorkList(scan) {
  const notListed = scan.findings.length - scan.listed.length;
  const lines = [
    `A read-only, pattern-based scan of ${plural(scan.scanned.files, "source file")} of the target checkout: no code of it ran, and nothing was written to it. Every item is a lead to confirm by reading the code, not a verdict. At most ${plural(scan.maxItems, "item")} ${scan.maxItems === 1 ? "is" : "are"} listed, chosen by category priority (static-analysis findings, then test coverage gaps, then lint and maintainability debt) and, within a category, by path${notListed > 0 ? `; ${plural(notListed, "finding")} ${notListed === 1 ? "is" : "are"} not listed, and all of them are counted in code-quality-scan.json` : ""}.`,
  ];
  let number = 0;
  for (const section of SECTIONS) {
    const categories = CATEGORIES.filter((entry) => entry.section === section.id).map((entry) => entry.id);
    const total = categories.reduce((sum, id) => sum + scan.totals[id], 0);
    const items = scan.listed.filter((finding) => categories.includes(finding.category));
    lines.push("", section.heading, "", `${plural(total, "finding")}, ${items.length} listed. ${SECTION_SCOPE[section.id]}`, "");
    if (total === 0) lines.push("None.");
    else if (items.length === 0) lines.push(`None listed: the ${plural(scan.maxItems, "item")} of the list ${scan.maxItems === 1 ? "was" : "were"} taken by findings of a higher priority.`);
    for (const finding of items) {
      number += 1;
      lines.push(`${number}. [${finding.category}] ${reference(finding)} — ${finding.detail}`);
    }
  }
  if (scan.limitations.length > 0) lines.push("", "## Scan limitations", "", ...scan.limitations.slice(0, 40).map((text) => `- ${clean(text, 300)}`));
  return lines;
}

/** code-quality-scan.json: the totals of every category, the items that the work list lists (in the order of their priority), and the limitations. */
export function codeQualityReport(scan) {
  return {
    version: 1,
    maxItems: scan.maxItems,
    thresholds: { largeFileLines: LARGE_FILE_LINES, veryLargeFileLines: VERY_LARGE_FILE_LINES },
    scanned: scan.scanned,
    totals: scan.totals,
    listed: scan.listedTotals,
    notListed: scan.findings.length - scan.listed.length,
    items: scan.listed.map((finding, index) => ({ rank: index + 1, category: finding.category, path: finding.path, ...(finding.line > 0 ? { line: finding.line } : {}), detail: clean(finding.detail.replaceAll("`", ""), 300) })),
    limitations: scan.limitations,
  };
}
