// Declared dependencies, and what can be said about them without a network (SPEC-07 AC14).
//
// scanDependencies() reads the dependency manifests and lockfiles of a checkout (package.json, package-lock.json, pyproject.toml and requirements*.txt) and returns what the work list of
// the `dependency-and-pattern-modernization` strategy is made of:
//  - `manifestDependencies`: what each manifest declares, by the path of the manifest. It is kept in the watch index, so that the next run can say what changed;
//  - the manifest diff: what was added, upgraded, downgraded and removed, and which engine constraints changed, since the baseline that the previous run left;
//  - the candidates that the declarations alone show: a floating or open-ended range, a pre-1.0 version, a package that is declared at two majors, a major upgrade since the baseline,
//    and a lockfile that disagrees with its manifest;
//  - the hygiene signals of a package-lock.json: deprecated packages, git and URL dependencies that are not pinned, and a package that is installed at two majors.
// It runs no code of the target and has no network, so it cannot know the newest release of a package: every item is a place to look, and the agent decides what to change.

import nodeFs from "node:fs";
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_ENTRIES, readBounded, walkCheckout } from "./checkout-walk.mjs";
import { parseManifestFile } from "./dependencies.mjs";
import { parseToml } from "./toml-subset.mjs";
import { compareVersions, kindOfSpec, lowerBound, pinnedToCommit } from "./version-spec.mjs";
import { bounded, clean, code, plural } from "./work-list.mjs";

export const SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
/** How many items of one list the work list prints; the rest is counted, and is in dependency-scan.json up to JSON_LIST_LIMIT. */
export const LIST_LIMIT = 40;
export const JSON_LIST_LIMIT = 500;
export const MAX_MANIFESTS = 200;
export const MAX_DEPENDENCIES_PER_MANIFEST = 2000;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_LOCKFILE_BYTES = 32 * 1024 * 1024;
const MAX_SPEC = 200;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hasOwn = (object, key) => Object.hasOwn(object, key);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const baseName = (file) => file.slice(file.lastIndexOf("/") + 1).toLowerCase();
const directoryOf = (file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "");
const union = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compare);

const isManifestFile = (base) => base === "package.json" || base === "pyproject.toml" || /^requirements[^/]*\.txt$/.test(base);
const isLockfile = (base) => base === "package-lock.json";

// ---- reading the declarations ------------------------------------------------------------------------------------------------------------------

/** A spec as it is stored: trimmed, on one line, without the credentials of a URL, and not longer than a spec can usefully be. */
const normalizeSpec = (value) =>
  String(value ?? "")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_SPEC);
const normalizePythonSpec = (value) => normalizeSpec(String(value ?? "").replace(/\s*,\s*/g, ",").replace(/([<>=!~]=*)\s+/g, "$1"));
/** PEP 503: the names `Flask_Cors`, `flask.cors` and `flask-cors` are one package. */
const normalizeName = (name) => String(name).toLowerCase().replace(/[-_.]+/g, "-");

const newSections = () => ({ dependencies: new Map(), devDependencies: new Map(), peerDependencies: new Map(), optionalDependencies: new Map(), engines: new Map() });

function finish(sections, limitations, file) {
  const entry = {};
  for (const name of [...SECTIONS, "engines"]) {
    let pairs = [...sections[name].entries()].sort(([a], [b]) => compare(a, b));
    if (pairs.length > MAX_DEPENDENCIES_PER_MANIFEST) {
      limitations.push(`${file}: ${pairs.length} entries under ${name}; only the first ${MAX_DEPENDENCIES_PER_MANIFEST} (by name) were kept`);
      pairs = pairs.slice(0, MAX_DEPENDENCIES_PER_MANIFEST);
    }
    entry[name] = Object.fromEntries(pairs);
  }
  return entry;
}

