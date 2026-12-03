#!/usr/bin/env node
// A hermetic stand-in for jq, for the tests that run the zero-install fallback of the failure escalation on a machine that has none (the tests use the real jq when there is
// one on PATH). It supports exactly the four programs that the fallback runs, matched by their text, each on standard input, and refuses anything else with exit code 3 so that a
// change of the script cannot pass here unnoticed:
//   jq -c --arg title <t> '[.[] | select(.title == $title and (has("pull_request") | not))] | first // empty'    the first issue of the title that is not a pull request, compact; nothing when none
//   jq 'length'                                                                                               the length of an array
//   jq -r '.number'                                                                                           a field of an object, raw
//   jq -r '.body // ""'                                                                                       a string field, raw, "" when it is null
import fs from "node:fs";

const args = process.argv.slice(2);
const refuse = (message) => {
  process.stderr.write(`jq stand-in: ${message}: jq ${args.join(" ")}\n`);
  process.exit(3);
};

const program = args.at(-1);
const flags = args.slice(0, -1);
const stdin = fs.readFileSync(0, "utf8");
let input;
try {
  input = JSON.parse(stdin);
} catch (error) {
  process.stderr.write(`jq: error (at <stdin>:0): ${error.message}\n`);
  process.exit(2);
}

const FIRST = '[.[] | select(.title == $title and (has("pull_request") | not))] | first // empty';
if (program === FIRST) {
  if (flags.length !== 4 || flags[0] !== "-c" || flags[1] !== "--arg" || flags[2] !== "title") refuse("unsupported options");
  const title = flags[3];
  const found = input.find((issue) => issue.title === title && !Object.hasOwn(issue, "pull_request"));
  if (found !== undefined) process.stdout.write(`${JSON.stringify(found)}\n`);
} else if (program === "length" && flags.length === 0) {
  process.stdout.write(`${Array.isArray(input) ? input.length : Object.keys(input).length}\n`);
} else if (program === ".number" && flags.join(" ") === "-r") {
  process.stdout.write(`${input.number}\n`);
} else if (program === '.body // ""' && flags.join(" ") === "-r") {
  process.stdout.write(`${input.body ?? ""}\n`);
} else {
  refuse("unsupported program");
}
