# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor release may break the manifest schema; every break is listed under **Breaking**, with the steps to follow under **Migration**.

## [Unreleased]

### Fixed

- **The history scan of the leak guard passes on `main` again.** Nine findings in published commits (the title of a merge, a test comment and an invented issue number) were reviewed and waived. An entry of `tools/leak-guard/allow.json` can now name the commits it waives (`commits`), so a reviewed exception for one published commit does not weaken the rule for the tree or for later commits.

## [0.3.2] - 2026-12-26

Patch release for runs that reported the wrong result: a pull request that could not be published, an AI adaptation that could not do its task, and a dry run that published or hid a failure. The manifest does not change; run `sdlc-reconcile` to regenerate the workflows. This is the first release under the Apache-2.0 license.

### Changed

- **A pull request that cannot be published fails the run.** Drift and implementation workflows render `fallback-as-issue: false`. When the target repository refuses the push (a ruleset on the branch, or the branch that a run of the same day pushed), when the patch is over the size limit, or when the pull request cannot be opened after its branch was pushed, `safe_outputs` fails, `escalate_failure` opens or updates the `[sdlc-failure]` issue, and the failed run is never a baseline, so the next run lists the same items again. Before, gh-aw filed the changes as an issue and counted the push as a success (`code_push_failure_count` stayed `0`), so the run ended green and became the baseline of the next one, and the items that it had applied never reached a work list again. A second run on the same day as one that opened a pull request now fails and escalates instead of filing an issue; nothing that it found is lost. A pull request that could not be opened after its push leaves its `sdlc/` branch behind. A drift report requested alongside a pull request now depends on that pull request's safe-output ID, so gh-aw cannot create an orphaned report after a refused push; an issue-only run remains independent.
- **The escalation issue names a refused push.** The `escalate_failure` step passes the `code_push_failure_errors` output of `safe_outputs` to `escalate-gate-failure.mjs` through the environment (`PUBLICATION_ERROR`, `--publication-error`), and the issue quotes it on one line. The zero-install fallback includes the same sanitized, single-line error when checkout, installation or the primary script failed. When no step of the agent job failed, the failing command is the failed step of `safe_outputs` if the primary script can read it. A `|` in a table cell is escaped.
- **Drift and implementation prompts name the shell allowlist.** For an engine that enforces one, the prompt lists the commands that the agent may run (for Copilot, `tools.bash` and the commands that gh-aw adds to it when it compiles the lock), warns that a command substitution inside a quoted string has been refused even when its commands are allowed, and routes reading, listing, searching and writing files to the built-in tools. A live run had ended on repeated refusals of commands that the agent did not know were missing.

### Added

- **Redirects that the agent cannot follow are reported.** When a watched URL, an older page it names, or a cited page redirects outside the agent's effective `network.allowed` hosts (watched, cited and the effective static OTLP endpoint host, including fleet and project overrides, and their subdomains), `snapshot-watch-sources.mjs` records a limitation in `manifest.json`, prints a warning annotation, lists the redirect under `unreachableRedirects` in `changes.json` and adds a `## Redirects that the agent cannot follow` section to `changes.md`. The fix is to watch the URL on its final host, or, for a cited page, add the final host to `citedPages.hosts` so that `extractCitations()` does not filter it out; updating the citation to that host is optional.

### Fixed

