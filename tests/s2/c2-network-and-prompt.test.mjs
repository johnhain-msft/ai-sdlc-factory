// AC3: contract C2 request, derived configuration. The literal hostnames of knowledgeSources.watchUrls and of citedPages.hosts are in
// network.allowed (no wildcard), the prompt body carries the instruction text and the upkeepStrategy value, the frontmatter has exactly the
// twelve keys, and pre-agent-steps holds the factory install followed by exactly the five S2 steps in order (AC41), the scanner of the project's
// upkeep strategy between the snapshot and the upload of the watch index when the strategy has one (SPEC-07 AC16), then the dependencies of the
// target only for a project whose agentSandbox asks for it.
import assert from "node:assert/strict";
import test from "node:test";
import { PRESERVE_SDK_NPM_CI } from "../../src/reconcile.mjs";
import { STRATEGY_SCANNERS } from "../../src/lib/upkeep-strategies.mjs";
import { abs, customJobsOf, DRIFT_KEYS, driftPreset, driftWorkflow, factoryScriptPath, implementWorkflow, presetManifest, readText, renderedVerifyCommands, WORKFLOWS } from "./helpers/fixtures.mjs";

const TWELVE_KEYS = ["checkout", "concurrency", "engine", "jobs", "mcp-servers", "network", "on", "permissions", "post-steps", "pre-agent-steps", "safe-outputs", "tools"];
const hostnamesOf = (project) => [
  ...project.driftAudit.knowledgeSources.watchUrls.map((entry) => new URL(entry.url).hostname),
  ...(project.driftAudit.knowledgeSources.citedPages?.hosts ?? []),
];

