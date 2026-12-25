---
on:
  schedule:
    - cron: 15 9 * * 2
  workflow_dispatch:
    inputs:
      target_repo:
        description: "Optional guard: must be empty or equal the configured target repository"
        type: string
      correlation_id:
        description: Correlation id recorded in run context and failure issues
        type: string
      extra_instructions:
        description: Extra instructions appended after the registration instructions
        type: string
      dry_run:
        description: When true, create no branch, pull request or issue
        type: boolean
        default: false
  bots:
    - example-orchestrator[bot]
concurrency:
  group: sdlc-drift-docs-site
  cancel-in-progress: false
permissions:
  actions: read
  contents: read
  issues: read
  pull-requests: read
network:
  allowed:
    - changelog.example.org
    - docs.example.net
checkout:
  - repository: example-org/docs-site
    path: docs-site
    current: true
    github-app:
      client-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      repositories:
        - docs-site
mcp-servers:
  context-lookup:
    args:
      - -y
      - "@example-org/context-mcp@latest"
    command: npx
  docs-search:
    type: http
    url: https://mcp.example.org/docs
pre-agent-steps:
  - name: Mint the factory read token
    id: factory_token
    uses: actions/create-github-app-token@v2
    with:
      app-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      owner: example-org
      repositories: ai-sdlc-factory
      permission-contents: read
  - name: Install the factory
    env:
      GIT_TERMINAL_PROMPT: "0"
      GIT_CONFIG_COUNT: "3"
      GIT_CONFIG_KEY_0: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
      GIT_CONFIG_VALUE_0: ssh://git@github.com/example-org/ai-sdlc-factory
      GIT_CONFIG_KEY_1: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
      GIT_CONFIG_VALUE_1: git@github.com:example-org/ai-sdlc-factory
      GIT_CONFIG_KEY_2: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
      GIT_CONFIG_VALUE_2: https://github.com/example-org/ai-sdlc-factory
    run: |-
      set -euo pipefail
      sdk_stash=""
      trap 'if [ -n "$sdk_stash" ]; then rm -rf "$sdk_stash"; fi' EXIT
      if [ -d node_modules ]; then
        sdk_stash="$(mktemp -d "${RUNNER_TEMP:-/tmp}/gh-aw-sdk-XXXXXX")"
        mv node_modules "$sdk_stash/node_modules"
      fi
      npm ci --ignore-scripts
      if [ -n "$sdk_stash" ] && [ -d "$sdk_stash/node_modules" ]; then
        node --input-type=module -e 'import fs from "node:fs"; import path from "node:path"; const [src, dst] = process.argv.slice(1); const has = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } }; const move = (a, b) => { try { fs.renameSync(a, b); } catch (e) { if (e.code !== "EXDEV") throw e; fs.cpSync(a, b, { recursive: true, verbatimSymlinks: true }); } }; fs.mkdirSync(dst, { recursive: true }); for (const e of fs.readdirSync(src)) { const s = path.join(src, e), d = path.join(dst, e); if (e.startsWith("@") || e === ".bin") { fs.mkdirSync(d, { recursive: true }); for (const c of fs.readdirSync(s)) { const sc = path.join(s, c), dc = path.join(d, c); if (!has(dc)) move(sc, dc); } } else if (!has(d)) { move(s, d); } }' "$sdk_stash/node_modules" node_modules
      fi
  - name: Prepare run context
    env:
      CONFIGURED_TARGET_REPO: example-org/docs-site
      TARGET_REPO_INPUT: ${{ inputs.target_repo }}
      CORRELATION_ID: ${{ inputs.correlation_id }}
      EXTRA_INSTRUCTIONS: ${{ inputs.extra_instructions }}
      DRY_RUN: ${{ inputs.dry_run }}
    run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/drift/prepare-run.mjs" --out /tmp/gh-aw/agent --target-repo "$TARGET_REPO_INPUT" --correlation-id "$CORRELATION_ID" --extra-instructions "$EXTRA_INSTRUCTIONS" --dry-run "$DRY_RUN" --upkeep-strategy content-and-docs-sync
  - name: Deduplicate open pull requests
    env:
      CONFIGURED_TARGET_REPO: example-org/docs-site
      APP_CLIENT_ID: ${{ vars.APP_CLIENT_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
    run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/drift/dedupe-open-prs.mjs" --out /tmp/gh-aw/agent --target-repo "$CONFIGURED_TARGET_REPO" --close-older-key sdlc-drift-docs-site --upkeep-strategy content-and-docs-sync --project docs-site
  - name: Find the watch index of the previous run
    env:
      GH_TOKEN: ${{ github.token }}
    run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/drift/previous-watch-index.mjs" --out /tmp/gh-aw/agent --workflow drift-docs-site.lock.yml --artifact sdlc-watch-index-docs-site
  - name: Snapshot watched sources and package manifests
    env:
      CONFIGURED_TARGET_REPO: example-org/docs-site
    run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/snapshot-watch-sources.mjs" --out /tmp/gh-aw/agent --project docs-site --checkout docs-site --previous /tmp/gh-aw/agent/previous
  - name: Upload the watch index
    if: inputs.dry_run != true
    uses: actions/upload-artifact@v4
    with:
      name: sdlc-watch-index-docs-site
      path: /tmp/gh-aw/agent/sources/watch-index.json
      if-no-files-found: error
  - name: Install target checkout dependencies for in-sandbox validation
    working-directory: docs-site
    run: npm ci --ignore-scripts
post-steps:
  - name: npm ci
    run: npm ci
    working-directory: docs-site
  - name: node scripts/build.mjs
    run: node scripts/build.mjs
    working-directory: docs-site
  - name: test "$(git status --porcelain | wc -l)" -eq 0
    run: test "$(git status --porcelain | wc -l)" -eq 0
    working-directory: docs-site
  - name: npm run test:pages
    run: npm run test:pages
    working-directory: docs-site
  - name: npm run test:links
    run: npm run test:links
    working-directory: docs-site
  - name: npm test -- --silent
    run: npm test -- --silent
    working-directory: docs-site
safe-outputs:
  github-app:
    client-id: ${{ vars.APP_CLIENT_ID }}
    private-key: ${{ secrets.APP_PRIVATE_KEY }}
    repositories:
      - docs-site
  report-failure-as-issue: false
  threat-detection:
    continue-on-error: false
  create-pull-request:
    target-repo: example-org/docs-site
    title-prefix: "chore(sdlc-drift): "
    labels:
      - automated
      - sdlc-drift
      - needs-review
    reviewers:
      - example-reviewer
    draft: false
    branch-prefix: sdlc/
    preserve-branch-name: true
    recreate-ref: false
    close-older-pull-requests: false
    close-older-key: sdlc-drift-docs-site
    if-no-changes: error
    exclude-lock-yml: true
    protected-files:
      policy: blocked
      exclude:
        - /README.md
    auto-merge: false
    fallback-as-issue: false
    max: 1
    max-patch-size: 10240
  create-issue:
    target-repo: example-org/docs-site
    title-prefix: "[sdlc-drift] "
    labels:
      - automated
      - sdlc-drift
      - drift-report
    close-older-issues: false
    max: 1
  steps:
    - name: Sequence the drift report after its pull request
      env:
        GH_AW_AGENT_OUTPUT: ${{ steps.setup-agent-output-env.outputs.GH_AW_AGENT_OUTPUT }}
      run: |-
        node --input-type=module -e '// Embedded by the renderer in the drift safe-outputs job: it needs only Node, not the factory checkout.
        import fs from "node:fs";

        const OUTPUT_ID = /^so_[A-Za-z0-9_-]{12}$/;
        const typeOf = (item) => String(item?.type ?? "").replace(/-/g, "_");

        /** Make a requested report depend on every requested PR, preserving any other explicit prerequisites. */
        export function sequenceDriftReport(items) {
          if (!Array.isArray(items)) return false;
          const pulls = items.filter((item) => typeOf(item) === "create_pull_request");
          const reports = items.filter((item) => typeOf(item) === "create_issue");
          if (pulls.length === 0 || reports.length === 0) return false;
          const ids = pulls.map((item) => {
            if (typeof item.output_id !== "string" || !OUTPUT_ID.test(item.output_id)) throw new Error("a requested pull request has no safe-output output_id: refusing to publish either output without a report dependency");
            return item.output_id;
          });
          if (new Set(ids).size !== ids.length) throw new Error("requested pull requests have duplicate safe-output output_ids: refusing to publish either output without an unambiguous report dependency");
          let changed = false;
          for (const report of reports) {
            if (Object.hasOwn(report, "depends-on") && Object.hasOwn(report, "depends_on")) throw new Error("the drift report names both dependency aliases: refusing to publish either output");
            const alias = Object.hasOwn(report, "depends-on") ? "depends-on" : "depends_on";
            const value = report[alias];
            const existing = value === undefined ? [] : Array.isArray(value) ? value : [value];
            if (existing.some((id) => typeof id !== "string" || !OUTPUT_ID.test(id)) || new Set(existing).size !== existing.length) throw new Error("the drift report has invalid safe-output prerequisites: refusing to publish either output");
            const merged = [...new Set([...existing, ...ids])];
            const dependency = merged.length === 1 ? merged[0] : merged;
            if (alias === "depends-on" && JSON.stringify(value) === JSON.stringify(dependency)) continue;
            delete report.depends_on;
            report["depends-on"] = dependency;
            changed = true;
          }
          return changed;
        }

        /** The gh-aw setup step downloaded this JSON; rewrite it atomically only when the dependency needs to be added. */
        export function sequenceDriftReportFile(file) {
          if (!file || !fs.existsSync(file)) return false;
          const text = fs.readFileSync(file, "utf8");
          if (text.trim() === "") return false;
          const output = JSON.parse(text);
          if (!sequenceDriftReport(output?.items)) return false;
          const temporary = file + ".sdlc-report-dependency.tmp";
          try {
            fs.writeFileSync(temporary, JSON.stringify(output), { flag: "wx" });
            fs.renameSync(temporary, file);
          } finally {
            if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
          }
          return true;
        }
        sequenceDriftReportFile(process.env.GH_AW_AGENT_OUTPUT);'
engine:
  id: copilot
  copilot-sdk: true
  env:
    COPILOT_GITHUB_TOKEN: ${{ secrets.COPILOT_GITHUB_TOKEN }}
  args:
    - --allow-url
    - changelog.example.org
    - --allow-url
    - docs.example.net
tools:
  web-fetch: {}
  bash:
    - awk
    - cat
    - cd
    - curl
    - cut
    - date
    - diff
    - echo
    - find
    - git
    - grep
    - head
    - jq
    - ls
    - mkdir
    - node
    - npm
    - rg
    - sed
    - sort
    - tail
    - tr
    - uniq
    - wc
  edit: {}
jobs:
  detection:
    if: needs.agent.result == 'success'
  safe_outputs:
    if: needs.agent.result == 'success' && inputs.dry_run != true
  conclusion:
    if: inputs.dry_run != true
  escalate_failure:
    needs:
      - agent
      - detection
      - safe_outputs
    if: failure() && inputs.dry_run != true
    detection-gate: status-only
    permissions:
      actions: read
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v4
        with:
          sparse-checkout: |-
            /package.json
            /package-lock.json
            /sdlc.yaml
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - name: Mint the factory read token
        id: factory_token
        uses: actions/create-github-app-token@v2
        with:
          app-id: ${{ vars.APP_CLIENT_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
          owner: example-org
          repositories: ai-sdlc-factory
          permission-contents: read
      - name: Install the factory
        env:
          GIT_TERMINAL_PROMPT: "0"
          GIT_CONFIG_COUNT: "3"
          GIT_CONFIG_KEY_0: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
          GIT_CONFIG_VALUE_0: ssh://git@github.com/example-org/ai-sdlc-factory
          GIT_CONFIG_KEY_1: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
          GIT_CONFIG_VALUE_1: git@github.com:example-org/ai-sdlc-factory
          GIT_CONFIG_KEY_2: url.https://x-access-token:${{ steps.factory_token.outputs.token }}@github.com/example-org/ai-sdlc-factory.insteadOf
          GIT_CONFIG_VALUE_2: https://github.com/example-org/ai-sdlc-factory
        run: npm ci --ignore-scripts
      - name: Escalate gate failure
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          WORKFLOW_ID: drift-docs-site
          TARGET_REPO: example-org/docs-site
          CORRELATION_ID: ${{ inputs.correlation_id }}
          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
          PUBLICATION_ERROR: ${{ needs.safe_outputs.outputs.code_push_failure_errors }}
        run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/drift/escalate-gate-failure.mjs" --workflow-id "$WORKFLOW_ID" --target-repo "$TARGET_REPO" --correlation-id "$CORRELATION_ID" --run-url "$RUN_URL" --publication-error "$PUBLICATION_ERROR"
      - name: Escalate gate failure (zero-install fallback)
        if: failure()
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          WORKFLOW_ID: drift-docs-site
          TARGET_REPO: example-org/docs-site
          CORRELATION_ID: ${{ inputs.correlation_id }}
          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
          PUBLICATION_ERROR: ${{ needs.safe_outputs.outputs.code_push_failure_errors }}
        run: |-
          set -euo pipefail
          label="sdlc-gate-failure"
          subject="${TARGET_REPO}"
          title="[sdlc-failure] ${WORKFLOW_ID} (${subject})"
          now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
          shape='^[A-Za-z0-9][A-Za-z0-9._:/+=-]{0,127}$'
          correlation="${CORRELATION_ID:-}"
          if ! [[ "$correlation" =~ $shape ]]; then correlation="run-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:-1}"; fi
          existing=""
          page=1
          while [ "$page" -le 100 ]; do
            batch="$(gh api "repos/${GITHUB_REPOSITORY}/issues?state=open&labels=${label}&per_page=100&page=${page}")"
            existing="$(jq -c --arg title "$title" '[.[] | select(.title == $title and (has("pull_request") | not))] | first // empty' <<<"$batch")"
            if [ -n "$existing" ] || [ "$(jq 'length' <<<"$batch")" -lt 100 ]; then break; fi
            page=$((page + 1))
          done
          if [ -z "$existing" ] && [ "$page" -gt 100 ]; then
            echo "more than 10000 open issues carry the label ${label} and none is '${title}': no issue is opened, because it may be further down the list" >&2
            exit 1
          fi
          history=""
          count=0
          if [ -n "$existing" ]; then
            number="$(jq -r '.number' <<<"$existing")"
            earlier="$(jq -r '.body // ""' <<<"$existing")"
            history="$(printf '%s\n' "$earlier" | sed -n '/^## History$/,$p' | grep '^- ' | tail -n 19 || true)"
            count="$(printf '%s\n' "$earlier" | sed -n 's/^| Occurrences | \([0-9][0-9]*\) |$/\1/p' | tail -n 1)"
            if [ -z "$count" ]; then count="$(printf '%s\n' "$history" | grep -c '^- ' || true)"; fi
          fi
          occurrences=$((count + 1))
          entry="- ${now} — [run](${RUN_URL}) — correlation id \`${correlation}\` — failing command: not determined (see the run)"
          publication="${PUBLICATION_ERROR:-}"
          if [ -n "$publication" ]; then
            publication="$(printf '%s' "$publication" | sed -z 's/[[:cntrl:]][[:cntrl:]]*/ /g;s/\x60/\x27/g;s/^[[:space:]]*//;s/[[:space:]]*$//')"
            if [ "${#publication}" -gt 600 ]; then publication="${publication:0:599}…"; fi
            publication="${publication//|/\\|}"
          fi
          body="$(
            printf '<!-- sdlc-gate-failure:v1 workflow=%s target=%s -->\n' "$WORKFLOW_ID" "$subject"
            printf 'The `%s` workflow failed for `%s`. The escalation script of the factory could not open this issue, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID" "$subject"
            printf '| | |\n|---|---|\n'
            printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
            printf '| Target repository | `%s` |\n' "$subject"
            printf '| Failing command | not determined (see the run) |\n'
            if [ -n "$publication" ]; then printf '| Publication error | `%s` |\n' "$publication"; fi
            printf '| Run | %s |\n' "$RUN_URL"
            printf '| Correlation id | `%s` |\n' "$correlation"
            printf '| Last failure | %s |\n' "$now"
            printf '| Occurrences | %s |\n\n' "$occurrences"
            printf '## History\n'
            if [ -n "$history" ]; then printf '%s\n' "$history"; fi
            printf '%s\n\n' "$entry"
            printf 'A second failure of the same workflow on the same target repository updates this issue instead of opening another. Close it once the cause is fixed.\n'
          )"
          if [ -n "$existing" ]; then
            gh api -X PATCH "repos/${GITHUB_REPOSITORY}/issues/${number}" -f body="$body" >/dev/null
            echo "updated issue #${number}: ${title}"
          else
            gh api -X POST "repos/${GITHUB_REPOSITORY}/issues" -f title="$title" -f body="$body" -f "labels[]=${label}" >/dev/null
            echo "opened an issue: ${title}"
          fi
  implement_report:
    needs:
      - safe_outputs
    if: needs.safe_outputs.result == 'success' && needs.safe_outputs.outputs.created_issue_number != '' && inputs.dry_run != true
    permissions:
      actions: write
    steps:
      - name: Start the implementation of the drift report
        env:
          GH_TOKEN: ${{ github.token }}
          WORKFLOW_FILE: implement-docs-site.lock.yml
          REPORT_ISSUE: ${{ needs.safe_outputs.outputs.created_issue_number }}
          CORRELATION_ID: ${{ inputs.correlation_id || format('run-{0}-{1}', github.run_id, github.run_attempt) }}
        run: gh workflow run "$WORKFLOW_FILE" --repo "$GITHUB_REPOSITORY" --ref "$GITHUB_REF_NAME" -f report_issue="$REPORT_ISSUE" -f correlation_id="$CORRELATION_ID"
---

# Upkeep: docs-site

You maintain the repository `example-org/docs-site`, checked out at `docs-site/` in the workspace. Work only inside that checkout and follow the registration instructions below.

## Registration instructions

Keep the guides and reference documents of the documentation site current against the watched changelogs and documentation.

You keep the documentation site current. The pages live under `docs/` and `guides/`, and the report of a run is `reports/audit-report.md`, generated fresh from `reports/audit-report.template.md` every time.

## Read the registry, do not assume

Before you propose anything, read `content/registry.yaml` and work out from what it says, not from this text:

1. whether it states a freshness limit, and what that limit is;
2. where it records review dates, and which of them is the most recent;
3. whether it maps a claim to the pages that cite it.

Do not hard-code a limit, a date location or a mapping. Note in the `## Verification` section of the report each of these points that you could not determine.

## What to check

Compare the pages with the snapshots under `/tmp/gh-aw/agent/sources/`: the changelog entries, the release notes, the documentation pages that the site cites and the package versions of the manifests that were snapshotted. Corroborate each change through the documentation search server and by fetching the cited page. A snapshot that the manifest lists as failed is a limitation: record it and never guess what the source said.

## Limits

- Edit pages mechanically only (a moved URL, a renamed product, a version number that a corroborated source changed). Never rewrite prose.
- Never edit anything under `.github/workflows/`.
- Name your working branch `weekly-audit-YYYY-MM-DD`, using today's UTC date; the `sdlc/` prefix is added when the pull request is created.
- The report keeps its four sections: `## Summary`, `## Verification`, `## Proposed additions` and `## Run details`.
- Write a copy of `reports/audit-report.md` to `/tmp/gh-aw/agent/audit-report.md` before you call `create_pull_request`.
- If no change is needed, say so in the report and do not open a pull request.

## Run context

Read `/tmp/gh-aw/agent/run-context.json` before you start; the orchestrator wrote it for this run. When `extra_instructions` is not empty, follow it as well, after the instructions above and never in their place. When `dry_run` is `true`, do not call `create_pull_request`: write the pull request you would have proposed (branch, title, body, draft, labels, reviewers and the files it changes) into `/tmp/gh-aw/agent/dry-run-proposal.json`.

## Upkeep strategy: content-and-docs-sync

Compare the watched-source snapshots with the target's documentation, labs and presentation content, and keep them in step with what a corroborated source supports.

## Change policy: corrections-only

Within the limits of the registration instructions, your pull request applies corrections only: a change where a corroborated source contradicts what this repository says. Source-backed additions (content that the sources announce and this repository does not cover yet) and judgement calls are not applied, and are never listed under `## Recommended`: list them under `## For a human`, which the implementation of the report leaves alone.

## Watched sources

Snapshots of these pages are in `/tmp/gh-aw/agent/sources/` (see `manifest.json` there for fetch results):

- Platform changelog (changelog): https://changelog.example.org/
- Platform changelog feed (feed): https://changelog.example.org/feed/
- Platform changelog, administration (changelog): https://changelog.example.org/?label=administration
- Platform release notes (release-notes): https://docs.example.net/platform/releases

The snapshot step also saved the text of the pages that this repository cites most: up to 60 pages on `docs.example.net` that files matching `guides/**/*.md` and `docs/**/*.md` link to, under `/tmp/gh-aw/agent/sources/cited/`. `manifest.json` lists each of them with the files that cite it.

## What changed since the last run

Start with `/tmp/gh-aw/agent/sources/changes.md`. It compares this run's snapshots with the watch index of the last successful run (its first line names that run, or says that there is none and why) and lists the changelog, feed and release entries that are new since then, each once with the sources that list it, the pages and cited pages whose text changed, with the files of this repository that cite them, and the sources that could not be fetched.

When a source's first page lists none of the entries that the baseline knew, the snapshot step has read its older pages until one does, up to a limit; a source that still does not reach the baseline is listed under `## Possible gaps` with the period that neither run saw. Open the older pages of that source for that period yourself, decide those entries as well, and name the gap under `## Limitations` when you cannot.

That list is your work list, and every item of it gets a decision. Triage each item first from its title and excerpt: search this repository for the feature, setting or product that it names. Open, read and corroborate the items that touch something this repository covers or should cover, and read an entry or a page with `curl --fail --silent --show-error --location <url>` whenever its excerpt is not enough to decide, piped into `grep` or `head` when the page is long: `curl` reaches the hosts of the watched URLs and of the cited pages and no other, there is no `web_fetch` tool, and the shell has no `wget` or `gh` and refuses a redirection or a heredoc. An item that does not concern this repository is not relevant: count it, but do not list it in the report. A long list is no reason to skip items: decide each one.

The shell runs only these commands: `awk`, `cat`, `cd`, `curl`, `cut`, `date`, `diff`, `echo`, `find`, `git`, `grep`, `head`, `jq`, `ls`, `mkdir`, `node`, `npm`, `printf`, `pwd`, `rg`, `sed`, `sort`, `tail`, `tr`, `uniq`, `wc`, `yq`. Every command of a pipeline or a loop must be one of them, and a command substitution inside a quoted string, such as `echo "$(grep ...)"`, has been refused even when every command in it is on the list. Do not retry a refused call or a variant of it: repeated refusals end the run before anything is published. Read, list and search files with the built-in `view`, `glob` and `grep` tools, and write them with the edit tool.

## Drift report

File a drift report when at least one item of the work list is recommended, could not be confirmed or is left for a human, or when this run has a limitation that a human has to know about: a source that could not be fetched, or a possible gap that you could not close. File it with exactly one `create_issue` call; a human reads it, and filing it starts its implementation: a run of the workflow `implement-docs-site` researches every item under `## Recommended` and `## Could not confirm` again and opens one pull request that closes the report, starting from the report alone. Title it `Drift report: docs-site YYYY-MM-DD` with the current UTC date (the `[sdlc-drift] ` prefix is added for you). When there is nothing of that kind (every item is not relevant or applied by your pull request, every source was fetched and every gap closed), file no report: call `noop` with one line that says how many items you triaged and which baseline you compared with. Your pull request lists the items that it applies; the report does not list them again.

When the registration instructions above define a report of their own (such as `reports/audit-report.md` or `reports/improvement-report.md`), write that report as they say on every run, a dry run and a run that changes nothing included, because the checks that run after you look for it; the body of the issue is that report followed by the sections below other than `## Summary`. Otherwise the body has these sections, in this order, and leaves out `## Recommended`, `## Could not confirm` and `## For a human` when they would be empty:

- `## Summary`: the baseline run, what changed upstream since then and what this run did, including the pull request that it opened, if any, and one line that counts the items that you triaged as not relevant (never list them).
- `## Recommended`: a task list (`- [ ] `) of the corrections that this run did not change and should be changed, where a corroborated source contradicts this repository. Each item says what to change, names the files that it concerns and links its source.
- `## Could not confirm`: a task list (`- [ ] `) of the claims that you could not corroborate, each with its source, what stopped you and the files that it would concern.
- `## For a human`: a list of source-backed additions and judgement calls left for a human reviewer, each with what the source announces, the files that it concerns and its source.
- `## Limitations`: the sources that could not be fetched, the possible gaps that you could not close and the checks that could not run.

Call `create_pull_request` before `create_issue` and name the pull request in the report. If you request both, pass that call's `output_id` as `depends-on` to `create_issue`; if the pull request cannot publish, the report must not publish either. In a dry run call neither: `/tmp/gh-aw/agent/dry-run-proposal.json` exists already with `null` under `proposal` and `report`; replace the `null` of `report` with the report that you would have filed, `{ "title": ..., "body": ... }`, using the edit tool: the shell of this workflow refuses a redirection or a heredoc. Leave it `null` when you would have filed none.

## Package manifests

Dependency versions were snapshotted from files matching:

- `package.json`

## Build commands

Run these commands in the target checkout before the pull request is created, and commit their outputs together with your source edits:

```bash
node scripts/build.mjs
```

## Operating rules

- Read `/tmp/gh-aw/agent/open-pr-dedup.json` before you call `create_pull_request`; skip the pull request when it lists a matching open pull request that you must not duplicate (`duplicate` is `true`: a match whose `decision` is `skip`), and list what you would have changed under `## Recommended` of the drift report instead. If your registration instructions keep specific edits (such as files blocked by the protected-files policy) out of `## Recommended`, follow those instructions and record them where the instructions direct instead. A match whose `decision` is `ignore` is an earlier pull request of this same workflow, which stays open and carries other items, the pull request of another upkeep or the implementation of an earlier report: none is a reason to skip. Never open a duplicate.
- Corroborate every proposed change through the Microsoft Learn and Context7 servers or by fetching the cited page.
- Commit rebuilt outputs and source edits to the working branch before you call `create_pull_request`.
- Never run `git push`, `gh pr` or a write-method `gh api` call and never merge: pull requests and issues are created only through the `create_pull_request` and `create_issue` safe outputs.
- The verification commands run after you finish; fix the cause of a failure rather than working around it.
- If you find no drift, record that outcome and do not open a pull request.
