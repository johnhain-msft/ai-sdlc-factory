// Deterministic synthesis of the sdlc.yaml entries from the inspections (AC46-AC49). S5 never invents a command,
// a reviewer or a path: every value comes from the inspection, from a flag, or is the empty value of its type
// (and a field that none of them can supply is reported as missing instead).
//
// A repository that ships a module marker (.sdlc-module.yaml or .sdlc-module.json, see module-presets.mjs) has its `modulePreset` on the inspection. The marker's presets are
// a source of values like the inspection is, and they win over it field by field (and over the aiam detection, which is the older one), except for a value that a flag gives.

import { POLL_STATE_VAR_PREFIX } from "./actions-variables.mjs";
import { edgePresetFor, projectPresetOf } from "./module-presets.mjs";
import { deriveProjectKey, inferWatchKind, parseWatchUrl, slugOf } from "./validators.mjs";

/**
 * The upkeep schedule of a project onboarded without --schedule: Mondays at 06:23 UTC. Not on the hour, because GitHub delays scheduled runs when load
 * is high, and most at the start of every hour, and may drop them; GitHub's documentation advises another minute of the hour.
 */
export const DEFAULT_SCHEDULE = "23 6 * * 1";
export const CONTEXT7_SERVER = Object.freeze({ command: "npx", args: Object.freeze(["-y", "@upstash/context7-mcp@latest"]) });
export const MODERNIZATION = "dependency-and-pattern-modernization";

/** `auto` resolves deterministically (AC47), to the strategy of the module marker's project preset when it has one; any other value is returned unchanged. */
export function resolveStrategy(requested, { watchUrls, inspection }) {
  if (requested !== "auto") return requested;
  const declared = projectPresetOf(inspection.modulePreset)?.upkeepStrategy;
  if (declared !== undefined) return declared;
  if (watchUrls.length > 0 || inspection.provenanceFiles.length > 0) return "content-and-docs-sync";
  if (inspection.packageManifests.length > 0) return MODERNIZATION;
  return "code-quality-and-improvement-scan";
}

/** The projectKey of a repository slug. */
export const projectKeyOf = (repoSlug) => deriveProjectKey(repoSlug.slice(repoSlug.indexOf("/") + 1));

const mcpServersFor = (strategy) => (strategy === MODERNIZATION ? { context7: { command: CONTEXT7_SERVER.command, args: [...CONTEXT7_SERVER.args] } } : {});

/**
 * The watchUrls entry of a URL of a module marker, as a --watch-url value would give it. A URL that --watch-url would refuse (http, say) is still written, with the label and the
 * kind that its text gives: the reconciler is the one that judges a watched URL of an enabled project, and says why when it refuses one.
 */
function markerWatchEntry(url) {
  try {
    return parseWatchUrl(url);
  } catch {
    return { url, label: url, kind: inferWatchKind(url) };
  }
}

/**
 * One projects[] entry. The inspected repository is enabled; a downstream hub is synthesized with `enabled: false` and no
 * instructions file, so that it does not gain an unrequested drift workflow. The project preset of the module marker (the first entry of its projects) supplies
 * the schedule, the watched URLs, the package manifests, the instructions, the draft flag, the change policy, the model and the agent sandbox, and the marker's
 * memory pack path (the preset's own first) becomes `memoryPack`: all but the last unless the flag of the same name was given (`explicit` holds the names of the flags that were).
 */
