## Upkeep strategy: code-quality-and-improvement-scan

Scan the target's code for quality improvements and produce suggestions; a project may open them as draft pull requests.

Before you started, a read-only scan of the target's code wrote the work list for this strategy to `/tmp/gh-aw/agent/sources/changes.md`: numbered items under `## Test coverage gaps`, `## Static-analysis findings` and `## Lint and maintainability debt`, a bounded number of them, chosen by category priority and then by path. The scan is pattern-based and ran none of the target's code, so every item is a lead: read the code before you act on it, and treat an item that turns out to be no problem as not relevant. Resolve the items that this project's own build and verify commands can check, and list the others in the drift report. An implementation run has no such file: it starts from the drift report, which carries the items of that list.
