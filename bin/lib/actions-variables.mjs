// Actions variables on the central orchestrator repository (AC21-AC24). The writer accepts exactly three
// kinds of name: APP_CLIENT_ID and the four gh-aw defaults of the FinOps and observability guardrails (GH_AW_DEFAULT_OTLP_ENDPOINT,
// GH_AW_DEFAULT_MAX_AI_CREDITS, GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS, GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS), each an upsert
// (PATCH, then POST on 404), and SDLC_SYNC_STATE_<SLUG> (create only when GET answers 404; an existing state variable is never
// updated, overwritten or deleted, because S3 is the sole writer of existing state variables). No variable is ever deleted.

import { SdlcError } from "./errors.mjs";
import { splitSlug } from "./validators.mjs";
import { otlpEndpointProblem } from "../../src/lib/otlp-endpoint.mjs";
import { CANONICAL_FIELD, DIALECTS, LEGACY_FIELD } from "../../src/routing/sync-state.mjs";

export const APP_CLIENT_ID_VARIABLE = "APP_CLIENT_ID";
export const POLL_STATE_VAR_PREFIX = "SDLC_SYNC_STATE_";
export const MAX_VARIABLE_BYTES = 48 * 1024;
const MAX_INT64 = 9223372036854775807n;

/** The gh-aw repository variables that the manifest's `observability` and `budgets` blocks configure (gh-aw 1.2.2), by what they hold. */
export const OTLP_ENDPOINT_VARIABLE = "GH_AW_DEFAULT_OTLP_ENDPOINT";
export const MAX_AI_CREDITS_VARIABLE = "GH_AW_DEFAULT_MAX_AI_CREDITS";
export const MAX_DAILY_AI_CREDITS_VARIABLE = "GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS";
export const DETECTION_MAX_AI_CREDITS_VARIABLE = "GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS";
export const GH_AW_DEFAULT_VARIABLES = Object.freeze([OTLP_ENDPOINT_VARIABLE, MAX_AI_CREDITS_VARIABLE, MAX_DAILY_AI_CREDITS_VARIABLE, DETECTION_MAX_AI_CREDITS_VARIABLE]);

const SLUG = /^[A-Z0-9_]{1,64}$/;
const ACTIONS_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** SDLC_SYNC_STATE_<SLUG> for an edge's upstreamSlug. */
export const stateVariableName = (upstreamSlug) => `${POLL_STATE_VAR_PREFIX}${upstreamSlug}`;

/** True for SDLC_SYNC_STATE_<SLUG> with a valid slug. */
export function isStateVariable(name) {
  return typeof name === "string" && name.startsWith(POLL_STATE_VAR_PREFIX) && SLUG.test(name.slice(POLL_STATE_VAR_PREFIX.length));
}

/** True for the variables that are upserted: APP_CLIENT_ID and the four GH_AW_DEFAULT_* variables of the FinOps and observability guardrails. */
export const isUpsertedVariable = (name) => name === APP_CLIENT_ID_VARIABLE || GH_AW_DEFAULT_VARIABLES.includes(name);

/**
 * Refuses, before any request, a name outside the allowlist, a name that breaks the Actions naming rules and a value over 48 KB.
 * @throws {SdlcError}
 */
export function assertWritableVariable(name, value) {
  const allowed = isUpsertedVariable(name) || isStateVariable(name);
  if (!allowed) {
    throw new SdlcError(
      `refusing to write the variable '${name}': only ${APP_CLIENT_ID_VARIABLE}, ${GH_AW_DEFAULT_VARIABLES.join(", ")} and ${POLL_STATE_VAR_PREFIX}<SLUG> (a slug of [A-Z0-9_], 1 to 64 characters) are written. ` +
        "In particular no GH_AW_POLICY_ variable is ever set: GH_AW_POLICY_ALLOW_CREATE_PULL_REQUEST=\"false\" makes the safe-outputs server refuse to start for every workflow that creates pull requests.",
      { code: "variable-name" },
    );
  }
  if (!ACTIONS_NAME.test(name) || /^github_/i.test(name)) {
    throw new SdlcError(`the variable name '${name}' breaks the Actions naming rules (alphanumerics and underscores, no GITHUB_ prefix, no leading digit)`, { code: "variable-name" });
  }
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_VARIABLE_BYTES) {
    throw new SdlcError(`the value of '${name}' is not a string of at most 48 KB`, { code: "variable-value" });
  }
}