export function synthesizeProject({ inspection, strategy, watchUrls = [], schedule, instructions = "", instructionsFile = null, enabled = true, explicit = new Set() }) {
  const projectKey = projectKeyOf(inspection.repo);
  const preset = projectPresetOf(inspection.modulePreset);
  const watched = explicit.has("watch-url") || watchUrls.length > 0 || preset?.watchUrls === undefined ? watchUrls : preset.watchUrls.map(markerWatchEntry);
  const inline = explicit.has("instructions") || instructions !== "" ? instructions : (preset?.instructions ?? "");
  const memoryPack = preset?.memoryPackPath ?? inspection.modulePreset?.memoryPackPath;
  return {
    projectKey,
    repo: inspection.repo,
    defaultBranch: inspection.defaultBranch,
    deconflictInRepoSchedules: "none",
    deconflictWorkflowIds: [],
    driftAudit: {
      enabled,
      schedule: schedule ?? preset?.schedule ?? DEFAULT_SCHEDULE,
      upkeepStrategy: strategy,
      instructions: inline,
      instructionsFile,
      knowledgeSources: {
        watchUrls: watched.map((entry) => ({ url: entry.url, label: entry.label, kind: entry.kind })),
        packageManifests: [...(preset?.packageManifests ?? inspection.packageManifests)],
        mcpServers: mcpServersFor(strategy),
      },
      buildCommands: [...inspection.buildCommands],
      verifyCommands: [...inspection.verifyCommands],
      draft: preset?.draft ?? false,
      reviewers: inspection.codeowners.individuals.slice(),
      ...(preset?.changePolicy === undefined ? {} : { changePolicy: preset.changePolicy }),
      ...(preset?.model === undefined ? {} : { model: preset.model }),
      ...(preset?.agentSandbox === undefined ? {} : { agentSandbox: structuredClone(preset.agentSandbox) }),
    },
    ...(memoryPack === undefined ? {} : { memoryPack }),
  };
}

/**
 * `--mode auto` resolves to the mode of the module marker's edge preset when it has one; else to mechanical when the downstream manifest has exactly one script named import:*,
 * or when the downstream is an aiam library that carries its own import command (`aiam sync-upstream`); else to ai-adaptation.
 */
export function resolveMode(requested, downstream, edgePreset = null) {
  if (requested !== "auto") return requested;
  if (edgePreset?.mode !== undefined) return edgePreset.mode;
  return downstream.importScripts.length === 1 || (downstream.aiam?.importCommands?.length ?? 0) > 0 ? "mechanical" : "ai-adaptation";
}

/** The glob that bounds what the cascade may edit: the provenance file's directory, or the file itself at the repository root. */
export function allowedFilesFor(provenanceFile) {
  const slash = provenanceFile.lastIndexOf("/");
  return slash === -1 ? [provenanceFile] : [`${provenanceFile.slice(0, slash)}/**`];
}

/**
 * One dependencyEdges[] entry from the inspected (upstream) repository to the downstream repository.
 * @returns {{ edge: object|null, missing: string[], baselineSource: string, notes: string[] }}
 *   `missing` lists the required fields that neither the inspection nor the flags can supply; `edge` is null then.
 */