/** `name`, `name==1.0`, `name[extra]>=1,<2 ; marker`, `name @ url`, or a bare VCS or URL requirement; null for a line that names no package. */
function pythonRequirement(rawLine) {
  let line = String(rawLine).trim();
  if (/^(?:-e|--editable)\s/.test(line)) line = line.replace(/^(?:-e|--editable)\s+/, "");
  else if (line.startsWith("-")) return null;
  const reference = /^(?:(?:git|hg|svn|bzr)\+[A-Za-z][A-Za-z0-9+.-]*|https?):\/\/\S+/i.exec(line);
  if (reference !== null) {
    const url = reference[0];
    const egg = /[#&]egg=([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(url);
    const name = egg?.[1] ?? url.replace(/[#?].*$/, "").replace(/\.git$/, "").split("/").filter(Boolean).pop();
    return name ? { name: normalizeName(name), spec: normalizeSpec(`@ ${url}`) } : null;
  }
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
  if (match === null) return null;
  let rest = match[2].trim();
  const marker = rest.indexOf(";");
  if (marker !== -1) rest = rest.slice(0, marker).trim();
  if (rest.startsWith("@")) return { name: normalizeName(match[1]), spec: normalizeSpec(`@ ${rest.slice(1).trim()}`) };
  return { name: normalizeName(match[1]), spec: normalizePythonSpec(rest.replace(/^\((.*)\)$/, "$1")) };
}

function fromRequirements(text) {
  const sections = newSections();
  for (const raw of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (line === "") continue;
    const requirement = pythonRequirement(line);
    if (requirement !== null) sections.dependencies.set(requirement.name, requirement.spec);
  }
  return sections;
}

const poetrySpec = (value) => {
  if (typeof value === "string") return normalizeSpec(value);
  if (Array.isArray(value)) return normalizeSpec(value.map(poetrySpec).filter(Boolean).join(" || "));
  if (isObject(value)) {
    if (typeof value.version === "string") return normalizeSpec(value.version);
    if (typeof value.git === "string") {
      const ref = ["rev", "tag", "branch"].map((name) => value[name]).find((item) => typeof item === "string");
      return normalizeSpec(`git+${value.git}${ref === undefined ? "" : `#${ref}`}`);
    }
    if (typeof value.path === "string") return normalizeSpec(`path:${value.path}`);
    if (typeof value.url === "string") return normalizeSpec(value.url);
  }
  return "";
};

function fromPyproject(text) {
  const document = parseToml(text);
  const sections = newSections();
  const addRequirements = (target, list) => {
    for (const item of Array.isArray(list) ? list : []) {
      const requirement = typeof item === "string" ? pythonRequirement(item) : null;
      if (requirement !== null) target.set(requirement.name, requirement.spec);
    }
  };
  const addPoetry = (target, table) => {
    if (!isObject(table)) return;
    for (const [name, value] of Object.entries(table)) {
      if (name === "python") sections.engines.set("python", poetrySpec(value));
      else target.set(normalizeName(name), poetrySpec(value));
    }
  };
  const project = document.project;
  if (isObject(project)) {
    addRequirements(sections.dependencies, project.dependencies);
    if (isObject(project["optional-dependencies"])) for (const list of Object.values(project["optional-dependencies"])) addRequirements(sections.optionalDependencies, list);
    if (typeof project["requires-python"] === "string") sections.engines.set("python", normalizePythonSpec(project["requires-python"]));
  }
  if (isObject(document["dependency-groups"])) for (const list of Object.values(document["dependency-groups"])) addRequirements(sections.devDependencies, list);
  const tool = isObject(document.tool) ? document.tool : {};
  if (isObject(tool.uv)) addRequirements(sections.devDependencies, tool.uv["dev-dependencies"]);
  if (isObject(tool.poetry)) {
    addPoetry(sections.dependencies, tool.poetry.dependencies);
    addPoetry(sections.devDependencies, tool.poetry["dev-dependencies"]);
    if (isObject(tool.poetry.group)) for (const group of Object.values(tool.poetry.group)) if (isObject(group)) addPoetry(sections.devDependencies, group.dependencies);
  }
  return sections;
}

function fromPackageJson(file, bytes) {
  const parsed = parseManifestFile(file, bytes);
  if (parsed.dependencies === null) throw new Error(parsed.error ?? "it is not a package manifest");
  const sections = newSections();
  for (const dependency of parsed.dependencies) sections[dependency.scope].set(dependency.name, normalizeSpec(dependency.version));
  for (const [name, spec] of Object.entries(parsed.engines ?? {})) sections.engines.set(name, normalizeSpec(spec));
  return sections;
}

/**
 * The dependency files of a checkout.
 * @returns {{ manifestDependencies: Record<string, object>, lockfiles: { path: string, data: object }[], limitations: string[] }}
 */
export function readDependencyFiles(root, { fs = nodeFs } = {}) {
  const walk = walkCheckout(root, { fs });
  const limitations = [];
  if (walk.truncated) limitations.push(`the checkout has more than ${DEFAULT_MAX_ENTRIES} entries or directories deeper than ${DEFAULT_MAX_DEPTH} levels: the files beyond that limit were not looked at`);
  const manifestFiles = walk.files.filter((file) => isManifestFile(baseName(file)));
  const lockFiles = walk.files.filter((file) => isLockfile(baseName(file)));
  if (manifestFiles.length > MAX_MANIFESTS) limitations.push(`${manifestFiles.length} dependency manifests: only the first ${MAX_MANIFESTS} (by path) were read`);
  if (lockFiles.length > MAX_MANIFESTS) limitations.push(`${lockFiles.length} lockfiles: only the first ${MAX_MANIFESTS} (by path) were read`);

  const manifestDependencies = {};
  for (const file of manifestFiles.slice(0, MAX_MANIFESTS)) {
    const bytes = readBounded(root, file, { fs, maxBytes: MAX_MANIFEST_BYTES });
    if (bytes === null) {
      limitations.push(`${file} was not read: it is larger than ${MAX_MANIFEST_BYTES} bytes, is a link, or cannot be read`);
      continue;
    }
    try {
      const base = baseName(file);
      const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
      const sections = base === "pyproject.toml" ? fromPyproject(text) : base === "package.json" ? fromPackageJson(file, bytes) : fromRequirements(text);
      manifestDependencies[file] = finish(sections, limitations, file);
    } catch (error) {
      limitations.push(`${file} was not read: ${String(error.message ?? error).split("\n")[0]}`);
    }
  }

  const lockfiles = [];
  for (const file of lockFiles.slice(0, MAX_MANIFESTS)) {
    const bytes = readBounded(root, file, { fs, maxBytes: MAX_LOCKFILE_BYTES });
    if (bytes === null) {
      limitations.push(`${file} was not read: it is larger than ${MAX_LOCKFILE_BYTES} bytes, is a link, or cannot be read`);
      continue;
    }
    try {
      const data = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
      if (!isObject(data)) throw new Error("it is not a JSON object");
      lockfiles.push({ path: file, data });
    } catch (error) {
      limitations.push(`${file} was not read: ${String(error.message ?? error).split("\n")[0]}`);
    }
  }
  return { manifestDependencies, lockfiles, limitations };
}

/**
 * What a previous watch index recorded, as far as it can be trusted: an object of manifests, each an object of the five sections, each a map of strings. null when the index records none.
 * Whatever has another shape is dropped, so that an index that something else wrote cannot make the comparison fail.
 */
export function usableDependencies(value) {
  if (!isObject(value)) return null;
  const result = {};
  for (const [file, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue;
    const sanitized = {};
    for (const name of [...SECTIONS, "engines"]) {
      const map = isObject(entry[name]) ? entry[name] : {};
      sanitized[name] = Object.fromEntries(Object.entries(map).filter(([, spec]) => typeof spec === "string").sort(([a], [b]) => compare(a, b)));
    }
    result[file] = sanitized;
  }
  return result;
}

// ---- the manifest diff ---------------------------------------------------------------------------------------------------------------------

/** How a spec moved: `upgraded` or `downgraded` when both start at a version that can be ordered, else `changed`. `major` says that the major version moved. */
function classify(from, to) {
  const a = lowerBound(from);
  const b = lowerBound(to);
  if (a === null || b === null) return { kind: "changed", major: false };
  const order = compareVersions(a, b);
  if (order === 0) return { kind: "changed", major: false };
  return { kind: order < 0 ? "upgraded" : "downgraded", major: a.major !== b.major };
}

/**
 * What changed between two `manifestDependencies` maps: the dependencies that were added, upgraded, downgraded or removed, the ones whose spec changed in a way that has no direction
 * (`changed`: `^1.2.3` to `~1.2.3`, a version to a git URL), and the engine constraints that were added, removed or changed. A dependency that moves from one section to another is a
 * removal and an addition.
 */
export function diffDependencies(previous, current) {
  const diff = { added: [], upgraded: [], downgraded: [], removed: [], changed: [], engines: [] };
  for (const manifest of union(previous, current)) {
    const before = hasOwn(previous, manifest) ? previous[manifest] : {};
    const after = hasOwn(current, manifest) ? current[manifest] : {};
    for (const section of SECTIONS) {
      const a = before[section] ?? {};
      const b = after[section] ?? {};
      for (const name of union(a, b)) {
        if (!hasOwn(a, name)) diff.added.push({ manifest, section, name, to: b[name] });
        else if (!hasOwn(b, name)) diff.removed.push({ manifest, section, name, from: a[name] });
        else if (a[name] !== b[name]) {
          const move = classify(a[name], b[name]);
          diff[move.kind].push({ manifest, section, name, from: a[name], to: b[name], major: move.major });
        }
      }
    }
    const x = before.engines ?? {};
    const y = after.engines ?? {};
    for (const engine of union(x, y)) {
      if (!hasOwn(x, engine)) diff.engines.push({ manifest, engine, to: y[engine] });
      else if (!hasOwn(y, engine)) diff.engines.push({ manifest, engine, from: x[engine] });
      else if (x[engine] !== y[engine]) diff.engines.push({ manifest, engine, from: x[engine], to: y[engine] });
    }
  }
  return diff;
}

// ---- candidates ------------------------------------------------------------------------------------------------------------------------------

/** The kinds of candidate, most important first: this is the order of the work list. */
export const CANDIDATE_KINDS = ["major-upgrade", "lockfile-mismatch", "split-major", "floating", "pre-1.0", "open-ended"];

const ecosystemOf = (manifest) => (baseName(manifest) === "package.json" ? "npm" : "python");

/**
 * What the declarations show that is worth a look. Peer dependencies are left out of the checks on the spec (a library declares a wide peer range on purpose).
 * @returns {{ kind: string, manifest: string, section: string, name: string, spec: string, detail: string }[]}
 */
export function findCandidates({ manifestDependencies, lockfiles, diff }) {
  const found = [];
  const add = (kind, manifest, section, name, spec, detail) => found.push({ kind, manifest, section, name, spec, detail });

  for (const item of diff?.upgraded ?? []) {
    if (item.major) add("major-upgrade", item.manifest, item.section, item.name, item.to, `went from ${code(item.from, 80)} to ${code(item.to, 80)} since the baseline: a major version change, so the migration guide of that release and the code that uses the old interface need a look`);
  }

  const majors = new Map();
  for (const [manifest, entry] of Object.entries(manifestDependencies)) {
    for (const section of SECTIONS) {
      if (section === "peerDependencies") continue;
      for (const [name, spec] of Object.entries(entry[section])) {
        const kind = kindOfSpec(spec);
        if (kind === "floating") add("floating", manifest, section, name, spec, "pins nothing: the next install can pick up any release");
        else if (kind === "open-ended") add("open-ended", manifest, section, name, spec, "has a lower bound and no upper one: a new major release is picked up without anyone looking at it");
        const bound = kind === "range" || kind === "open-ended" ? lowerBound(spec) : null;
        if (kind === "range" && bound !== null && bound.major === 0) add("pre-1.0", manifest, section, name, spec, "is declared below 1.0, where any release can change the interface: check whether a stable release exists");
        if (bound !== null) {
          const key = `${ecosystemOf(manifest)}:${name}`;
          const byMajor = majors.get(key) ?? new Map();
          byMajor.set(bound.major, [...(byMajor.get(bound.major) ?? []), { manifest, section, spec }]);
          majors.set(key, byMajor);
        }
      }
    }
  }

  for (const [key, byMajor] of [...majors.entries()].sort(([a], [b]) => compare(a, b))) {
    if (byMajor.size < 2) continue;
    const name = key.slice(key.indexOf(":") + 1);
    const places = [...byMajor.entries()].sort(([a], [b]) => a - b).map(([major, where]) => `major ${major} in ${where.slice(0, 3).map((place) => code(place.manifest, 80)).join(", ")}${where.length > 3 ? ` and ${where.length - 3} more` : ""}`);
    const first = [...byMajor.values()].flat().sort((a, b) => compare(a.manifest, b.manifest) || compare(a.section, b.section))[0];
    add("split-major", first.manifest, first.section, name, first.spec, `is declared at ${places.join(" and at ")}: one of them is a migration that has not been finished`);
  }

  for (const lock of lockfiles) {
    const manifest = `${directoryOf(lock.path)}package.json`;
    const declaredBy = hasOwn(manifestDependencies, manifest) ? manifestDependencies[manifest] : null;
    const packages = lock.data.packages;
    const root = isObject(packages) && hasOwn(packages, "") && isObject(packages[""]) ? packages[""] : null;
    if (declaredBy === null || root === null) continue;
    for (const section of ["dependencies", "devDependencies"]) {
      const declared = declaredBy[section];
      const locked = isObject(root[section]) ? root[section] : {};
      for (const name of union(declared, locked)) {
        if (!hasOwn(locked, name)) add("lockfile-mismatch", manifest, section, name, declared[name], `is declared in ${code(manifest, 80)} but not in the root entry of ${code(lock.path, 80)}: the lockfile was not updated, and \`npm ci\` refuses it`);
        else if (!hasOwn(declared, name)) add("lockfile-mismatch", manifest, section, name, String(locked[name]), `is in the root entry of ${code(lock.path, 80)} but ${code(manifest, 80)} no longer declares it`);
        else if (declared[name] !== String(locked[name])) add("lockfile-mismatch", manifest, section, name, declared[name], `is ${code(declared[name], 60)} in ${code(manifest, 80)} and ${code(String(locked[name]), 60)} in the root entry of ${code(lock.path, 80)}`);
      }
    }
  }

  const order = (kind) => CANDIDATE_KINDS.indexOf(kind);
  return found.sort((a, b) => order(a.kind) - order(b.kind) || compare(a.manifest, b.manifest) || compare(a.section, b.section) || compare(a.name, b.name));
}

// ---- lockfile signals ------------------------------------------------------------------------------------------------------------------------

const NOT_PINNED_GIT = "a git dependency that is not pinned to a commit: a branch or a tag can move";
const NOT_PINNED_URL = "a URL dependency with no hash: its content can change without a version change";
const PLAIN_HTTP = "fetched over plain http";

/** Why a dependency that a manifest declares by URL is not pinned, or null. */
function unpinnedSpec(spec) {
  const kind = kindOfSpec(spec);
  if (kind === "git") return pinnedToCommit(spec) ? null : NOT_PINNED_GIT;
  if (kind === "url") {
    if (/^@?\s*http:\/\//i.test(spec)) return PLAIN_HTTP;
    return /[#&]sha(?:256|384|512)=[0-9a-f]+/i.test(spec) ? null : NOT_PINNED_URL;
  }
  return null;
}

function unpinnedResolution(resolved) {
  if (/^http:\/\//i.test(resolved)) return PLAIN_HTTP;
  if (/^(?:git(?:\+[a-z]+)?:|github:|gitlab:|bitbucket:)/i.test(resolved)) return pinnedToCommit(resolved) ? null : NOT_PINNED_GIT;
  return null;
}

/**
 * What a lockfile and the manifests say about the hygiene of the dependencies: the packages that npm saw deprecated, the git and URL dependencies that are not pinned (in a manifest or
 * as a lockfile resolved them), and the packages that are installed at more than one major version.
 * @returns {{ deprecated: object[], unpinned: object[], duplicateMajors: object[], limitations: string[] }}
 */
export function lockfileSignals(lockfiles, manifestDependencies) {
  const deprecated = [];
  const unpinned = [];
  const duplicateMajors = [];
  const limitations = [];
  for (const [manifest, entry] of Object.entries(manifestDependencies)) {
    for (const section of SECTIONS) {
      for (const [name, spec] of Object.entries(entry[section])) {
        const reason = unpinnedSpec(spec);
        if (reason !== null) unpinned.push({ where: `${manifest} (${section})`, name, spec, reason });
      }
    }
  }
  for (const lock of lockfiles) {
    const packages = lock.data.packages;
    if (!isObject(packages)) {
      limitations.push(`${lock.path} has no packages map (lockfileVersion ${typeof lock.data.lockfileVersion === "number" ? lock.data.lockfileVersion : "unknown"}): its deprecation notices, resolved URLs and installed versions were not checked`);
      continue;
    }
    const root = hasOwn(packages, "") && isObject(packages[""]) ? packages[""] : {};
    const direct = new Set(SECTIONS.flatMap((section) => (isObject(root[section]) ? Object.keys(root[section]) : [])));
    const installed = new Map();
    for (const [key, entry] of Object.entries(packages)) {
      if (key === "" || !isObject(entry) || entry.link === true) continue;
      const marker = key.lastIndexOf("node_modules/");
      if (marker === -1) continue;
      const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : key.slice(marker + "node_modules/".length);
      const version = typeof entry.version === "string" ? entry.version : "";
      if (typeof entry.deprecated === "string") deprecated.push({ lockfile: lock.path, name, version, direct: direct.has(name), message: entry.deprecated });
      if (typeof entry.resolved === "string") {
        const reason = unpinnedResolution(entry.resolved);
        if (reason !== null) unpinned.push({ where: lock.path, name, spec: normalizeSpec(entry.resolved), reason });
      }
      const major = lowerBound(version)?.major;
      if (major !== undefined) {
        const byMajor = installed.get(name) ?? new Map();
        byMajor.set(major, (byMajor.get(major) ?? 0) + 1);
        installed.set(name, byMajor);
      }
    }
    for (const [name, byMajor] of installed) {
      if (byMajor.size > 1) duplicateMajors.push({ lockfile: lock.path, name, direct: direct.has(name), majors: [...byMajor.entries()].sort(([a], [b]) => a - b).map(([major, copies]) => ({ major, copies })) });
    }
  }
  deprecated.sort((a, b) => Number(b.direct) - Number(a.direct) || compare(a.lockfile, b.lockfile) || compare(a.name, b.name) || compare(a.version, b.version));
  unpinned.sort((a, b) => compare(a.where, b.where) || compare(a.name, b.name));
  duplicateMajors.sort((a, b) => Number(b.direct) - Number(a.direct) || b.majors.length - a.majors.length || compare(a.lockfile, b.lockfile) || compare(a.name, b.name));
  return { deprecated, unpinned, duplicateMajors, limitations };
}

// ---- the scan --------------------------------------------------------------------------------------------------------------------------------

/**
 * @param {string} root the target checkout
 * @param {{ fs?: typeof nodeFs, previous?: Record<string, object> | null }} [options] `previous`: the `manifestDependencies` of the baseline, from usableDependencies(), or null when there is none
 */
export function scanDependencies(root, { fs = nodeFs, previous = null } = {}) {
  const files = readDependencyFiles(root, { fs });
  const diff = previous === null ? null : diffDependencies(previous, files.manifestDependencies);
  const candidates = findCandidates({ manifestDependencies: files.manifestDependencies, lockfiles: files.lockfiles, diff });
  const signals = lockfileSignals(files.lockfiles, files.manifestDependencies);
  const declared = Object.values(files.manifestDependencies).reduce((total, entry) => total + SECTIONS.reduce((sum, section) => sum + Object.keys(entry[section]).length, 0), 0);
  return {
    manifestDependencies: files.manifestDependencies,
    lockfiles: files.lockfiles.map((lock) => lock.path),
    diff,
    candidates,
    signals,
    counts: { manifests: Object.keys(files.manifestDependencies).length, lockfiles: files.lockfiles.length, dependencies: declared },
    limitations: [...files.limitations, ...signals.limitations],
  };
}

// ---- the work list ---------------------------------------------------------------------------------------------------------------------------

export const NO_BASELINE = "No previous dependency baseline in watch-index.json (first run).";

const specText = (spec) => code(spec === "" ? "(no version)" : spec, 100);
const where = (item) => `${code(item.manifest, 100)} (${item.section})`;

function listLines(items, line, note = "dependency-scan.json") {
  if (items.length === 0) return ["None."];
  const { shown, omitted } = bounded(items, LIST_LIMIT);
  const lines = shown.map(line);
  if (omitted > 0) lines.push(`(+${omitted} more in ${note})`);
  return lines;
}

/**
 * The sections of the work list, as lines.
 * @param {ReturnType<typeof scanDependencies>} scan
 * @param {{ found: boolean, runId?: string, runUrl?: string, createdAt?: string }} baseline
 */
export function renderDependencyWorkList(scan, baseline) {
  const { diff, candidates, signals, counts } = scan;
  const lines = [
    "A read-only scan of the dependency manifests and lockfiles of the target checkout (`package.json`, `package-lock.json`, `pyproject.toml`, `requirements*.txt`). It has no network access, so it cannot see which releases exist: every item is a place to look, and what to change is decided from the documentation and the sources, not from this list alone.",
    "",
    `Scanned: ${plural(counts.manifests, "manifest")}, ${plural(counts.lockfiles, "lockfile")} and ${plural(counts.dependencies, "declared dependency", "declared dependencies")}.`,
    "",
    "## Manifest diff",
    "",
  ];
  if (diff === null) {
    lines.push(NO_BASELINE);
  } else {
    const since = baseline.found && baseline.runId ? `the dependency baseline of run ${clean(baseline.runId, 40)}${baseline.runUrl ? ` (${clean(baseline.runUrl, 200)})` : ""}` : "the dependency baseline of the previous run";
    const total = diff.added.length + diff.upgraded.length + diff.downgraded.length + diff.removed.length + diff.changed.length + diff.engines.length;
    lines.push(`Compared with ${since}: ${total === 0 ? "no change." : `${plural(total, "change")}.`}`);
    const change = (item) => `- ${where(item)} ${code(item.name, 80)} ${specText(item.from)} → ${specText(item.to)}${item.major ? " (major version change)" : ""}`;
    const sections = [
      ["Added", diff.added, (item) => `- ${where(item)} ${code(item.name, 80)} ${specText(item.to)}`],
      ["Upgraded", diff.upgraded, change],
      ["Downgraded", diff.downgraded, change],
      ["Removed", diff.removed, (item) => `- ${where(item)} ${code(item.name, 80)} (was ${specText(item.from)})`],
    ];
    for (const [title, items, line] of sections) lines.push("", `### ${title} (${items.length})`, "", ...listLines(items, line));
    if (diff.changed.length > 0) lines.push("", `### Spec changed, direction not determined (${diff.changed.length})`, "", ...listLines(diff.changed, change));
    lines.push(
      "",
      `### Engine constraints (${diff.engines.length})`,
      "",
      ...listLines(diff.engines, (item) => {
        if (item.from === undefined) return `- ${code(item.manifest, 100)} engines: ${code(item.engine, 40)} added, ${specText(item.to)}`;
        if (item.to === undefined) return `- ${code(item.manifest, 100)} engines: ${code(item.engine, 40)} removed (was ${specText(item.from)})`;
        return `- ${code(item.manifest, 100)} engines: ${code(item.engine, 40)} ${specText(item.from)} → ${specText(item.to)}`;
      }),
    );
  }

  lines.push("", "## Outdated & pattern modernization candidates", "");
  lines.push(`${plural(candidates.length, "candidate")}: a floating or open-ended range, a version below 1.0, a package that is declared at two majors, a major upgrade since the baseline, and a lockfile that disagrees with its manifest.`, "");
  lines.push(...listLines(candidates, (item) => `- **${item.kind}** ${code(item.name, 80)} ${specText(item.spec)} in ${where(item)}: ${item.detail}`));

  lines.push("", "## Lockfile advisory & hygiene signals");
  lines.push("", `### Deprecated packages (${signals.deprecated.length})`, "");
  lines.push(...listLines(signals.deprecated, (item) => `- ${code(`${item.name}@${item.version}`, 100)} (${item.direct ? "direct" : "transitive"}, in ${code(item.lockfile, 80)}): ${clean(item.message, 200)}`));
  lines.push("", `### Git and URL dependencies that are not pinned (${signals.unpinned.length})`, "");
  lines.push(...listLines(signals.unpinned, (item) => `- ${code(item.name, 80)} ${code(item.spec, 120)} in ${code(item.where, 100)}: ${item.reason}`));
  lines.push("", `### Duplicate major versions (${signals.duplicateMajors.length})`, "");
  lines.push(
    ...listLines(signals.duplicateMajors, (item) => `- ${code(item.name, 80)} (${item.direct ? "direct" : "transitive"}, in ${code(item.lockfile, 80)}): ${item.majors.map((entry) => `major ${entry.major} (${plural(entry.copies, "copy", "copies")})`).join(", ")}`),
  );

  if (scan.limitations.length > 0) {
    lines.push("", "## Scan limitations", "", ...scan.limitations.slice(0, LIST_LIMIT).map((text) => `- ${clean(text, 300)}`));
    if (scan.limitations.length > LIST_LIMIT) lines.push(`(+${scan.limitations.length - LIST_LIMIT} more in dependency-scan.json)`);
  }
  return lines;
}

/** dependency-scan.json: the same findings, with the lists that the work list cuts at LIST_LIMIT cut at JSON_LIST_LIMIT. */
export function dependencyScanReport(scan, baseline) {
  const cap = (list) => list.slice(0, JSON_LIST_LIMIT);
  const diff = scan.diff;
  return {
    version: 1,
    baseline,
    counts: scan.counts,
    manifests: Object.keys(scan.manifestDependencies),
    lockfiles: scan.lockfiles,
    diff:
      diff === null
        ? null
        : {
            totals: Object.fromEntries(Object.entries(diff).map(([name, list]) => [name, list.length])),
            added: cap(diff.added),
            upgraded: cap(diff.upgraded),
            downgraded: cap(diff.downgraded),
            removed: cap(diff.removed),
            changed: cap(diff.changed),
            engines: cap(diff.engines),
          },
    candidates: { total: scan.candidates.length, items: cap(scan.candidates).map((item) => ({ ...item, detail: clean(item.detail.replaceAll("`", ""), 400) })) },
    lockfileSignals: {
      totals: { deprecated: scan.signals.deprecated.length, unpinned: scan.signals.unpinned.length, duplicateMajors: scan.signals.duplicateMajors.length },
      deprecated: cap(scan.signals.deprecated).map((item) => ({ ...item, message: clean(item.message, 400) })),
      unpinned: cap(scan.signals.unpinned),
      duplicateMajors: cap(scan.signals.duplicateMajors),
    },
    limitations: scan.limitations,
  };
}
