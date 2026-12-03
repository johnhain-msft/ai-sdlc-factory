// What a dependency spec says without a registry (SPEC-07 AC14): which version a range starts at, and what kind of spec it is.
//
// The dependency scan has no network, so it never learns what the newest release of a package is. It can read the spec that a manifest declares, which is
// enough to tell an upgrade from a downgrade between two runs and to see a spec that does not pin anything. The specs are those of npm (`^1.2.3`, `~1.2`, `>=1 <2`,
// `1.x`, `*`, `latest`, `git+https://...`, `workspace:*`, `npm:alias@1`) and of Python (`==1.2.3`, `~=1.2`, `>=1,<2`, `@ git+https://...`). Anything that is
// not one of those is `unknown` and is never guessed at.

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const VERSION = /^(?:[~^]=?|>=?|===?|=|v)?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:\.\d+)*(?:[-_.]?([0-9A-Za-z][0-9A-Za-z._-]*))?$/;
const PART = (value) => (value === undefined || /^[xX*]$/.test(value) ? 0 : Number(value));

/** The range of an `npm:<name>@<range>` alias; any other spec as it is. */
const unaliased = (text) => {
  if (!/^npm:/i.test(text)) return text;
  const at = text.indexOf("@", 5);
  return at === -1 ? "" : text.slice(at + 1);
};

/**
 * The lowest version that a spec allows: `^1.2.3` and `>=1.2.3 <2` are 1.2.3, `1.x` is 1.0.0, and a spec that has no lower bound (an upper bound only, a tag, a URL, a path) has none.
 * Only the first alternative of a `||` range is read.
 * @returns {{ major: number, minor: number, patch: number, pre: string } | null}
 */
export function lowerBound(spec) {
  const text = unaliased(String(spec ?? "").trim());
  if (!["range", "open-ended"].includes(kindOfSpec(text))) return null;
  const first = text.replace(/([<>=~^!]+)\s+/g, "$1").split("||")[0].trim();
  for (const token of first.split(/[\s,]+/)) {
    if (token === "" || /^(?:<|!=)/.test(token)) continue;
    const match = VERSION.exec(token.replace(/\+.*$/, ""));
    if (match !== null) return { major: Number(match[1]), minor: PART(match[2]), patch: PART(match[3]), pre: match[4] ?? "" };
  }
  return null;
}

/** Orders two versions as `lowerBound` returns them: by major, minor and patch, and a pre-release before the release that it precedes. */
export function compareVersions(a, b) {
  const order = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (order !== 0) return order < 0 ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === "") return 1;
  if (b.pre === "") return -1;
  return compare(a.pre, b.pre);
}

export const versionText = (version) => `${version.major}.${version.minor}.${version.patch}${version.pre === "" ? "" : `-${version.pre}`}`;

const GIT = /^@?\s*(?:git(?:\+[a-z]+)?:|git@|github:|gitlab:|bitbucket:|gist:)/i;
const SHORTHAND = /^@?\s*[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.*)?$/;

/**
 * What a spec is:
 *  - `workspace`: a package of the same workspace; `path`: a directory or file; `git`: a repository (also `owner/repo`); `url`: any other http(s) URL, a tarball;
 *  - `floating`: it pins nothing (`*`, `x`, `latest`, a dist-tag, or no spec at all);
 *  - `open-ended`: it has a lower bound and no upper one (`>=1.2`);
 *  - `range`: everything that names a version, bounded or exact; `unknown`: the rest.
 */
export function kindOfSpec(spec) {
  const text = String(spec ?? "").trim();
  if (/^workspace:/i.test(text)) return "workspace";
  if (/^(?:file|link|portal):/i.test(text) || /^@?\s*(?:\.{1,2}[/\\]|[/\\]|~\/)/.test(text)) return "path";
  if (GIT.test(text) || SHORTHAND.test(text)) return "git";
  if (/^@?\s*https?:\/\//i.test(text)) return "url";
  if (/^npm:/i.test(text)) return unaliased(text) === "" ? "floating" : kindOfSpec(unaliased(text));
  if (text === "" || /^(?:\*|[xX]|latest|next)$/.test(text)) return "floating";
  if (/^(?:[~^<>=!]|v?\d|[xX*]\.)/.test(text)) return openEnded(text) ? "open-ended" : "range";
  if (/^[A-Za-z][A-Za-z0-9._-]*$/.test(text)) return "floating";
  return "unknown";
}

/** True when one alternative of the range has a lower bound and nothing that bounds it above. */
function openEnded(text) {
  const normalized = text.replace(/([<>=~^!]+)\s+/g, "$1");
  return normalized.split("||").some((alternative) => {
    const tokens = alternative.trim().split(/[\s,]+/).filter(Boolean);
    const lower = tokens.some((token) => token.startsWith(">"));
    const bounded = tokens.some((token) => token.startsWith("<") || /^(?:\^|~|===?|=)/.test(token) || /^v?\d/.test(token) || /[xX*]/.test(token));
    return lower && !bounded;
  });
}

/** True for a git spec that names a commit (a 40 or 64 hex character fragment or revision): a tag or a branch can move, a commit cannot. */
export function pinnedToCommit(spec) {
  return /[#@][0-9a-f]{40}(?:[0-9a-f]{24})?\s*$/i.test(String(spec ?? "").trim());
}
