// The zero-install fallback of the failure escalation (SPEC-07 AC12, AC13).
//
// The failure issue of a workflow is opened by a script of the factory, and the job that runs it first checks out the repository and installs the factory with `npm ci`.
// When one of those steps fails, the issue is the one thing that would have told a person, and it is not opened. The step that this module builds runs after them, only
// when something before it failed, and needs nothing but `gh` and `jq`, which the runner has: it reads the open issues that carry the label of the failure issues to the end
// of the list, compares them by their exact title, and updates the one that exists or opens one, so that the same failure of the same workflow never opens a second issue.
// The scripts are text of their own (./failure-fallback/*.sh) that this module assembles and the renderer puts into the workflow: the job has no installed package to read them from.
//
// The issue is shared with that script, and the two do not write it alike. The drift and the implementation scripts rewrite one body, which the step writes in the same form. The
// script of a cascade writes the body of the issue that it opens and records every later failure of it by a comment, never touching the body again; the step of a cascade job
// therefore reads the comments as well as the body to see whether the script recorded the run, and adds a comment of its own, as the script does, to an issue whose body it did not
// write or that something else has been written to since (the count that it keeps in a body it wrote is then no longer the count of the issue).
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
 * What a cascade job adds before it reads the earlier issue: the script of the factory that ran in the same job may have recorded the failure of this run already (a failure that it
 * reported itself fails its step too), and it does so in the body of the issue that it opens, and in a comment of an issue that exists. A run that the issue names in either place is
 * not recorded twice, and a run is named by its whole number (the run 2001 is not the run 20011). The comments are read to their end, a hundred to a page.
 */
const CASCADE_PRECHECK = asset(new URL("./failure-fallback/cascade-precheck.sh", import.meta.url));

/**
 * What a cascade job does with an issue that exists and whose body is not this step's to edit: the script of the factory wrote it (it holds no count of earlier failures), or the issue
 * has a comment (the script's, or a person's), so that the count in a body that this step wrote would no longer be the count of the issue. The script records a later failure by a
 * comment and leaves the body alone, so the step does the same. It edits the body only of an issue that it opened itself and that nothing else has been written to since, which holds
 * the count and the history that it keeps there (the drift and the implementation workflows have no such step: their script and their step write the same body).
 */
const CASCADE_COMMENT = asset(new URL("./failure-fallback/cascade-comment.sh", import.meta.url));

/** The script of a fallback step: the shared lookup, the body of its kind and the write. The placeholders are the only text that changes. */
function assemble({ subjectVariable, precheck, body }) {
  // replacer functions: the text holds `$`, which a replacement string would read as a pattern
  const common = COMMON.replace("__SUBJECT__", () => subjectVariable).replace(/__PRECHECK__\n/, () => (precheck === "" ? "" : `${precheck}\n`));
  return [common, body, WRITE].join("\n");
}

/** The script that records the failure of a drift or implementation workflow for its target repository (the environment: GH_TOKEN, WORKFLOW_ID, TARGET_REPO, CORRELATION_ID, RUN_URL). */
export const DRIFT_FALLBACK_SCRIPT = assemble({ subjectVariable: "TARGET_REPO", precheck: "", body: DRIFT_BODY });

/** The script that records the failure of a cascade workflow for its downstream repository (GH_TOKEN, WORKFLOW_ID, DOWNSTREAM_REPO, UPSTREAM_SHA, CORRELATION_ID, RUN_URL). */
export const CASCADE_FALLBACK_SCRIPT = assemble({ subjectVariable: "DOWNSTREAM_REPO", precheck: CASCADE_PRECHECK, body: [CASCADE_BODY, CASCADE_COMMENT].join("\n") });

/**
 * The step that follows the step of the escalation script in the escalation job of a drift or implementation workflow, and runs when anything before it failed.
 * @param {Record<string, string>} env GH_TOKEN, WORKFLOW_ID, TARGET_REPO, CORRELATION_ID, RUN_URL and PUBLICATION_ERROR, as the escalation step has them
 */
export const driftFallbackStep = (env) => ({ name: DRIFT_FALLBACK_STEP, if: "failure()", env: { ...env }, run: DRIFT_FALLBACK_SCRIPT });

/**
 * The step that ends each of the two custom jobs of a cascade workflow, and runs when anything before it failed, a dry run excepted.
 * @param {Record<string, string>} env GH_TOKEN, WORKFLOW_ID, DOWNSTREAM_REPO, UPSTREAM_SHA, CORRELATION_ID and RUN_URL
 */
export const cascadeFallbackStep = (env) => ({ name: CASCADE_FALLBACK_STEP, if: "failure() && inputs.dry_run != 'true'", env: { ...env }, run: CASCADE_FALLBACK_SCRIPT });
