// The zero-install fallback of the failure escalation (SPEC-07 AC12, AC13).
//
// The failure issue of a workflow is opened by a script of the factory, and the job that runs it first checks out the repository and installs the factory with `npm ci`.
// When one of those steps fails, the issue is the one thing that would have told a person, and it is not opened. The step that this module builds runs after them, only
// when something before it failed, and needs nothing but `gh` and `jq`, which the runner has: it reads the open issues that carry the label of the failure issues to the end
// of the list, compares them by their exact title, and updates the one that exists or opens one, so that the same failure of the same workflow never opens a second issue.
// The scripts are text of their own (./failure-fallback/*.sh) that this module assembles and the renderer puts into the workflow: the job has no installed package to read them from.
//
// What the step writes is the issue and nothing else. It does not set, create or delete a repository variable or a secret (the sync state is the business of the script that failed to
// run), and it never writes to the target repository: every request goes to the repository of the workflow, with the token of the job (issues: write).
import fs from "node:fs";

/** The label that the failure issues carry, the same as that of the scripts of the factory. */
export const FALLBACK_LABEL = "sdlc-gate-failure";
export const DRIFT_FALLBACK_STEP = "Escalate gate failure (zero-install fallback)";
export const CASCADE_FALLBACK_STEP = "Record cascade failure (zero-install fallback)";

const asset = (url) => fs.readFileSync(url, "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
const COMMON = asset(new URL("./failure-fallback/common.sh", import.meta.url));
const DRIFT_BODY = asset(new URL("./failure-fallback/drift-body.sh", import.meta.url));
const CASCADE_BODY = asset(new URL("./failure-fallback/cascade-body.sh", import.meta.url));
const WRITE = asset(new URL("./failure-fallback/write.sh", import.meta.url));

/**
 * What a cascade job adds before it reads the earlier issue: the `update-poll-state` script of the same run may have written the issue already (a failure that it reported itself fails
 * its step too), and its table names the run. A run that an issue already names is not recorded twice.
 */
const CASCADE_PRECHECK = '  case "$earlier" in *"${RUN_URL}"*) echo "this run is already recorded in issue #${number}"; exit 0 ;; esac';

/** The script of a fallback step: the shared lookup, the body of its kind and the write. The placeholders are the only text that changes. */
function assemble({ subjectVariable, precheck, body }) {
  const common = COMMON.replace("__SUBJECT__", subjectVariable).replace(/__PRECHECK__\n/, precheck === "" ? "" : `${precheck}\n`);
  return [common, body, WRITE].join("\n");
}

/** The script that records the failure of a drift or implementation workflow for its target repository (the environment: GH_TOKEN, WORKFLOW_ID, TARGET_REPO, CORRELATION_ID, RUN_URL). */
export const DRIFT_FALLBACK_SCRIPT = assemble({ subjectVariable: "TARGET_REPO", precheck: "", body: DRIFT_BODY });

/** The script that records the failure of a cascade workflow for its downstream repository (GH_TOKEN, WORKFLOW_ID, DOWNSTREAM_REPO, UPSTREAM_SHA, CORRELATION_ID, RUN_URL). */
export const CASCADE_FALLBACK_SCRIPT = assemble({ subjectVariable: "DOWNSTREAM_REPO", precheck: CASCADE_PRECHECK, body: CASCADE_BODY });

/**
 * The step that follows the step of the escalation script in the escalation job of a drift or implementation workflow, and runs when anything before it failed.
 * @param {Record<string, string>} env GH_TOKEN, WORKFLOW_ID, TARGET_REPO, CORRELATION_ID and RUN_URL, as the escalation step has them
 */
export const driftFallbackStep = (env) => ({ name: DRIFT_FALLBACK_STEP, if: "failure()", env: { ...env }, run: DRIFT_FALLBACK_SCRIPT });

/**
 * The step that ends each of the two custom jobs of a cascade workflow, and runs when anything before it failed, a dry run excepted.
 * @param {Record<string, string>} env GH_TOKEN, WORKFLOW_ID, DOWNSTREAM_REPO, UPSTREAM_SHA, CORRELATION_ID and RUN_URL
 */
export const cascadeFallbackStep = (env) => ({ name: CASCADE_FALLBACK_STEP, if: "failure() && inputs.dry_run != 'true'", env: { ...env }, run: CASCADE_FALLBACK_SCRIPT });
