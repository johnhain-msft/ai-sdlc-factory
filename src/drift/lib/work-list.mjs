// The work list of an upkeep strategy that is built from the checkout itself (SPEC-07 AC14, AC15): how a scanner puts its sections into `sources/changes.md`.
//
// The snapshot step of every drift workflow writes `sources/changes.md`: what changed in the watched sources since the last run. The scanners run after it and write the work list
// of their strategy to the same file, which is the file that the agent is told to start with. What the snapshot step wrote is kept, verbatim, between two markers at the end of the
// new file, so that a project that watches URLs loses nothing, and a second run of the scanner, which finds the markers, keeps that text instead of stacking its own output on top of it.

export const WATCHED_BEGIN = "<!-- watched-sources:begin -->";
export const WATCHED_END = "<!-- watched-sources:end -->";

export const DEPENDENCY_HEADING = "# Dependency and pattern modernization work list";
export const CODE_QUALITY_HEADING = "# Code quality and improvement work list";
const OWN_FILE = new RegExp(`^(?:${DEPENDENCY_HEADING}|${CODE_QUALITY_HEADING})\\n`);

/**
 * The text of the watched-source section that a scanner keeps. A file that a scanner wrote earlier (it begins with one of the two work-list headings) holds that text between its
 * markers; every other file is the snapshot step's own `changes.md`, and the whole of it is that text. The markers of an earlier output are looked for from the outside in (the first
 * begin marker, the last end marker), because the text between them comes from watched pages and could hold marker-like text of its own; the sections that the scanner wrote
 * before the begin marker never do, because every string that a scanner takes from the target is cleaned by `clean` first.
 * @param {string | null} existing the current content of sources/changes.md, or null when there is none
 */
export function preservedWatchedSection(existing) {
  if (existing === null) return "";
  const text = existing.replace(/\r\n/g, "\n");
  if (!OWN_FILE.test(text)) return text.trim();
  const begin = text.indexOf(WATCHED_BEGIN);
  const end = text.lastIndexOf(WATCHED_END);
  return begin === -1 || end === -1 || end < begin ? "" : text.slice(begin + WATCHED_BEGIN.length, end).trim();
}

/** The file: the heading, the sections of the scanner, and the watched-source section between its markers when there is one. */
export function composeWorkList({ heading, lines, watched }) {
  const out = [heading, "", ...lines];
  while (out.at(-1) === "") out.pop();
  if (watched !== "") out.push("", WATCHED_BEGIN, "", watched, "", WATCHED_END);
  return `${out.join("\n")}\n`;
}

/** At most `limit` of the items of a list, and how many were left out. */
export function bounded(items, limit) {
  return { shown: items.slice(0, limit), omitted: Math.max(0, items.length - limit) };
}

/**
 * A string that comes from the target (a dependency name or spec, a path, a line of code) made safe to print into the work list: control characters and line breaks become spaces,
 * the opener of an HTML comment is broken (the markers above are comments), the user-info of a URL is replaced (a spec can carry a token), and the length is bounded.
 */
export function clean(value, max = 160) {
  let text = String(value ?? "")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/<!--/g, "<!- -")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

/** `clean`, as a Markdown code span. */
export const code = (value, max = 160) => `\`${clean(value, max).replace(/`/g, "'")}\``;

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
