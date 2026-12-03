// The upkeep strategies of a drift workflow (SPEC-02 AC14, SPEC-07 AC14-AC16): which ones exist, and which of them have a work list that a scanner builds from the target checkout.
//
// The list is the `upkeepStrategy` enum of schemas/sdlc.schema.json (a test holds the two equal). `custom` is the strategy that adds no guidance of its own; the other three are built in.

export const UPKEEP_STRATEGIES = Object.freeze(["content-and-docs-sync", "dependency-and-pattern-modernization", "code-quality-and-improvement-scan", "custom"]);

/**
 * The scanners of the strategies that have one. A drift workflow runs the scanner of its project's strategy as a pre-agent step, after the step that snapshots the watched sources
 * (which writes `sources/changes.md`) and before the step that uploads the watch index (which keeps `sources/watch-index.json` for the next run), because the scanner writes to
 * both files. `previous` says whether the scanner compares with the watch index of the last run (`--previous`).
 */
export const STRATEGY_SCANNERS = Object.freeze({
  "dependency-and-pattern-modernization": Object.freeze({ step: "Build dependency and pattern modernization work list", script: "src/drift/scan-dependencies.mjs", previous: true }),
  "code-quality-and-improvement-scan": Object.freeze({ step: "Build code quality and improvement work list", script: "src/drift/scan-code-quality.mjs", previous: false }),
});
