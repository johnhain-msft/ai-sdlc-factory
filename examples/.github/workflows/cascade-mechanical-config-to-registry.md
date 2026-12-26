---
on:
  workflow_dispatch:
    inputs:
      correlation_id:
        description: Correlation id that links the dispatch, the run and any failure issue
        type: string
      upstream_repo:
        description: Upstream repository (owner/name) whose revision is cascaded
        type: string
      previous_sha:
        description: Previously merged upstream revision (40 lowercase hexadecimal characters)
        type: string
      upstream_sha:
        description: Upstream revision to cascade (40 lowercase hexadecimal characters)
        type: string
      upstream_etag:
        description: ETag of the upstream poll that observed upstream_sha
        type: string
      upstream_pr_number:
        description: Number of the merged upstream pull request, or empty
        type: string
      downstream_repo:
        description: Downstream repository (owner/name) that receives the pull request
        type: string
      dry_run:
        description: Empty, true or false; true forbids commits and pull requests
        type: string
  bots:
    - example-orchestrator[bot]
concurrency:
  group: sdlc-state-config-kit
  cancel-in-progress: false
permissions:
  contents: read
  issues: read
  pull-requests: read
engine:
  id: copilot
  env:
    COPILOT_GITHUB_TOKEN: ${{ secrets.COPILOT_GITHUB_TOKEN }}
network:
  allowed: []
checkout:
  - repository: example-org/asset-registry
    path: asset-registry
    current: true
    github-app:
      client-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      repositories:
        - asset-registry
  - repository: example-org/config-kit
    path: upstream/config-kit
    ref: ${{ inputs.upstream_sha }}
    github-app:
      client-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      repositories:
        - config-kit
steps:
  - name: Set up Python 3.12
    uses: actions/setup-python@v5
    with:
      python-version: "3.12"
  - name: Install dependencies (root)
    run: python -m pip install -e ".[dev]"
    working-directory: asset-registry
pre-agent-steps:
  - name: Validate revisions and record the base revision
    env:
      UPSTREAM_SHA: ${{ inputs.upstream_sha }}
      PREVIOUS_SHA: ${{ inputs.previous_sha }}
      DRY_RUN: ${{ inputs.dry_run }}
    run: |-
      set -euo pipefail
      hex40='^[0-9a-f]{40}$'
      if ! [[ "$UPSTREAM_SHA" =~ $hex40 ]]; then echo "upstream_sha must be 40 lowercase hexadecimal characters" >&2; exit 2; fi
      if ! [[ "$PREVIOUS_SHA" =~ $hex40 ]]; then echo "previous_sha must be 40 lowercase hexadecimal characters" >&2; exit 2; fi
      case "${DRY_RUN:-}" in ""|true|false) ;; *) echo "dry_run must be empty, true or false" >&2; exit 2 ;; esac
      BASE_SHA="$(git -C "$GITHUB_WORKSPACE/asset-registry" rev-parse HEAD)"
      mkdir -p /tmp/gh-aw
      echo "$BASE_SHA" > /tmp/gh-aw/base-sha.txt
      { echo "BASE_SHA=$BASE_SHA"; echo "UPSTREAM_SHA=$UPSTREAM_SHA"; echo "PREVIOUS_SHA=$PREVIOUS_SHA"; echo "BRANCH_NAME=sdlc/cascade-config-to-registry"; echo "UPSTREAM_DIR=$GITHUB_WORKSPACE/upstream/config-kit"; } >> "$GITHUB_ENV"
      echo "DRY_RUN=${DRY_RUN:-}" >> "$GITHUB_ENV"
