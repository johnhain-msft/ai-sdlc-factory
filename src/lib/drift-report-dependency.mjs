// Embedded by the renderer in the drift safe-outputs job: it needs only Node, not the factory checkout.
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
