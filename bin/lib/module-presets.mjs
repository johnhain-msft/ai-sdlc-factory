// The Module Preset Protocol: a module repository ships a data-only marker file at its root (.sdlc-module.yaml or .sdlc-module.json) that says how sdlc-onboard
// onboards it, so that a new kind of module needs no engine code change. The protocol keeps the promise of bin/lib/inspect-repo.mjs (AC45): the marker is read through
// the reader of the inspection (GET requests, or read-only file reads), is only ever parsed as data and validated against schemas/sdlc-module.schema.json, and nothing
// of the target is written or run. A module CLI that writes or checks the marker (`aiam sdlc-preset`, `cloud-publish sdlc-preset`) stays a human-run tool.
//
// A marker that cannot be used (unreadable, not YAML or JSON, not a mapping, not valid against the schema, or holding the expression opener of GitHub Actions) is never
// an exception: it is a warning that names the file, and the repository is onboarded as if it had none, which for an aiam repository means as before.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import YAML from "yaml";

/** The marker files, in the order in which they are looked for: the first one that the repository holds is the marker. */
export const MODULE_MARKER_FILES = Object.freeze([".sdlc-module.yaml", ".sdlc-module.json"]);
export const MODULE_SCHEMA_VERSION = "sdlc-module/v1";

const SCHEMA_FILE = fileURLToPath(new URL("../../schemas/sdlc-module.schema.json", import.meta.url));
const MAX_REPORTED_ERRORS = 5;
const EXPRESSION_OPENER = "${{";

let compiled = null;
function moduleValidator() {
  if (compiled === null) {
    const schema = JSON.parse(fs.readFileSync(SCHEMA_FILE, "utf8"));
    compiled = new Ajv({ allErrors: true, strict: true }).compile(schema);
  }
  return compiled;
}

const isMapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** One line for each error of the schema: where it is and what is wrong, never the value (a marker may hold what must not be echoed). */
function describeError(error) {
  const where = error.instancePath === "" ? "/" : error.instancePath;
  if (error.keyword === "additionalProperties") return `${where === "/" ? "" : where}/${error.params.additionalProperty}: unknown key`;
  if (error.keyword === "required") return `${where === "/" ? "" : where}/${error.params.missingProperty}: required`;
  return `${where}: ${error.message}`;
}

/** True when a string of the document, a key included, holds the opener of a GitHub Actions expression. */
function holdsExpressionOpener(value) {
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (item.includes(EXPRESSION_OPENER)) return true;
    } else if (item !== null && typeof item === "object") {
      if (!Array.isArray(item) && Object.keys(item).some((key) => key.includes(EXPRESSION_OPENER))) return true;
      for (const child of Array.isArray(item) ? item : Object.values(item)) pending.push(child);
    }
  }
  return false;
}

/** @returns {{ valid: boolean, errors: string[] }} whether `value` is a module marker, and the problems when it is not */
export function validateModulePreset(value) {
  const validate = moduleValidator();
  if (validate(value)) return { valid: true, errors: [] };
  return { valid: false, errors: [...new Set((validate.errors ?? []).map(describeError))] };
}

/** The marker as data: the text of `file` parsed as YAML or JSON by its extension; null when it is not a mapping or cannot be parsed. */
function parseMarker(file, text) {
  let value;
  try {
    value = file.endsWith(".json") ? JSON.parse(text) : YAML.parse(text, { maxAliasCount: 100, logLevel: "error" });
  } catch {
    return { problem: file.endsWith(".json") ? "is not valid JSON" : "is not valid YAML" };
  }
  return isMapping(value) ? { value } : { problem: `is not a ${file.endsWith(".json") ? "JSON object" : "YAML mapping"}` };
}

/**
 * The module marker of the repository behind `reader`, as plain data, or null when the repository has none or its marker is not usable (the reason is then a
 * warning, never an exception). Only the file list is consulted before a file is read, and only the first of MODULE_MARKER_FILES that the list holds is read.
 * @param {{ read(path: string): Promise<string|null> }} reader
 * @param {readonly string[]} files the file list of the repository
 * @param {string[]} warnings the warnings of the inspection, which receives one line for each problem
 * @returns {Promise<object|null>}
 */
export async function readModulePreset(reader, files, warnings) {
  const present = MODULE_MARKER_FILES.filter((file) => files.includes(file));
  if (present.length === 0) return null;
  const [file, ...ignored] = present;
  for (const other of ignored) warnings.push(`${other} is ignored because ${file} exists: a repository has one module marker`);
  let text;
  try {
    text = await reader.read(file);
  } catch {
    text = null;
  }
  if (typeof text !== "string") {
    warnings.push(`${file} could not be read; it is ignored`);
    return null;
  }
  const parsed = parseMarker(file, text.replace(/^\uFEFF/, ""));
  if (parsed.value === undefined) {
    warnings.push(`${file} ${parsed.problem}; it is ignored`);
    return null;
  }
  if (holdsExpressionOpener(parsed.value)) {
    warnings.push(`${file} holds the GitHub Actions expression opener "${EXPRESSION_OPENER}", which no marker may hold; it is ignored`);
    return null;
  }
  const verdict = validateModulePreset(parsed.value);
  if (!verdict.valid) {
    const shown = verdict.errors.slice(0, MAX_REPORTED_ERRORS).join("; ");
    const more = verdict.errors.length > MAX_REPORTED_ERRORS ? `; and ${verdict.errors.length - MAX_REPORTED_ERRORS} more` : "";
    warnings.push(`${file} is not a valid module marker (${shown}${more}); it is ignored`);
    return null;
  }
  return parsed.value;
}

/** The preset that onboarding applies to the project of the repository: the first entry of the marker's projects, or null. */
export const projectPresetOf = (modulePreset) => modulePreset?.projects?.[0] ?? null;

/**
 * The entry of the marker's dependencyEdges that describes the edge from `upstreamRepo`: the one that names it (without regard to case, as GitHub compares repository
 * names), else the first entry when that one names no upstream. `refused` lists the upstreams that the marker names when it names others and none of them is `upstreamRepo`:
 * an edge from any other repository is not the one that the module describes, so it is not synthesized from the marker.
 * @returns {{ preset: object|null, refused: string[]|null }}
 */
export function edgePresetFor(modulePreset, upstreamRepo) {
  const edges = modulePreset?.dependencyEdges ?? [];
  if (edges.length === 0) return { preset: null, refused: null };
  const wanted = String(upstreamRepo).toLowerCase();
  const named = edges.find((edge) => typeof edge.upstreamRepo === "string" && edge.upstreamRepo.toLowerCase() === wanted);
  if (named !== undefined) return { preset: named, refused: null };
  if (edges[0].upstreamRepo === undefined) return { preset: edges[0], refused: null };
  return { preset: null, refused: [...new Set(edges.map((edge) => edge.upstreamRepo).filter((name) => typeof name === "string"))] };
}