post-steps:
  - name: Record the base and head revisions
    run: |-
      set -euo pipefail
      BASE_SHA="$(cat /tmp/gh-aw/base-sha.txt)"
      if ! [[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then echo "base-sha.txt must hold 40 lowercase hexadecimal characters" >&2; exit 1; fi
      AGENT_HEAD_SHA="$(git -C "$GITHUB_WORKSPACE/asset-registry" rev-parse HEAD)"
      cat > /tmp/gh-aw/cascade-shas.json <<EOF
      {"baseSha":"$BASE_SHA","headSha":"$AGENT_HEAD_SHA"}
      EOF
      { echo "BASE_SHA=$BASE_SHA"; echo "AGENT_HEAD_SHA=$AGENT_HEAD_SHA"; } >> "$GITHUB_ENV"
  - name: Upload the cascade revisions
    uses: actions/upload-artifact@v4
    with:
      name: sdlc-cascade-shas-${{ github.run_id }}
      path: /tmp/gh-aw/cascade-shas.json
      if-no-files-found: error
  - name: Prepare the checks of a dry run
    env:
      AGENT_OUTPUT_TYPES: ${{ steps.collect_output.outputs.output_types }}
    run: |-
      set -euo pipefail
      if [ "${DRY_RUN:-}" != "true" ]; then exit 0; fi
      could_not='(^|,)(report_incomplete|missing_tool|missing_data|report_missing_tool|report_missing_data)(,|$)'
      if [ -z "$AGENT_OUTPUT_TYPES" ] || [[ "$AGENT_OUTPUT_TYPES" =~ $could_not ]]; then
        echo "the agent did not do the task: it reported ${AGENT_OUTPUT_TYPES:-nothing}, and its log says why" >&2
        exit 1
      fi
      if [ "$AGENT_HEAD_SHA" != "$BASE_SHA" ]; then
        echo "dry_run is true but the agent committed $BASE_SHA..$AGENT_HEAD_SHA" >&2
        exit 1
      fi
      cd "$GITHUB_WORKSPACE/asset-registry"
      git reset --quiet
      changes="$(mktemp)"
      git diff --name-only --no-renames -z HEAD -- .github/CODEOWNERS assets governance/upstream-provenance.json > "$changes"
      git ls-files -z --others --exclude-standard -- .github/CODEOWNERS assets governance/upstream-provenance.json >> "$changes"
      if [ ! -s "$changes" ]; then exit 0; fi
      git --literal-pathspecs add --all --force --pathspec-from-file="$changes" --pathspec-file-nul
      git -c user.name="dry run" -c user.email=dry-run@example.invalid commit --quiet --no-verify -m "What a dry run changed, committed for its checks only"
  - name: Verify the downstream worktree is clean
    run: |-
      set -euo pipefail
      status="$(git -C "$GITHUB_WORKSPACE/asset-registry" status --porcelain)"
      if [ -n "$status" ]; then
        echo "worktree is not clean:" >&2
        echo "$status" >&2
        exit 1
      fi
  - name: Verify changed paths are covered by the allowed files
    run: |-
      set -euo pipefail
      changed="$(git -C "$GITHUB_WORKSPACE/asset-registry" -c core.quotePath=false diff --name-only --no-renames "$BASE_SHA" HEAD)"
      allowed='^(assets/.*|governance/upstream-provenance\.json|\.github/CODEOWNERS)$'
      bad=0
      while IFS= read -r file; do
        [ -n "$file" ] || continue
        [[ "$file" =~ $allowed ]] || { echo "path outside the allowed files: $file" >&2; bad=1; }
      done <<< "$changed"
      exit "$bad"
  - name: Verify the import recorded the upstream revision
    env:
      PROVENANCE_FILE: governance/upstream-provenance.json
      PROVENANCE_POINTER: /commit
    run: |-
      set -euo pipefail
      node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const file = process.env.GITHUB_WORKSPACE + "/asset-registry/" + process.env.PROVENANCE_FILE;
      let value;
      try { value = JSON.parse(readFileSync(file, "utf8")); }
      catch { console.error("the import left no readable " + process.env.PROVENANCE_FILE); process.exit(1); }
      for (const key of process.env.PROVENANCE_POINTER.split("/").slice(1).map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))) value = value?.[key];
      if (value !== process.env.UPSTREAM_SHA) {
        console.error("the import did not record " + process.env.UPSTREAM_SHA + " in " + process.env.PROVENANCE_FILE + " (it records " + JSON.stringify(value) + ")");
        process.exit(1);
      }
      '
  - name: registry validate
    run: registry validate
    working-directory: asset-registry
  - name: python -m pytest -q
    run: python -m pytest -q
    working-directory: asset-registry
  - name: registry release build --out /tmp/registry-verify-dist
    run: registry release build --out /tmp/registry-verify-dist
    working-directory: asset-registry