- **A dry run of a cascade publishes nothing, and its result says whether the real run would have passed.** Only the two custom jobs of a cascade workflow looked at `dry_run`, so an agent that called `create_pull_request` in a dry run opened a real pull request that the sync state never recorded. The mechanical prompt did not mention dry runs at all. `safe_outputs` and `conclusion` now also require that the run is no dry run, as they already do in drift workflows, and both prompts tell the agent to leave its changes uncommitted and to call `noop`. A new post-step fails the dry run when the agent reported that it could not do the task or committed anyway, and otherwise commits the changes in the job's checkout, so that the checks after it read them as they read the commit of a real run ([what a dry run does not check](docs/architecture.md#cascades-and-the-immutable-gates)). A mechanical cascade refuses a `dry_run` that is not empty, `true` or `false`, as an AI-adaptation cascade already did.
- **An AI-adaptation run that could not do its task is a failure, not a no-op.** An agent that committed nothing and reported `report_incomplete` or a missing tool was recorded as "nothing to adapt", so the upstream commit counted as handled and was never tried again. `finalize_poll_state` now reads what the agent reported (`AGENT_OUTPUT_TYPES`): such a run is one failure of the target, opens the `[sdlc-failure]` issue, and is dispatched again. The prompt asks an agent that has nothing to adapt to call `noop`, because gh-aw marks a run that ends without any output as incomplete.
- **A cascade accepts allowed files with accents or other non-ASCII letters in their names.** Git printed such a name quoted and escaped, so the check of the allowed files refused it and the run failed.
- **License metadata matches `LICENSE` and `package.json`: Apache-2.0.** The README, `aw.yml` and their package tests no longer say MIT.

## [0.3.1] - 2026-12-05

Patch release fixing the Copilot SDK startup crash in drift and implementation workflows and adding fine-grained upkeep controls for model separation, per-project protected-file exclusions, and clean code-quality scanning. Every new manifest key is optional; two new semantic checks (`protected-files-workflow-path` and `protected-files-dot-folder-prefix`) tighten validation of `protectedFilesExclude` entries that would expose `.github/workflows` or silently have no effect in gh-aw.

### Fixed

- **Copilot SDK workflows (`drift-*` and `implement-*`) no longer crash with `Cannot find module 'undici'`.** `gh-aw` installs `@github/copilot-sdk` and `undici` into `${GITHUB_WORKSPACE}/node_modules` before `pre-agent-steps`, and the factory install step's `npm ci --ignore-scripts` previously wiped `node_modules` and deleted them before the SDK driver started. Workflows running with `engine.copilot-sdk: true` now stash pre-existing `node_modules` into `${RUNNER_TEMP}` across `npm ci --ignore-scripts` and merge missing packages (`undici`, `@github/copilot-sdk`, scoped packages, and `.bin` entries) back without overwriting workspace lockfile dependencies.
- **`sdlc-onboard.md` bounds onboarding PRs with `allowed-files`.** Because `gh-aw v1.2.2` merges `aw.json`'s `protected_files.exclude` into every compiled handler, `sdlc-onboard.md` now pins `protected-files: { policy: blocked, exclude: [] }` together with explicit `allowed-files` (`["*.yaml", "*.yml", "instructions/**"]`, plus the manifest's path when nested in a subdirectory and any existing project's `instructionsFile` outside `instructions/`), keeping `package.json` and unrelated files unreachable from onboarding PRs even when excluded for fleet drift.
- **`src/drift/scan-code-quality.mjs` skips vendored libraries, built static assets, and minified/generated bundles.** Directories such as `vendor`, `third_party`, `third-party`, `bower_components`, `jspm_packages`, `dist-catalog`, `obj`, `.next`, `.nuxt`, `.svelte-kit`, `.astro`, `.playwright`, `.sandbox`, `.turbo`, `.vite`, and `storybook-static`, vendored static paths (`wwwroot/{lib,scripts,dist,vendor}`, `{public,static}/**/{assets,vendor,dist,build}`, `bin/{Debug,Release}`), `*.min.*`, `*.bundle.*`, `*.d.ts`, `*.generated.*`, `*.g.{cs,vb}`, `*.designer.{cs,vb}`, and single-line compiled bundles are skipped (and minified-skipped files are excluded from `scanned.bytes`) so the 25-item work list reflects first-party source code.

### Added