for (const key of DRIFT_KEYS) {
  test(`AC3: drift-${key}.md allows every watched and cited hostname and no wildcard`, () => {
    const { frontmatter } = driftWorkflow(key);
    const project = driftPreset(key);
    const allowed = frontmatter.network.allowed;
    for (const host of hostnamesOf(project)) assert.ok(allowed.includes(host), `${host} is in network.allowed`);
    assert.deepEqual([...allowed].sort(), [...new Set(hostnamesOf(project))].sort(), "network.allowed holds exactly the watched and cited hostnames");
    for (const entry of allowed) assert.equal(entry.includes("*"), false, `${entry} has no wildcard`);
  });

  test(`AC3: the prompt body of drift-${key}.md carries the instruction text and the upkeepStrategy value`, () => {
    const { body } = driftWorkflow(key);
    const audit = driftPreset(key).driftAudit;
    assert.ok(body.includes(audit.instructions.trim()), "the inline instructions");
    assert.ok(body.includes(readText(abs(audit.instructionsFile)).replace(/\s+$/, "")), "the text of the instructions file, unmodified");
    assert.ok(body.includes(`## Upkeep strategy: ${audit.upkeepStrategy}`), "the upkeepStrategy value");
    for (const entry of audit.knowledgeSources.watchUrls) assert.ok(body.includes(entry.url), `the prompt lists ${entry.url}`);
    for (const pattern of audit.knowledgeSources.packageManifests) assert.ok(body.includes(`\`${pattern}\``), `the prompt lists the pattern ${pattern}`);
  });

  test(`AC3: drift-${key}.md has exactly the twelve top-level keys and the five S2 pre-agent-steps in order, the scanner of its strategy before the upload when it has one, and after them the dependency install only when its project asks for it`, () => {
    const { frontmatter } = driftWorkflow(key);
    assert.deepEqual(Object.keys(frontmatter).sort(), TWELVE_KEYS);
    const [factoryToken, factoryInstall, ...steps] = frontmatter["pre-agent-steps"];
    assert.equal(factoryToken.id, "factory_token", "the private factory's token is minted first");
    assert.equal(factoryToken.uses, "actions/create-github-app-token@v2");
    assert.equal(factoryToken.with["permission-contents"], "read");
    assert.equal(factoryInstall.name, "Install the factory");
    assert.equal(factoryInstall.run, PRESERVE_SDK_NPM_CI);
    assert.equal(factoryInstall.env.GIT_TERMINAL_PROMPT, "0");
    const project = driftPreset(key);
    const installs = project.driftAudit.agentSandbox?.installDependencies === true;
    const scanner = STRATEGY_SCANNERS[project.driftAudit.upkeepStrategy];
    assert.equal(steps.length, 5 + (scanner ? 1 : 0) + (installs ? 1 : 0), "the five S2 steps, the scanner of the strategy when it has one, and the install when the project asks for it");
    assert.ok(steps[0].run.startsWith(`node "${factoryScriptPath("drift", "prepare-run.mjs")}"`), steps[0].run);
    assert.ok(steps[0].run.includes(` --upkeep-strategy ${project.driftAudit.upkeepStrategy}`), "the run context records the strategy of the project (SPEC-07 AC16)");
    assert.ok(steps[1].run.startsWith(`node "${factoryScriptPath("drift", "dedupe-open-prs.mjs")}"`), steps[1].run);
    assert.ok(steps[2].run.startsWith(`node "${factoryScriptPath("drift", "previous-watch-index.mjs")}"`), steps[2].run);
    assert.ok(steps[3].run.startsWith(`node "${factoryScriptPath("snapshot-watch-sources.mjs")}"`), steps[3].run);
    assert.ok(steps[3].run.includes(" --previous /tmp/gh-aw/agent/previous"), "the snapshot compares with the index that the step before it fetched");
    let upload = 4;
    if (scanner) {
      assert.equal(steps[4].name, scanner.step, "the scanner runs right after the snapshot and before the upload of the watch index");
      assert.ok(steps[4].run.startsWith(`node "${factoryScriptPath(...scanner.script.slice("src/".length).split("/"))}" --out /tmp/gh-aw/agent --checkout ${project.repo.split("/")[1]}`), steps[4].run);
      assert.equal(steps[4].run.includes(" --previous /tmp/gh-aw/agent/previous"), scanner.previous, "only the dependency scan compares with the previous run");
      upload = 5;
    }
    assert.deepEqual([steps[upload].uses, steps[upload].if, steps[upload].with.name], ["actions/upload-artifact@v4", "inputs.dry_run != true", `sdlc-watch-index-${key}`], "the index of a run that is not a dry run is kept for the next one");
    assert.equal(steps.filter((step) => String(step.run).includes("snapshot-watch-sources.mjs")).length, 1, "one snapshot invocation covers every watchUrls, packageManifests and citedPages entry");
    if (installs) {
      assert.deepEqual(steps[upload + 1], { name: "Install target checkout dependencies for in-sandbox validation", "working-directory": project.repo.split("/")[1], run: "npm ci --ignore-scripts" });
    }
    assert.deepEqual(Object.keys(customJobsOf(frontmatter.jobs)), ["escalate_failure", "implement_report"], "jobs holds only escalate_failure and implement_report besides the built-in guards");
    const start = frontmatter.jobs.implement_report;
    assert.deepEqual([start.needs, start.if, start.permissions], [["safe_outputs"], "needs.safe_outputs.result == 'success' && needs.safe_outputs.outputs.created_issue_number != '' && inputs.dry_run != true", { actions: "write" }], "AC46: it starts after a report was filed, with the right to dispatch and no other");
    assert.equal(start.steps.length, 1);
    assert.equal(start.steps[0].env.WORKFLOW_FILE, `implement-${key}.lock.yml`, "AC46: it starts the implementation workflow of the same project");
    assert.equal(start.steps[0].env.REPORT_ISSUE, "${{ needs.safe_outputs.outputs.created_issue_number }}", "AC46: with the number of the report that this run filed");
    assert.match(start.steps[0].run, /^gh workflow run "\$WORKFLOW_FILE" --repo "\$GITHUB_REPOSITORY" --ref "\$GITHUB_REF_NAME" -f report_issue="\$REPORT_ISSUE" -f correlation_id="\$CORRELATION_ID"$/);
  });

  test(`AC3: post-steps of drift-${key}.md are the project's verifyCommands in order`, () => {
    const { frontmatter } = driftWorkflow(key);
    assert.deepEqual(frontmatter["post-steps"].map((step) => step.run), renderedVerifyCommands(key));
  });

  test(`AC42, AC44: the prompt of drift-${key}.md makes changes.md the work list and asks for a drift report of what someone has to act on, and for none when nothing is`, () => {
    const { body } = driftWorkflow(key);
    assert.match(body, /## What changed since the last run\n\nStart with `\/tmp\/gh-aw\/agent\/sources\/changes\.md`\./);
    assert.match(body, /That list is your work list, and every item of it gets a decision\./);
    assert.match(
      body,
      /When a source's first page lists none of the entries that the baseline knew, the snapshot step has read its older pages until one does, up to a limit; a source that still does not reach the baseline is listed under `## Possible gaps` with the period that neither run saw\. Open the older pages of that source for that period yourself, decide those entries as well, and name the gap under `## Limitations` when you cannot\./,
      "a possible gap is work too, never a silent hole in the list",
    );
    assert.match(body, /- `## Limitations`: the sources that could not be fetched, the possible gaps that you could not close and the checks that could not run\./);
    assert.match(body, /A long list is no reason to skip items: decide each one\./);
    assert.match(body, /An item that does not concern this repository is not relevant: count it, but do not list it in the report\./, "the report lists no item that is not relevant");
    assert.equal(/needs one line that says why/.test(body), false, "and no longer asks for a line for each of them");
    assert.match(
      body,
      /read an entry or a page with `curl --fail --silent --show-error --location <url>` whenever its excerpt is not enough to decide, piped into `grep` or `head` when the page is long: `curl` reaches the hosts of the watched URLs and of the cited pages and no other, there is no `web_fetch` tool, and the shell has no `wget` or `gh` and refuses a redirection or a heredoc\./,
      "behind the API proxy there is no web_fetch tool, so the prompt names the one that works",
    );
    assert.match(body, /## Drift report\n\nFile a drift report when at least one item of the work list is recommended, could not be confirmed or is left for a human, or when this run has a limitation that a human has to know about: a source that could not be fetched, or a possible gap that you could not close\. File it with exactly one `create_issue` call;/, "a failed source or an open gap is never dropped in silence (AC11, AC42), and neither is an item that only a human can decide");
    assert.ok(body.includes(`a run of the workflow \`implement-${key}\` researches every item under \`## Recommended\` and \`## Could not confirm\` again and opens one pull request that closes the report`), "the agent knows that the report starts its implementation (AC46)");
    assert.match(body, /When there is nothing of that kind \(every item is not relevant or applied by your pull request, every source was fetched and every gap closed\), file no report: call `noop` with one line that says how many items you triaged and which baseline you compared with\. Your pull request lists the items that it applies; the report does not list them again\./);
    assert.ok(body.includes(`Title it \`Drift report: ${key} YYYY-MM-DD\``));
    const sections = ["## Summary", "## Recommended", "## Could not confirm", "## For a human", "## Limitations"].map((section) => body.indexOf(`- \`${section}\``));
    assert.equal(body.includes("## Applied"), false, "an applied item is in the pull request, so a report never waits on it");
    assert.ok(sections.every((at) => at > 0), "every section is described");
    assert.deepEqual([...sections].sort((a, b) => a - b), sections, "in this order");
    assert.match(body, /one line that counts the items that you triaged as not relevant \(never list them\)/);
    assert.match(body, /- `## Recommended`: a task list \(`- \[ \] `\)/);
    assert.match(body, /- `## Could not confirm`: a task list \(`- \[ \] `\)/);
    assert.match(body, /Each item says what to change, names the files that it concerns and links its source\./, "an item stands on its own, because the implementation run starts from the report alone");
    for (const gone of ["## Watched-source changes", "## Recommendations"]) assert.equal(body.includes(`- \`${gone}\``), false, `${gone} is gone`);
    // none of the preset's drift projects sets a changePolicy, so each of them has the default: what to add and what is a judgement call is for a human, and is not recommended
    assert.match(body, /Source-backed additions \(content that the sources announce and this repository does not cover yet\) and judgement calls are not applied, and are never listed under `## Recommended`: list them under `## For a human`/, "an addition is not recommended where the implementation would leave it alone");
    assert.match(body, /- `## For a human`: a list of source-backed additions and judgement calls left for a human reviewer, each with what the source announces, the files that it concerns and its source\./);
    assert.doesNotMatch(body, /- `## Recommended`: [^\n]*(?:addition|judgement)/, "so ## Recommended holds corrections only");
    assert.match(body, /In a dry run call neither: `\/tmp\/gh-aw\/agent\/dry-run-proposal\.json` exists already with `null` under `proposal` and `report`; replace the `null` of `report` with the report that you would have filed/);
    assert.match(body, /`report` with the report that you would have filed, `\{ "title": \.\.\., "body": \.\.\. \}`, using the edit tool: the shell of this workflow refuses a redirection or a heredoc\. Leave it `null` when you would have filed none\./, "the dry run names the tool that can write the file");
    assert.ok(
      body.includes(`When the registration instructions above define a report of their own (such as ${presetManifest().prompts.reportExamples.map((file) => `\`${file}\``).join(" or ")}), write that report as they say on every run, a dry run and a run that changes nothing included, because the checks that run after you look for it;`),
      "a project's own report is written on every run, so that its validator finds it",
    );
    assert.match(body, /the body of the issue is that report followed by the sections below other than `## Summary`\./);
    const order = ["## Watched sources", "## What changed since the last run", "## Drift report", "## Operating rules"].map((heading) => body.indexOf(heading));
    assert.deepEqual([...order].sort((a, b) => a - b), order, "the sections come in this order");
    const cited = driftPreset(key).driftAudit.knowledgeSources.citedPages;
    assert.equal(body.includes("/tmp/gh-aw/agent/sources/cited/"), Boolean(cited), "the cited pages are described where they are snapshotted, and only there");
    if (cited) for (const value of [...cited.include, ...cited.hosts]) assert.ok(body.includes(`\`${value}\``), value);
  });
}

test("AC3: no network.allowed entry of any drift workflow contains a wildcard", () => {
  for (const key of DRIFT_KEYS) for (const entry of driftWorkflow(key).frontmatter.network.allowed) assert.doesNotMatch(entry, /\*/, `${key}: ${entry}`);
});

test("AC13: the prompt of every drift and implementation workflow names the shell allowlist that its lock compiles, and routes file work to the built-in tools", () => {
  // a live run: the agent inspected through loops and pipelines with python3, xargs, tr and cp, Copilot refused each call (it runs with
  // --no-ask-user), and the repeated refusals ended the run before it published anything. The list that counts is the one that the lock passes to
  // Copilot (--allow-tool shell(...)), to which gh-aw adds commands of its own: a gh-aw that changes them fails this test
  for (const key of DRIFT_KEYS) {
    for (const [kind, { frontmatter, body }] of [["drift", driftWorkflow(key)], ["implement", implementWorkflow(key)]]) {
      const listed = /The shell runs only these commands: ((?:`[^`]+`(?:, )?)+)\./.exec(body)?.[1];
      assert.ok(listed, `${kind}-${key}: the prompt names the allowlist`);
      const servers = new Set(["github", "safeoutputs", ...Object.keys(frontmatter["mcp-servers"] ?? {})]);
      const compiled = [...new Set([...readText(abs(WORKFLOWS, `${kind}-${key}.lock.yml`)).matchAll(/^\s*# --allow-tool shell\(([^)]+)\)\s*$/gm)].map((match) => match[1].split(/[ :]/)[0]).filter((word) => !servers.has(word)))].sort();
      assert.deepEqual([...listed.matchAll(/`([^`]+)`/g)].map((match) => match[1]), compiled, `${kind}-${key}: exactly the commands that the lock allows`);
      assert.ok(
        body.includes(
          'Every command of a pipeline or a loop must be one of them, and a command substitution inside a quoted string, such as `echo "$(grep ...)"`, has been refused even when every command in it is on the list. Do not retry a refused call or a variant of it: repeated refusals end the run before anything is published. Read, list and search files with the built-in `view`, `glob` and `grep` tools, and write them with the edit tool.',
        ),
        `${kind}-${key}`,
      );
    }
  }
});