safe-outputs:
  github-app:
    client-id: ${{ vars.APP_CLIENT_ID }}
    private-key: ${{ secrets.APP_PRIVATE_KEY }}
    repositories:
      - ${{ github.event.repository.name }}
      - asset-registry
  report-failure-as-issue: false
  threat-detection:
    continue-on-error: false
  create-pull-request:
    target-repo: example-org/asset-registry
    title-prefix: "chore(cascade): "
    labels:
      - automated
      - sdlc-cascade
      - needs-review
    reviewers:
      - example-reviewer
    draft: false
    preserve-branch-name: true
    recreate-ref: true
    close-older-pull-requests: true
    close-older-key: sdlc-cascade-config-to-registry
    if-no-changes: ignore
    auto-merge: false
    fallback-as-issue: false
    allowed-files:
      - assets/**
      - governance/upstream-provenance.json
      - .github/CODEOWNERS
    exclude-lock-yml: true
    protected-files:
      policy: blocked
      exclude: []
    max: 1
    max-patch-size: 10240
tools:
  bash:
    - cat
    - cd
    - command
    - date
    - echo
    - find
    - git
    - grep
    - head
    - ls
    - node
    - registry
    - tail
    - wc
jobs:
  detection:
    if: needs.agent.result == 'success'
  safe_outputs:
    if: needs.agent.result == 'success' && inputs.dry_run != 'true'
  conclusion:
    if: inputs.dry_run != 'true'
  finalize_poll_state:
    needs:
      - agent
      - detection
      - safe_outputs
    if: success() && inputs.dry_run != 'true'
    permissions:
      issues: write
    steps:
      - id: app_token
        uses: actions/create-github-app-token@v2
        with:
          app-id: ${{ vars.APP_CLIENT_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
          owner: ${{ github.repository_owner }}
          repositories: ${{ github.event.repository.name }},asset-registry
          permission-contents: read
          permission-pull-requests: read
          permission-actions-variables: write
      - uses: actions/checkout@v4
        with:
          token: ${{ steps.app_token.outputs.token }}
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
      - uses: actions/download-artifact@v4
        with:
          name: sdlc-cascade-shas-${{ github.run_id }}
          path: /tmp/gh-aw
      - name: Export the base and head revisions
        run: |-
          set -euo pipefail
          BASE_SHA="$(jq -r .baseSha /tmp/gh-aw/cascade-shas.json)"
          AGENT_HEAD_SHA="$(jq -r .headSha /tmp/gh-aw/cascade-shas.json)"
          for value in "$BASE_SHA" "$AGENT_HEAD_SHA"; do
            [[ "$value" =~ ^[0-9a-f]{40}$ ]] || { echo "cascade-shas.json holds a malformed revision" >&2; exit 1; }
          done
          { echo "BASE_SHA=$BASE_SHA"; echo "AGENT_HEAD_SHA=$AGENT_HEAD_SHA"; } >> "$GITHUB_ENV"
      - name: Update the poll state
        if: inputs.dry_run != 'true'
        env:
          GH_TOKEN: ${{ steps.app_token.outputs.token }}
          ISSUES_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          UPSTREAM_SHA: ${{ inputs.upstream_sha }}
          CORRELATION_ID: ${{ inputs.correlation_id }}
          UPSTREAM_ETAG: ${{ inputs.upstream_etag }}
        run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/update-poll-state.mjs" --slug CONFIG_KIT --branch sdlc/cascade-config-to-registry --provenance-file governance/upstream-provenance.json --base-sha "$BASE_SHA" --head-sha "$AGENT_HEAD_SHA" --target-sha "$UPSTREAM_SHA" --etag "$UPSTREAM_ETAG"
      - name: Record cascade failure (zero-install fallback)
        if: failure() && inputs.dry_run != 'true'
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          WORKFLOW_ID: cascade-mechanical-config-to-registry
          DOWNSTREAM_REPO: example-org/asset-registry
          UPSTREAM_SHA: ${{ inputs.upstream_sha }}
          CORRELATION_ID: ${{ inputs.correlation_id }}
          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
        run: |-
          set -euo pipefail
          label="sdlc-gate-failure"
          subject="${DOWNSTREAM_REPO}"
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
            # a run is recorded once: the script of the factory names it in the body of the issue that it opens, and in a comment of an issue that exists
            names_run() {
              local rest="$1"
              while [ -n "$RUN_URL" ] && [[ "$rest" == *"$RUN_URL"* ]]; do
                rest="${rest#*"$RUN_URL"}"
                case "$rest" in [0-9]*) ;; *) return 0 ;; esac
              done
              return 1
            }
            if names_run "$earlier"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
            comment_total=0
            comment_page=1
            while [ "$comment_page" -le 100 ]; do
              comments="$(gh api "repos/${GITHUB_REPOSITORY}/issues/${number}/comments?per_page=100&page=${comment_page}")"
              written="$(jq -r '.[] | .body // ""' <<<"$comments")"
              size="$(jq 'length' <<<"$comments")"
              if names_run "$written"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
              comment_total=$((comment_total + size))
              if [ "$size" -lt 100 ]; then break; fi
              comment_page=$((comment_page + 1))
            done
            history="$(printf '%s\n' "$earlier" | sed -n '/^## History$/,$p' | grep '^- ' | tail -n 19 || true)"
            count="$(printf '%s\n' "$earlier" | sed -n 's/^| Occurrences | \([0-9][0-9]*\) |$/\1/p' | tail -n 1)"
            if [ -z "$count" ]; then count="$(printf '%s\n' "$history" | grep -c '^- ' || true)"; fi
          fi
          occurrences=$((count + 1))
          revision="not determined"
          if [[ "${UPSTREAM_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then revision="\`${UPSTREAM_SHA}\`"; fi
          entry="- ${now} — [run](${RUN_URL}) — correlation id \`${correlation}\` — upstream revision: ${revision}"
          body="$(
            printf '<!-- sdlc-failure:v1 workflow=%s subject=%s -->\n' "$WORKFLOW_ID" "$subject"
            printf 'The `%s` workflow failed for `%s`. A job of it failed before the factory could record the failure, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID" "$subject"
            printf '| | |\n|---|---|\n'
            printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
            printf '| Downstream repository | `%s` |\n' "$subject"
            printf '| Upstream revision | %s |\n' "$revision"
            printf '| Run | %s |\n' "$RUN_URL"
            printf '| Correlation id | `%s` |\n' "$correlation"
            printf '| Last failure | %s |\n' "$now"
            printf '| Occurrences | %s |\n\n' "$occurrences"
            printf '## History\n'
            if [ -n "$history" ]; then printf '%s\n' "$history"; fi
            printf '%s\n\n' "$entry"
            printf 'A second failure of the same workflow on the same downstream repository updates this issue instead of opening another. Close it once the cause is fixed.\n'
          )"
          if [ -n "$existing" ] && { [ "$count" -eq 0 ] || [ "$comment_total" -gt 0 ]; }; then
            # the body is not this step's to edit: it holds no count of earlier failures, so the script of the factory wrote it, or something else has been written to the issue since, so the
            # count that this step keeps in the body would no longer be the count of the issue. The script records a later failure by a comment and leaves the body alone, and so does this step
            comment="$(
              printf 'Another failure was recorded for this issue. A job of the `%s` workflow failed before the factory could record it, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID"
              printf '| | |\n|---|---|\n'
              printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
              printf '| Subject | `%s` |\n' "$subject"
              printf '| Correlation id | `%s` |\n' "$correlation"
              printf '| Target | %s |\n' "$revision"
              printf '| Run | %s |\n' "$RUN_URL"
              printf '| When | %s |\n' "$now"
              printf '| Reason | `not determined (see the run)` |\n'
            )"
            gh api -X POST "repos/${GITHUB_REPOSITORY}/issues/${number}/comments" -f body="$comment" >/dev/null
            echo "commented on issue #${number}: ${title}"
            exit 0
          fi
          if [ -n "$existing" ]; then
            gh api -X PATCH "repos/${GITHUB_REPOSITORY}/issues/${number}" -f body="$body" >/dev/null
            echo "updated issue #${number}: ${title}"
          else
            gh api -X POST "repos/${GITHUB_REPOSITORY}/issues" -f title="$title" -f body="$body" -f "labels[]=${label}" >/dev/null
            echo "opened an issue: ${title}"
          fi
  escalate_failure:
    needs:
      - agent
      - detection
      - safe_outputs
    if: failure() && inputs.dry_run != 'true'
    detection-gate: status-only
    permissions:
      issues: write
    steps:
      - id: app_token
        uses: actions/create-github-app-token@v2
        with:
          app-id: ${{ vars.APP_CLIENT_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
          owner: ${{ github.repository_owner }}
          repositories: ${{ github.event.repository.name }},asset-registry
          permission-contents: read
          permission-pull-requests: read
          permission-actions-variables: write
      - uses: actions/checkout@v4
        with:
          token: ${{ steps.app_token.outputs.token }}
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
      - name: Record the failure
        if: inputs.dry_run != 'true'
        env:
          GH_TOKEN: ${{ steps.app_token.outputs.token }}
          ISSUES_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          UPSTREAM_SHA: ${{ inputs.upstream_sha }}
          CORRELATION_ID: ${{ inputs.correlation_id }}
        run: node "$GITHUB_WORKSPACE/node_modules/ai-sdlc-factory/src/update-poll-state.mjs" --record-failure --slug CONFIG_KIT --target-sha "$UPSTREAM_SHA" --workflow-id cascade-mechanical-config-to-registry
      - name: Record cascade failure (zero-install fallback)
        if: failure() && inputs.dry_run != 'true'
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          WORKFLOW_ID: cascade-mechanical-config-to-registry
          DOWNSTREAM_REPO: example-org/asset-registry
          UPSTREAM_SHA: ${{ inputs.upstream_sha }}
          CORRELATION_ID: ${{ inputs.correlation_id }}
          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
        run: |-
          set -euo pipefail
          label="sdlc-gate-failure"
          subject="${DOWNSTREAM_REPO}"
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
            # a run is recorded once: the script of the factory names it in the body of the issue that it opens, and in a comment of an issue that exists
            names_run() {
              local rest="$1"
              while [ -n "$RUN_URL" ] && [[ "$rest" == *"$RUN_URL"* ]]; do
                rest="${rest#*"$RUN_URL"}"
                case "$rest" in [0-9]*) ;; *) return 0 ;; esac
              done
              return 1
            }
            if names_run "$earlier"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
            comment_total=0
            comment_page=1
            while [ "$comment_page" -le 100 ]; do
              comments="$(gh api "repos/${GITHUB_REPOSITORY}/issues/${number}/comments?per_page=100&page=${comment_page}")"
              written="$(jq -r '.[] | .body // ""' <<<"$comments")"
              size="$(jq 'length' <<<"$comments")"
              if names_run "$written"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
              comment_total=$((comment_total + size))
              if [ "$size" -lt 100 ]; then break; fi
              comment_page=$((comment_page + 1))
            done
            history="$(printf '%s\n' "$earlier" | sed -n '/^## History$/,$p' | grep '^- ' | tail -n 19 || true)"
            count="$(printf '%s\n' "$earlier" | sed -n 's/^| Occurrences | \([0-9][0-9]*\) |$/\1/p' | tail -n 1)"
            if [ -z "$count" ]; then count="$(printf '%s\n' "$history" | grep -c '^- ' || true)"; fi
          fi
          occurrences=$((count + 1))
          revision="not determined"
          if [[ "${UPSTREAM_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then revision="\`${UPSTREAM_SHA}\`"; fi
          entry="- ${now} — [run](${RUN_URL}) — correlation id \`${correlation}\` — upstream revision: ${revision}"
          body="$(
            printf '<!-- sdlc-failure:v1 workflow=%s subject=%s -->\n' "$WORKFLOW_ID" "$subject"
            printf 'The `%s` workflow failed for `%s`. A job of it failed before the factory could record the failure, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID" "$subject"
            printf '| | |\n|---|---|\n'
            printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
            printf '| Downstream repository | `%s` |\n' "$subject"
            printf '| Upstream revision | %s |\n' "$revision"
            printf '| Run | %s |\n' "$RUN_URL"
            printf '| Correlation id | `%s` |\n' "$correlation"
            printf '| Last failure | %s |\n' "$now"
            printf '| Occurrences | %s |\n\n' "$occurrences"
            printf '## History\n'
            if [ -n "$history" ]; then printf '%s\n' "$history"; fi
            printf '%s\n\n' "$entry"
            printf 'A second failure of the same workflow on the same downstream repository updates this issue instead of opening another. Close it once the cause is fixed.\n'
          )"
          if [ -n "$existing" ] && { [ "$count" -eq 0 ] || [ "$comment_total" -gt 0 ]; }; then
            # the body is not this step's to edit: it holds no count of earlier failures, so the script of the factory wrote it, or something else has been written to the issue since, so the
            # count that this step keeps in the body would no longer be the count of the issue. The script records a later failure by a comment and leaves the body alone, and so does this step
            comment="$(
              printf 'Another failure was recorded for this issue. A job of the `%s` workflow failed before the factory could record it, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID"
              printf '| | |\n|---|---|\n'
              printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
              printf '| Subject | `%s` |\n' "$subject"
              printf '| Correlation id | `%s` |\n' "$correlation"
              printf '| Target | %s |\n' "$revision"
              printf '| Run | %s |\n' "$RUN_URL"
              printf '| When | %s |\n' "$now"
              printf '| Reason | `not determined (see the run)` |\n'
            )"
            gh api -X POST "repos/${GITHUB_REPOSITORY}/issues/${number}/comments" -f body="$comment" >/dev/null
            echo "commented on issue #${number}: ${title}"
            exit 0
          fi
          if [ -n "$existing" ]; then
            gh api -X PATCH "repos/${GITHUB_REPOSITORY}/issues/${number}" -f body="$body" >/dev/null
            echo "updated issue #${number}: ${title}"
          else
            gh api -X POST "repos/${GITHUB_REPOSITORY}/issues" -f title="$title" -f body="$body" -f "labels[]=${label}" >/dev/null
            echo "opened an issue: ${title}"
          fi
---

# Mechanical cascade: config-to-registry

Import the upstream revision `$UPSTREAM_SHA` of `example-org/config-kit` into the downstream checkout `asset-registry/` and open one pull request on `example-org/asset-registry`. Do exactly the three actions below, in this order, and nothing else.

1. Run the import from the downstream checkout:

```bash
cd "$GITHUB_WORKSPACE/asset-registry"
registry sync-upstream --from "$UPSTREAM_DIR"
```

2. Commit everything the import changed under the allowed paths:

```bash
git add .github/CODEOWNERS assets governance/upstream-provenance.json
git commit -m "chore(cascade): import config-kit $UPSTREAM_SHA"
```

3. Call `create_pull_request` with exactly the branch `sdlc/cascade-config-to-registry`.

When `$DRY_RUN` is `true`, do only the first action and leave what the import changed in the worktree, where it is checked after you finish: do not commit, do not call `create_pull_request`, and call `noop` instead, with one line on what the import changed.

The variables `UPSTREAM_DIR`, `UPSTREAM_SHA`, `PREVIOUS_SHA`, `BASE_SHA`, `BRANCH_NAME` and `DRY_RUN` are exported for you. The verification commands run after you finish. Do not edit the upstream checkout, and do not publish branches yourself: the pull request is created only by the safe output.