/**
 * The 14-field initial state of a new SDLC_SYNC_STATE_<SLUG> variable (SPEC-03 AC13 owns the shape; S5 seeds it). The fourth field is spelled as `dialect` says:
 * `legacy` (the default of every 0.x release: a variable that the previous release can still read, which a rollback needs) or `downstream`.
 * @param {"legacy" | "downstream"} [dialect]
 */
export function initialSyncState(baselineSha, nowIso, dialect = "legacy") {
  if (!DIALECTS.includes(dialect)) throw new SdlcError(`the state dialect ${JSON.stringify(dialect)} is not one of ${DIALECTS.join(", ")}`, { code: "state-variable" });
  return {
    etag: "",
    lastObservedHeadSha: baselineSha,
    lastMergedUpstreamSha: baselineSha,
    [dialect === "legacy" ? LEGACY_FIELD : CANONICAL_FIELD]: null,
    lastNoopHeadSha: null,
    dismissedTargetSha: null,
    failedTargetSha: null,
    failedAttempts: 0,
    blockedTargetSha: null,
    inFlightRunId: null,
    inFlightTargetSha: null,
    openPrTargetSha: null,
    openPrNumber: null,
    updatedAt: nowIso,
  };
}

const variablesPath = (repoSlug) => {
  const { owner, repo } = splitSlug(repoSlug);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables`;
};

function variablesFailure({ api, method, route, response, repo }) {
  const message = typeof response.json?.message === "string" ? ` (${response.json.message})` : "";
  return new SdlcError(
    `${method} ${route} answered ${response.status}${message}: writing Actions variables on ${repo} needs the 'Variables' repository permission (write); ` +
      `the token in use is a ${api.kind}. No later write was made.`,
    { code: "variables-failed" },
  );
}

/**
 * An upserted variable (APP_CLIENT_ID or a GH_AW_DEFAULT_* variable): PATCH the named variable first and POST to the collection only when PATCH answers 404.
 * Nothing is ever deleted: a variable that this run does not set is left as it is.
 * @param {{ api: object, repo: string }} context the API client and the central repository slug
 */
export async function upsertVariable(context, name, value) {
  if (!isUpsertedVariable(name)) {
    throw new SdlcError(`'${name}' is not a variable that is upserted: ${APP_CLIENT_ID_VARIABLE} or ${GH_AW_DEFAULT_VARIABLES.join(", ")}`, { code: "variable-name" });
  }
  assertWritableVariable(name, value);
  const { api, repo } = context;
  const base = variablesPath(repo);
  const patch = await api.request("PATCH", `${base}/${name}`, { body: { name, value } });
  if (patch.ok) return { name, outcome: "updated" };
  if (patch.status !== 404) throw variablesFailure({ api, method: "PATCH", route: `${base}/${name}`, response: patch, repo });
  const post = await api.request("POST", base, { body: { name, value } });
  if (post.ok) return { name, outcome: "created" };
  throw variablesFailure({ api, method: "POST", route: base, response: post, repo });
}

/** APP_CLIENT_ID: an upsert. */
export const upsertAppClientId = (context, value) => upsertVariable(context, APP_CLIENT_ID_VARIABLE, value);

/**
 * The compact AI-credit limit of a manifest (`5000`, `"5K"`, `"10M"`, `-1`, `"-1"`) as the canonical base-10 integer string that the gh-aw 1.2.2 runtime and its `gh aw env`
 * command read as a repository variable: a K is a thousand and an M a million, so `"5K"` is "5000" and `"10M"` is "10000000"; -1 stays "-1". Null for a value that is none.
 */
export function aiCreditVariableValue(limit) {
  if (typeof limit === "number") return Number.isSafeInteger(limit) && (limit >= 1 || limit === -1) ? String(limit) : null;
  const match = typeof limit === "string" ? /^(-1|[1-9][0-9]*)([kKmM])?$/.exec(limit) : null;
  if (match === null) return null;
  if (match[1] === "-1") return match[2] === undefined ? "-1" : null;
  const multiplier = match[2] === undefined ? 1n : /[kK]/.test(match[2]) ? 1000n : 1000000n;
  const value = BigInt(match[1]) * multiplier;
  return value <= MAX_INT64 ? String(value) : null;
}

/**
 * The gh-aw repository variables that the root `observability` and `budgets` blocks of a manifest configure, as { name, value } in a fixed order, and none for a block that
 * is not there. A limit of -1 is enforced through the compiled frontmatter alone and is not written for GH_AW_DEFAULT_MAX_AI_CREDITS and GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS:
 * the shell of gh-aw 1.2.2 reads a value that is not all digits as unset and falls back to its own default, so the variable would only mislead.
 * @param {{ observability?: { otlp?: { endpoint?: string } }, budgets?: object }} manifest
 * @throws {SdlcError} for a limit that no 64-bit integer holds: gh-aw reads these variables as 64-bit integers, so it would be refused there
 */
export function finopsVariablesOf(manifest) {
  const variables = [];
  const endpoint = manifest.observability?.otlp?.endpoint;
  if (typeof endpoint === "string") {
    const problem = otlpEndpointProblem(endpoint);
    if (problem !== null) throw new SdlcError(`observability.otlp.endpoint ${problem}`, { code: "variable-value" });
    variables.push({ name: OTLP_ENDPOINT_VARIABLE, value: endpoint });
  }
  const limits = [
    ["maxAiCredits", MAX_AI_CREDITS_VARIABLE, true],
    ["maxDailyAiCredits", MAX_DAILY_AI_CREDITS_VARIABLE, false],
    ["detectionMaxAiCredits", DETECTION_MAX_AI_CREDITS_VARIABLE, true],
  ];
  for (const [key, name, skipsUnlimited] of limits) {
    const limit = manifest.budgets?.[key];
    if (limit === undefined) continue;
    const value = aiCreditVariableValue(limit);
    if (value === null) throw new SdlcError(`budgets.${key} (${JSON.stringify(limit)}) cannot be written as the integer variable ${name}: it is not a number of credits that a 64-bit integer holds`, { code: "variable-value" });
    if (skipsUnlimited && value === "-1") continue;
    variables.push({ name, value });
  }
  return variables;
}

/**
 * SDLC_SYNC_STATE_<SLUG>: GET first; POST only on 404. A 200 leaves the variable untouched, a 409 on the POST is treated as
 * "exists" (never a fallback to PATCH), and any other status aborts without writing.
 * @returns {Promise<{ name: string, outcome: "created" | "exists" | "exists-conflict" }>}
 */
export async function createStateVariableIfMissing(context, name, value) {
  if (!isStateVariable(name)) {
    throw new SdlcError(`'${name}' is not a ${POLL_STATE_VAR_PREFIX}<SLUG> variable`, { code: "variable-name" });
  }
  assertWritableVariable(name, value);
  const { api, repo } = context;
  const base = variablesPath(repo);
  const existing = await api.request("GET", `${base}/${name}`);
  if (existing.status === 200) return { name, outcome: "exists" };
  if (existing.status !== 404) throw variablesFailure({ api, method: "GET", route: `${base}/${name}`, response: existing, repo });
  const post = await api.request("POST", base, { body: { name, value } });
  if (post.ok) return { name, outcome: "created" };
  if (post.status === 409) return { name, outcome: "exists-conflict" };
  throw variablesFailure({ api, method: "POST", route: base, response: post, repo });
}

/**
 * The generic entry point: validates the name and value first (so a refused write makes no request), then dispatches
 * by name: APP_CLIENT_ID and the GH_AW_DEFAULT_* variables are upserted, a state variable is created only when missing.
 */
export async function writeVariable(name, value, context) {
  assertWritableVariable(name, value);
  return isUpsertedVariable(name) ? upsertVariable(context, name, value) : createStateVariableIfMissing(context, name, value);
}