export function synthesizeEdge({ upstream, downstream, mode: requestedMode }) {
  const upstreamKey = projectKeyOf(upstream.repo);
  const upstreamSlug = slugOf(upstreamKey);
  const missing = [];
  const notes = [];

  // The module marker of the downstream describes the edges into it, each naming its upstream: the entry that names the upstream of this edge is the preset of the edge, and a
  // marker whose entries all name other upstreams refuses it. A preset wins over the aiam detection field by field: a preset that names the provenance file or the upstream
  // is not compared with what an aiam library's governance/upstream-sync.yaml says about them, and one that leaves them out falls back to it.
  const { preset: edgePreset, refused } = edgePresetFor(downstream.modulePreset, upstream.repo);
  if (refused !== null) {
    missing.push(
      `upstreamRepo (the module marker of ${downstream.repo} names ${refused.join(", ")} as its upstream, not ${upstream.repo}; onboard ${refused[0] ?? "the upstream that it names"}, or correct that file)`,
    );
  }

  let provenance;
  if (edgePreset?.provenanceFile !== undefined) {
    provenance = downstream.provenanceFiles.find((entry) => entry.path === edgePreset.provenanceFile) ?? null;
    if (provenance === null) missing.push(`provenanceFile (${edgePreset.provenanceFile}, named by the module marker of ${downstream.repo}, is not a file of ${downstream.repo} that can be read as JSON)`);
    else if (provenance.pointer === null) missing.push(`provenanceJsonPointer (${provenance.path} holds no 40-hex "commit" value${edgePreset.provenanceJsonPointer === undefined ? " key" : ` at ${edgePreset.provenanceJsonPointer}`})`);
  } else {
    provenance = downstream.provenanceFiles.length === 1 ? downstream.provenanceFiles[0] : null;
    if (downstream.provenanceFiles.length !== 1) {
      missing.push(
        `provenanceFile, provenanceJsonPointer and allowedFiles (${downstream.provenanceFiles.length === 0 ? "no provenance file" : `${downstream.provenanceFiles.length} provenance files`} found in ${downstream.repo}; exactly one is needed)`,
      );
    } else if (edgePreset?.provenanceJsonPointer !== undefined) {
      // a pointer without a file: it replaces the pointer that the inspection found in the one provenance file, and the commit that the inspection read stays only when it is the one at that pointer
      provenance = { ...provenance, commit: provenance.pointer === edgePreset.provenanceJsonPointer ? provenance.commit : null, pointer: edgePreset.provenanceJsonPointer };
    } else if (provenance.pointer === null) {
      missing.push(`provenanceJsonPointer (${provenance.path} holds no 40-hex "commit" key)`);
    }
  }
  // An aiam library names its provenance file in governance/upstream-sync.yaml, and the allowedFiles of its edge come from that name: an edge that tracked another
  // file (one that the name scan took for a provenance file) would disagree with them, so it is not synthesized.
  const named = downstream.aiam?.provenanceFile;
  if (edgePreset?.provenanceFile === undefined && typeof named === "string" && provenance !== null && provenance.path !== named) {
    missing.push(`provenanceFile (${named}, the provenance_file of governance/upstream-sync.yaml, is not in ${downstream.repo}; ${provenance.path} cannot stand in for it)`);
  }
  // The same file names the upstream that the library imports, and the commit in its provenance file belongs to that repository. An edge from any other repository (a typo,
  // a fork, a renamed upstream) would take that commit as its baseline in a repository that does not hold it, and would import what the library's own configuration does not
  // name, so it is not synthesized either. GitHub compares repository names without regard to case, and so does this. A library whose file names no valid upstream has
  // nothing to compare with (the inspection warned about it), and the upstream is the one that onboarding is given.
  const namedUpstream = downstream.aiam?.upstreamRepo;
  if (edgePreset?.upstreamRepo === undefined && refused === null && typeof namedUpstream === "string" && namedUpstream.toLowerCase() !== upstream.repo.toLowerCase()) {
    missing.push(
      `upstreamRepo (governance/upstream-sync.yaml of ${downstream.repo} names ${namedUpstream} as its upstream, not ${upstream.repo}; onboard ${namedUpstream}, or correct that file)`,
    );
  }

  let initialBaselineSha = null;
  let baselineSource = "";
  if (provenance?.commit) {
    initialBaselineSha = provenance.commit;
    baselineSource = `the commit recorded by the downstream provenance file ${provenance.path}`;
  } else if (upstream.headSha) {
    initialBaselineSha = upstream.headSha;
    baselineSource = `the head of ${upstream.repo}@${upstream.defaultBranch} at inspection time`;
  } else {
    missing.push("initialBaselineSha (the downstream provenance file records no commit and the upstream head could not be read)");
  }

  const reviewers = downstream.codeowners.individuals.slice();
  if (reviewers.length === 0) {
    missing.push(`reviewers (no individual owner in ${downstream.modulePreset?.codeownersPath ?? ".github/CODEOWNERS"} of ${downstream.repo}; a team cannot be requested as a reviewer)`);
  }
  const mode = resolveMode(requestedMode, downstream, edgePreset);
  // An aiam library names its import command, the files that the cascade may change, how the toolkit is installed and whether the cascade installs a project of the library
  // besides it (the inspection read them from its policy, its upstream-sync.yaml and its file list); every other downstream has no import command, and the edge's
  // allowedFiles are the directory of its provenance file. The preset of a module marker replaces each of them that it defines (an empty allowedFiles or setupSteps defines none).
  const importCommands = edgePreset?.importCommands ? [...edgePreset.importCommands] : downstream.aiam?.importCommands ? [...downstream.aiam.importCommands] : [];
  if (mode === "mechanical" && importCommands.length === 0) notes.push("importCommands is empty: add the command that imports the upstream into the downstream to sdlc.yaml");
  const installDirectories = edgePreset?.installDirectories ?? downstream.aiam?.installDirectories;
  const pythonVersion = edgePreset?.pythonVersion ?? downstream.aiam?.pythonVersion;
  const setupSteps = edgePreset?.setupSteps?.length ? edgePreset.setupSteps : downstream.aiam?.setupSteps;
  const memoryPack = edgePreset?.memoryPackPath ?? downstream.modulePreset?.memoryPackPath;

  if (missing.length > 0) return { edge: null, missing, baselineSource, notes };
  return {
    edge: {
      edgeId: upstreamKey,
      upstreamRepo: upstream.repo,
      upstreamKey,
      upstreamSlug,
      upstreamDefaultBranch: upstream.defaultBranch,
      initialBaselineSha,
      downstreamRepo: downstream.repo,
      mode,
      schedule: null,
      onCommitOnlyAdvance: "noop",
      stateVariable: `${POLL_STATE_VAR_PREFIX}${upstreamSlug}`,
      provenanceFile: provenance.path,
      provenanceJsonPointer: provenance.pointer,
      branchName: `sdlc/cascade-${upstreamKey}`,
      closeOlderKey: `sdlc-cascade-${upstreamKey}`,
      reviewers,
      // [] (not absent) when a setup step installs the toolkit and the library has no Python project at its root: the Python setup of a cascade runs `pip install -e ".[dev]"` in
      // every install directory of the edge, and that fails where there is no project to install. The port in `aiam sdlc-preset` (sdlc_preset.py) has to give the same field.
      ...(installDirectories ? { installDirectories: [...installDirectories] } : {}),
      ...(pythonVersion ? { pythonVersion } : {}),
      ...(edgePreset?.nodeVersion === undefined ? {} : { nodeVersion: edgePreset.nodeVersion }),
      ...(setupSteps?.length ? { setupSteps: setupSteps.map((step) => ({ ...step })) } : {}),
      importCommands,
      preflightCommands: edgePreset?.preflightCommands ? [...edgePreset.preflightCommands] : [],
      acceptCommands: edgePreset?.acceptCommands ? [...edgePreset.acceptCommands] : [],
      buildCommands: edgePreset?.buildCommands ? [...edgePreset.buildCommands] : [...downstream.buildCommands],
      verifyCommands: edgePreset?.verifyCommands ? [...edgePreset.verifyCommands] : [...downstream.verifyCommands],
      adaptationInstructions: edgePreset?.adaptationInstructions ?? "",
      allowedFiles: edgePreset?.allowedFiles?.length ? [...edgePreset.allowedFiles] : downstream.aiam?.allowedFiles ? [...downstream.aiam.allowedFiles] : allowedFilesFor(provenance.path),
      protectedFilesExclude: [],
      autoMerge: false,
      immutableGates: { zeroDiffPaths: [] },
      ...(edgePreset?.model === undefined ? {} : { model: edgePreset.model }),
      ...(edgePreset?.agentSandbox === undefined ? {} : { agentSandbox: structuredClone(edgePreset.agentSandbox) }),
      ...(memoryPack === undefined ? {} : { memoryPack }),
    },
    missing,
    baselineSource,
    notes,
  };
}
