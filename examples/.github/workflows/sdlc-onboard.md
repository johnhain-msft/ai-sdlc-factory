---
on:
  workflow_dispatch:
    inputs:
      repo:
        description: Repository to onboard (owner/name)
        type: string
      downstream:
        description: Optional downstream repository (owner/name) that receives cascades from it
        type: string
      strategy:
        description: "Upkeep strategy: auto or one of the four strategies"
        type: string
      watch_url:
        description: Optional URL to watch (changelog, blog or documentation)
        type: string
      schedule:
        description: Optional five-field cron for the upkeep schedule
        type: string
      mode:
        description: "Edge mode: auto, mechanical or ai-adaptation"
        type: string
      instructions:
        description: Registration instructions text or the path of an instructions file
        type: string
      manifest:
        description: Manifest path (defaults to sdlc.yaml)
        type: string
  bots:
    - example-orchestrator[bot]
concurrency:
  group: sdlc-onboard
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
  - repository: ${{ github.repository }}
    current: true
    github-app:
      client-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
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
    run: npm ci --ignore-scripts
  - name: Install isolated gh-aw CLI
    env:
      GH_TOKEN: ${{ github.token }}
      XDG_DATA_HOME: /tmp/gh-aw-cli
    run: gh extension install github/gh-aw --pin v1.2.2
  - name: Name the repositories of the onboarding token
    id: onboard_repositories
    env:
      INPUT_REPO: ${{ inputs.repo }}
      INPUT_DOWNSTREAM: ${{ inputs.downstream }}
      CENTRAL_REPOSITORY: ${{ github.event.repository.name }}
      REPOSITORY_OWNER: ${{ github.repository_owner }}
    run: node --input-type=module -e 'import { appendFileSync } from "node:fs"; const e = process.env; const owner = String(e.REPOSITORY_OWNER).toLowerCase(); const names = [e.CENTRAL_REPOSITORY]; for (const value of [e.INPUT_REPO, e.INPUT_DOWNSTREAM]) { const match = /^([A-Za-z0-9][A-Za-z0-9-]*)\/((?!\.{1,2}$)[A-Za-z0-9._-]+)$/.exec(String(value ?? "")); if (match !== null && match[1].toLowerCase() === owner) names.push(match[2]); } appendFileSync(e.GITHUB_OUTPUT, "names=" + [...new Set(names)].join(",") + "\n");'
  - name: Mint the onboarding GitHub App token
    id: onboard_app_token
    uses: actions/create-github-app-token@v2
    with:
      app-id: ${{ vars.APP_CLIENT_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      owner: ${{ github.repository_owner }}
      repositories: ${{ steps.onboard_repositories.outputs.names }}
      permission-contents: read
      permission-actions-variables: write
  - name: Record the onboarding inputs
    env:
      INPUT_REPO: ${{ inputs.repo }}
      INPUT_DOWNSTREAM: ${{ inputs.downstream }}
      INPUT_STRATEGY: ${{ inputs.strategy }}
      INPUT_WATCH_URL: ${{ inputs.watch_url }}
      INPUT_SCHEDULE: ${{ inputs.schedule }}
      INPUT_MODE: ${{ inputs.mode }}
      INPUT_INSTRUCTIONS: ${{ inputs.instructions }}
      INPUT_MANIFEST: ${{ inputs.manifest }}
      APP_CLIENT_ID: ${{ vars.APP_CLIENT_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
      GH_TOKEN: ${{ steps.onboard_app_token.outputs.token }}
      SDLC_GH_AW_DATA_HOME: /tmp/gh-aw-cli
      XDG_DATA_HOME: /tmp/gh-aw-cli
    run: |-
      set -euo pipefail
      mkdir -p /tmp/gh-aw/agent
      node --input-type=module -e 'import { writeFileSync } from "node:fs"; const e = process.env; writeFileSync("/tmp/gh-aw/agent/onboard-inputs.json", JSON.stringify({ repo: e.INPUT_REPO, downstream: e.INPUT_DOWNSTREAM, strategy: e.INPUT_STRATEGY, watch_url: e.INPUT_WATCH_URL, schedule: e.INPUT_SCHEDULE, mode: e.INPUT_MODE, instructions: e.INPUT_INSTRUCTIONS, manifest: e.INPUT_MANIFEST }, null, 2) + "\n");'
      args=(--repo "$INPUT_REPO")
      if [ -n "$INPUT_DOWNSTREAM" ]; then args+=("--downstream=$INPUT_DOWNSTREAM"); fi
      if [ -n "$INPUT_STRATEGY" ]; then args+=("--strategy=$INPUT_STRATEGY"); fi
      if [ -n "$INPUT_WATCH_URL" ]; then args+=("--watch-url=$INPUT_WATCH_URL"); fi
      if [ -n "$INPUT_SCHEDULE" ]; then args+=("--schedule=$INPUT_SCHEDULE"); fi
      if [ -n "$INPUT_MODE" ]; then args+=("--mode=$INPUT_MODE"); fi
      if [ -n "$INPUT_INSTRUCTIONS" ]; then args+=("--instructions=$INPUT_INSTRUCTIONS"); fi
      if [ -n "$INPUT_MANIFEST" ]; then args+=("--manifest=$INPUT_MANIFEST"); fi
      node node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs "${args[@]}"
safe-outputs:
  github-app:
    client-id: ${{ vars.APP_CLIENT_ID }}
    private-key: ${{ secrets.APP_PRIVATE_KEY }}
  threat-detection:
    continue-on-error: false
  create-pull-request:
    title-prefix: "chore(onboard): "
    labels:
      - automated
      - sdlc-onboard
      - needs-review
    draft: false
    branch-prefix: sdlc/
    preserve-branch-name: true
    recreate-ref: true
    close-older-pull-requests: true
    close-older-key: sdlc-onboard
    allowed-files:
      - "*.yaml"
      - "*.yml"
      - instructions/**
    exclude-lock-yml: true
    protected-files:
      policy: blocked
      exclude: []
    auto-merge: false
    fallback-as-issue: true
    max: 1
tools:
  bash:
    - cat
    - date
    - find
    - git
    - grep
    - head
    - ls
    - node
    - tail
    - wc
  edit: {}
jobs:
  detection:
    if: needs.agent.result == 'success'
  safe_outputs:
    if: needs.agent.result == 'success'
---

# Onboard a repository into the fleet

Add one repository to the fleet manifest. The dispatch inputs are recorded in `/tmp/gh-aw/agent/onboard-inputs.json`.

A step before you has already run the onboarding command on the runner, with the App credentials and the gh-aw CLI that this sandbox does not have: `node node_modules/ai-sdlc-factory/bin/sdlc-onboard.mjs --repo <repo>` with the `repo` input, and `--downstream`, `--strategy`, `--watch-url`, `--schedule`, `--mode`, `--instructions` and `--manifest` for every input that was not empty. The command also accepts the repository as a positional `<owner/repo>`. Do not run it again.

1. The command inspected the repository and wrote its project and edge entries to the manifest and its instructions to `instructions/<projectKey>.md`. Look at what it changed with `git status` and `git diff`, and check that it matches the repository in the inputs file.
2. If the manifest and the instructions are as they were, there is nothing to propose: call `noop` and stop.
3. Commit the manifest and instruction files, and only those, to the working branch and call `create_pull_request`.

Do not edit generated workflow files: the command may have regenerated some of them, and they stay out of the pull request. Never merge. The pull request is created only through the safe output.