- **`projects[].driftAudit.protectedFilesExclude`**: per-project exclusions (including rooted subdirectory globs such as `/.github/agents/**`, `/.github/skills/**`, and `/.github/prompts/**`) merged with top-level `protectedFilesExclude` on that project's `drift-*` and `implement-*` workflows only, never leaking into `aw.json`, `sdlc-onboard.md`, other projects, or cascade edges.
- **`protected-files-workflow-path` and `protected-files-dot-folder-prefix` validation rules**: refuse any `protectedFilesExclude` entry (at top level, project, or edge) whose literal path or glob could match `.github/workflows` or bare `.github` (preserving the non-negotiable workflow-modification barrier), and refuse unrooted multi-segment dot-folder prefixes such as `.github/agents/` with guidance to use a rooted glob (`/.github/agents/**`).
- **`detectionModel`** (at top level, `projects[].driftAudit.detectionModel`, and `dependencyEdges[].detectionModel`): renders `safe-outputs.threat-detection.engine: { id, model }` using the workflow's active engine id so a high-capability `model` (such as `opus`) on the agent job can pair with a dedicated threat-detection model (such as `detection`) without exceeding `detectionMaxAiCredits`.

### Changed

- **Drift operating rules clarify the open-PR skip carve-out:** when registration instructions explicitly keep protected-file proposals out of `## Recommended` (reporting them as ready-to-apply diffs in another section), the agent follows those instructions without creating a handoff loop.

## [0.3.0] - 2026-12-03

A new kind of module is onboarded from a data-only marker file, the generated workflows can export OpenTelemetry spans and cap the AI credits that they use, the onboarding workflow runs its command itself, a failed install no longer loses the failure issue, and the two upkeep strategies that were only a paragraph of guidance now build a work list from the target checkout. The gh-aw floor moves to 1.2.2, which breaks the reconcile request. Every new manifest key is optional.

### Breaking

- **The gh-aw floor is 1.2.2.** It is the first stable release with the AI-credit guardrails and the OpenTelemetry export that this release configures.
  - `securityBaseline.minGhAwVersion` of the reconcile request must be `"1.2.2"`: the reconciler refuses any other value with `request-invalid-value`, and a `ghAwVersionPin` that is not a version or is lower than the baseline with `request-version-pin`. The request that `sdlc-bootstrap` and `sdlc-onboard` build, [`docs/api.md`](docs/api.md) and `examples/request.reference.json` carry the new value.
  - `sdlc-bootstrap` and `sdlc-onboard` stop when the gh-aw that they find is older than 1.2.2.
  - A request file that you keep, with `"minGhAwVersion": "1.0.1"` and `"ghAwVersionPin": ">=v1.0.1"` (the reference request in the tests of an orchestrator, for example), is refused by this release until both values are raised.

### Added

- **The Module Preset Protocol.** A module repository ships a data-only marker file at its root, `.sdlc-module.yaml` or `.sdlc-module.json` (`sdlc-module/v1`, validated against [`schemas/sdlc-module.schema.json`](schemas/sdlc-module.schema.json)), that says how `sdlc-onboard` onboards it: its `moduleType`, `projects`, `dependencyEdges` and `verifyCommands`, and optionally `publishHooks` and `memoryPackPath`. Onboarding reads the marker through the reader that inspects the repository, only ever parses it as data, and writes nothing to the repository and runs nothing of it. What the marker defines wins over what the inspection infers, and a flag on the command line wins over the marker. A marker that cannot be used (unreadable, not valid YAML or JSON, not valid against the schema, or holding the expression opener of GitHub Actions) is a warning that names the file, and the repository is onboarded as if it had none. A repository without a marker, an `aiam` repository included (`governance/policy.yaml`, `governance/upstream-sync.yaml`, `pyproject.toml`), is inspected as before.
- **`sdlc-ui-contract/v1`.** [`schemas/sdlc-ui-contract.schema.json`](schemas/sdlc-ui-contract.schema.json), published through the existing `ai-sdlc-factory/schemas/*` export, is the document that a module serves to a UI or to a static page: four read views (`summary`, `approvals`, `activity`, `metrics`) and the declarative descriptors of the bounded actions that a UI may trigger (`submit-intake`, `approve-pr`, `approve-deployment`, `request-changes`, `dispatch-router`, `reset-blocked`, `promote-release`, `set-autonomy-level`), each with its role, scope and input schema. The UI is never the authority: `securityAuthority` and the `authoritative` flag of every action are `false`, and a document for the static `github-pages-public` surface carries public data only, with no actions and no approvals.
- **`observability` and `budgets`**, at the top level, in `projects[].driftAudit` and in `dependencyEdges[]` (the narrower block is laid over the wider one field by field): OpenTelemetry export of the spans of a workflow (`observability.otlp`) and AI-credit guardrails for a run, for a day and for the threat-detection job (`budgets.maxAiCredits`, `maxDailyAiCredits`, `detectionMaxAiCredits`). They render as the gh-aw keys `observability.otlp`, `max-ai-credits`, `max-daily-ai-credits` and `safe-outputs.threat-detection.max-ai-credits`. The host of a static endpoint joins the network allowlist, and a header is never a value but the name of an Actions secret (`headerSecrets`): the rules `observability-endpoint-invalid` and `otlp-header-literal` refuse an endpoint with no hostname to name or with credentials in it, and a rendered header that holds a literal. `sdlc-bootstrap` also writes the fleet's blocks as the repository variables `GH_AW_DEFAULT_OTLP_ENDPOINT`, `GH_AW_DEFAULT_MAX_AI_CREDITS`, `GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS` and `GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS`, which gh-aw reads when a workflow sets none. See [FinOps and observability](docs/manifest.md#finops-and-observability).
- **An approved SCNS memory pack, read-only.** `projects[].memoryPack` and `dependencyEdges[].memoryPack` (`true` for `.scns/memory-pack.md`, or a path inside the repository) add a pre-agent step to the drift, implementation and cascade workflows. It copies a pack that a human approved, from the default branch of the target (the downstream, for an edge) or of the orchestrator, to a read-only file, and a section of the prompt tells the agent to read it as context and never to generate, edit or commit one. A repository without a pack is a clean no-op, and a link, a path that leaves the checkout and a file over 512 KB are skipped. See [SCNS memory pack](docs/manifest.md#scns-memory-pack).
- **The onboarding workflow runs the command itself.** `sdlc-onboard.md` now has the steps that run `sdlc-onboard` on the runner, before the agent container starts: the install of the factory (the same steps as every other agent job that runs a factory script, so a factory that is the workspace itself has none), an isolated gh-aw 1.2.2 CLI, an installation token of the GitHub App for the central repository and the repositories of the dispatch (`contents: read`, `actions-variables: write`), and the step that records the dispatch inputs and runs the command. The App key and the token are in the environment of that one step, never in `$GITHUB_ENV`, and the agent never sees them. The agent has no network and no `gh`: its prompt says that the command has run, and it reviews what the command wrote, commits the manifest and the instruction files and opens the pull request. gh-aw's strict mode refuses a token step without `repositories`, so one more step names them from the dispatch inputs.
- **A failure issue survives a failed install.** The `escalate_failure` job of every drift and implementation workflow, and the `finalize_poll_state` and `escalate_failure` jobs of every cascade workflow, end with a step that needs no `npm ci` and no node. When the checkout, the install or the script before it failed, that step uses `gh api` and `jq` to open the deduplicated `[sdlc-failure]` issue on the central repository, or to update the one that already names the same workflow and repository, so the same failure never opens a second issue. It writes only issues of the central repository, with the token of the job, and no repository variable or secret. In a cascade job the issue is shared with the script of the factory, which writes the body of the issue that it opens and records every later failure of it by a comment, so the step does not write over it: a run that the body or a comment of the issue already names is left alone (a run is named by its whole number), and a failure that the script did not record is added as a comment, as the script would, to an issue whose body the script wrote. The step edits the body only of an issue that it opened itself and that nothing else has been written to since.
- **Work lists for `dependency-and-pattern-modernization` and `code-quality-and-improvement-scan`.** A drift workflow with either strategy runs one more host step after the snapshot of the watched sources. It reads the target checkout without running any of it and without a network, and writes the work list of the strategy at the top of `sources/changes.md`, the file that the agent starts from; what the snapshot step wrote stays below it, between two markers.
  - `src/drift/scan-dependencies.mjs` reads `package.json`, `package-lock.json`, `pyproject.toml` and `requirements*.txt`, and keeps what every manifest declares in the watch index that the run uploads (`manifestDependencies`). It lists what was added, upgraded, downgraded and removed, and which `engines` and `requires-python` constraints changed, since the last successful run; the candidates for an upgrade or a pattern migration (floating and open-ended ranges, versions below 1.0, a package declared at two majors, a major upgrade since the last run, a lockfile that disagrees with its manifest); and the signals of the lockfile (deprecated packages, git and URL dependencies that are not pinned, packages installed at two majors).
  - `src/drift/scan-code-quality.mjs` lists at most 25 items (`--max-items`), chosen by category and then by path: source files that no test names or imports, a committed `.only` or `.skip`, `eval(` and `new Function(`, empty `catch` blocks, comments that mark unfinished work, and source files of more than 500 lines.

  See [upkeep strategies](docs/manifest.md#upkeep-strategies).
- **`aiam` repositories are onboarded first-class.** An `aiam` library is verified with the toolkit's own commands, its `governance/upstream-sync.yaml` names its upstream and provenance file, and an edge refuses an upstream other than the one that the instance names.

### Changed

- **Every drift workflow passes the `upkeepStrategy` of its project to `prepare-run`**, which records it as `upkeep_strategy`, an eighth key of `run-context.json`; called without the flag it writes the seven keys that it always wrote. The prompt fragments of the two strategies above, and the first paragraph of `## What changed since the last run` under them, describe the new work list; the guidance of `content-and-docs-sync` and `custom` is unchanged.
- **The compile retry covers gh-aw 1.2.2.** The reconciler compiles with a strict-only `aw.json` after the first refusal of `protected_files`. gh-aw 1.0.1 refused the key; 1.2.2 accepts it but refuses a pattern that starts with a slash, and the retry now recognises that refusal too. The committed `aw.json` keeps `protected_files`.
- **`installDirectories` may be empty for an edge that sets `pythonVersion`**: an instance that takes its toolkit from its engine block has no project to install at its root.

### Migration

1. Install gh-aw 1.2.2 or newer where `sdlc-bootstrap`, `sdlc-onboard` or `sdlc-reconcile` runs (`gh extension install github/gh-aw --pin v1.2.2` installs it), and raise `securityBaseline.minGhAwVersion` to `"1.2.2"` and `ghAwVersionPin` to `">=v1.2.2"` in any request file that you keep.
2. Point the dependency at the new tag, `github:<owner>/ai-sdlc-factory#v0.3.0`, and run `npm install` to refresh the lockfile.
3. Run `sdlc-reconcile` and commit the regenerated workflows and `.github/aw/actions-lock.json`. The drift workflows record their strategy in the run context, the workflows of the two strategies above and the onboarding workflow differ, the failure jobs of every drift, implementation and cascade workflow gain their fallback step, and the locks are compiled by gh-aw 1.2.2.
4. To use `observability` or `budgets`, set them in the manifest and run `sdlc-bootstrap` again to write the repository variables.

The first dependency scan after the upgrade says that it has no baseline, because the watch index of the previous run holds no `manifestDependencies`; the runs after it compare with the one before.

## [0.2.0] - 2026-11-24

The drift, implementation and AI-adaptation agents act on what they find instead of deferring it, and the manifest gains a policy, a model and a sandbox for them. Every new key is optional.

### Added

- **`projects[].driftAudit.changePolicy`**: which changes the drift and implementation agents of a project make themselves, and which they leave for a human. One of:
  - `corrections-only` (the default): only corrections, where a corroborated source contradicts the repository. Source-backed additions (content that the sources announce and the repository does not cover yet) and judgement calls are applied by neither workflow.
  - `corrections-and-additions`: also additions, such as a new feature, setting, limit or retirement that deserves a lab step, a slide or a reference note. Judgement calls stay for a human.
  - `judgement-and-flag`: also judgement calls. A pull request that makes one has a `## Judgement calls — review these` heading that lists each of them with the files changed, the source and the alternatives considered.

  See [change policies](docs/manifest.md#change-policies).
- **`## For a human` in the drift report**, under `corrections-only` and `corrections-and-additions`: a list of what the policy leaves for a reviewer. It is omitted when it would be empty, and the drift run files a report for it even when nothing else qualifies. The implementation workflow leaves it alone: a report with nothing under `## Recommended` or `## Could not confirm` ends without a pull request.
- **`projects[].driftAudit.model` and `dependencyEdges[].model`**: the model of the agent, rendered as the `model` field of the gh-aw engine object (`engine: { id: copilot, model: opus }`), whichever engine the request selects. The implementation workflow of a project uses the model of its drift workflow. Without the key nothing is rendered and the engine chooses its own, as before.
- **`dependencyEdges[].agentSandbox.bashCommands`**: executables, as bare names, that the agent of the edge's cascade workflow may run besides its default list. The `drift-bash-command-forbidden` rule now refuses `curl`, `gh` and `wget` here too.

### Changed

- **The drift and implementation prompts agree on what is actionable.** A drift report used to list additions and judgement calls under `## Recommended`, which starts an implementation run, and that run was told to leave exactly those alone. Both prompts are now rendered from the policy of the project, so `## Recommended` holds what the implementation applies. With no `changePolicy`, additions and judgement calls move from `## Recommended` to the new `## For a human`.
- **The `content-and-docs-sync` guidance** now reads "keep them in step with what a corroborated source supports", where it said "update only what a corroborated source contradicts": the policy decides what that covers, not the guidance. A project that keeps its own `prompts/drift/strategy-content-and-docs-sync.md` is unchanged.
- **The implementation run opens every source.** It opens the source of every `## Recommended` and `## Could not confirm` item before it decides the item, and leaves one undecided only on a fetch failure whose error it quotes. It used to be allowed to skip an item whose page it had not opened, as long as it said so.
- **The agent of an AI-adaptation cascade may run `cd`**, which its prompt tells it to start its commands with, and its prompt now says that the shell refuses a redirection or a heredoc, so files are written with the edit tool.

### Fixed

- **`sdlc-bootstrap` and `sdlc-onboard` accept a manifest or an `--instructions` file reached through a symbolic link or a Windows 8.3 short path.** They compared the working copy that git reports, which is canonical, with the path as it was given, and refused such a file as outside the repository (`manifest-path-invalid`, or `--instructions … names a file outside the working copy`). Both paths are now resolved to their canonical form first.

### Migration

Existing manifests remain schema-valid without edits, and the default `changePolicy` (`corrections-only`) applies to every upkeep strategy. A project whose instructions ask its agents for more than corrections (new content, upgrades, improvements) sets `changePolicy: corrections-and-additions`, or `judgement-and-flag` to have them make judgement calls as well.

Run `sdlc-reconcile` and commit the regenerated workflows: the prompts and lock metadata of the drift, implementation and AI-adaptation workflows differ, and the locks of the AI-adaptation workflows also allow `cd`.

## [0.1.0] - 2026-11-19

The first release: the renderer, the reconciler and the bootstrap and onboarding commands, packaged as an npm dependency that an orchestrator repository installs at a release tag.

### Added

- **The package.** `ai-sdlc-factory` is installed as a git dependency (`github:<owner>/ai-sdlc-factory#v0.1.0`); the lockfile pins the commit. It installs three commands: `sdlc-bootstrap`, `sdlc-onboard` and `sdlc-reconcile`, which renders and compiles the workflows from a request file.
- **The `factory` manifest block** (`package`, `source`, `private`, `dir`): where the factory runs from and how a job installs it. With no block, the factory is taken to be in the repository itself. With `private: true`, every job that installs the factory first mints a read token for that one repository from the GitHub App and installs under three `GIT_CONFIG_*` URL rewrites in the environment of that step; with `private: false` the install step is a plain `npm ci --ignore-scripts`. `sdlc-bootstrap` requires the App to be installed on a private factory repository. New reconciler rules: `factory-source-required`, `factory-dir-invalid` and `factory-dependency-missing`. See [Installing a private factory](docs/private-engine.md).
- **`SDLC_MANIFEST`**: the manifest can live at any workspace-relative `.yaml` or `.yml` path. The reconciler passes it on to the rendered steps that read the manifest when it is not `sdlc.yaml`.
- **Public API**: `ai-sdlc-factory/script-kit` (for the scripts of an orchestrator), `ai-sdlc-factory/drift-lib` (the part that can be staged read-only), `ai-sdlc-factory/reconcile` (`renderFleet`, `reconcile`, `checkRendered`, `buildAcks`), `ai-sdlc-factory/schemas/*` and `ai-sdlc-factory/package.json`. See [Public API](docs/api.md).
- **Manifest keys** that keep the conventions of your fleet in its manifest, not in the factory:
  - `dependencyEdges[].syncScopes`: free-form scope ids (`both` stays the default);
  - `dependencyEdges[].preflightChecks` (`scope`, `classifier`, `noopAction`) and `dependencyEdges[].logProvenance`;
  - `dedupe` (fleet-wide, or `projects[].driftAudit.dedupe` for one project): the branch prefixes and labels of the target repositories' own scheduled workflows;
  - `projects[].driftAudit.stagedScripts`: the scripts that are staged read-only for a verify command;
  - `dependencyEdges[].nodeVersion` and `dependencyEdges[].setupSteps`;
  - `dependencyEdges[].immutableGates.generatedPaths`;
  - `dependencyEdges[].adaptation.helpers` (opaque data for your helper scripts, read with `helperSection`) and a free-form `adaptation.pullRequestResult` map;
  - `prompts.reportExamples` and `prompts.pullRequestBodyItems`;
  - `onboarding.provenanceNames`;
  - `state.dialect`.
- **Sync state dialect.** The fourth field of the state variable has two spellings: `downstreamMainSha`, which the factory uses, and the legacy `portfolioMainSha`. The factory reads either, writes the one that it read (`state.dialect: preserve`, the default), and converts a variable only when you set `state.dialect: downstream`. New variables are seeded with the legacy name unless you set `downstream`. See [Architecture](docs/architecture.md#the-state-dialect).
- **Leak guard** (`tools/leak-guard`): generic rules and a SHA-256 digest denylist, over the tracked tree (`--tree`), the whole history including commit metadata and the name, tagger and message of every tag (`--history`), or as counts (`--report`). It runs in `npm test` and in CI. It finds a term:
  - in the spellings that code has: any case, any separator or none, camelCase, with digits attached, and glued to other letters;
  - when a line break cuts it in two, in a file, in a commit or tag message and in a diff;
  - when it is percent-encoded, written as a `\u` or `\x` escape or as an HTML entity, up to two layers deep;
  - in the printable strings of a binary file, and of a binary blob in the history.

  The denylist holds no e-mail address, because the generic rules stop every one. An exception for a token-shaped constant in a file names the lines that it waives.
- **`tools/render-diff.mjs`**: a harness that proves that two renders of one fleet (or two sets of compiled locks) differ only by the classes that a change is allowed to make, each class counted against its own pattern. It understands the validator comparison of a staged script in both of its spellings, the one that names the factory's sources in the repository's own `src/` and the one that names a directory of its own, at every stage.
- **`aw.yml` and `payload/`**: the repository is a gh-aw package whose mapping include installs a seed of the onboarding workflow, rendered by the factory's own `renderOnboardPayload()` and regenerated with `node tools/update-payload.mjs`.
- **`examples/`**: a synthetic reference preset, built to exercise every feature of the factory, whose committed workflows are the golden output of the renderer; `node tools/update-examples.mjs --compile` regenerates it.
- **CI** (`.github/workflows/ci.yml`): tests on Linux with Node.js 22 and 24 for every push, pull request, release tag and manual run, and on Windows with Node.js 24 for pull requests, release tags and manual runs (a push to `main` leaves out Windows, the slowest leg), the leak guard, the examples drift check with the real gh-aw, a packaging check and a consumer smoke test.
- **Documentation**: README, manifest reference, architecture, private-factory install and public API.

### Deprecated

- `--portfolio`, the old name of `--downstream` in `verify-immutable-gates`. It is still accepted, with a notice on standard error, until 0.3.0; giving both is a usage error.
- Reading `portfolioMainSha`, the `state` block and the state dialect, until 1.0.0.
