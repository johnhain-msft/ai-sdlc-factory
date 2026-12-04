#!/usr/bin/env node
// A hermetic stand-in for `gh api`, for the tests that run the zero-install fallback of the failure escalation (SPEC-07 AC12, AC13) on a machine whose runner has no network.
// It keeps the issues of one repository, and the comments of those issues, in a JSON file (GH_FAKE_STORE) and implements the five requests that the fallback makes:
//   gh api "repos/<owner>/<repo>/issues?state=open&labels=<label>&per_page=<n>&page=<p>"     the open issues that carry the label, one page
//   gh api -X POST  repos/<owner>/<repo>/issues -f title=... -f body=... -f labels[]=...      opens an issue
//   gh api -X PATCH repos/<owner>/<repo>/issues/<number> -f body=...                         replaces the body of an issue
//   gh api "repos/<owner>/<repo>/issues/<number>/comments?per_page=<n>&page=<p>"             the comments of an issue, oldest first, one page
//   gh api -X POST  repos/<owner>/<repo>/issues/<number>/comments -f body=...                adds a comment to an issue
// Every call is recorded in the store (`calls`), with the token that it carried. GH_FAKE_FAIL names a request that answers 403 (list, create, update, comments or comment),
// optionally followed by `:<page>` to fail a particular page of a list; anything else that is asked for exits 3, so that an unexpected call cannot go unnoticed.
import fs from "node:fs";

const storeFile = process.env.GH_FAKE_STORE;
const store = JSON.parse(fs.readFileSync(storeFile, "utf8"));
const args = process.argv.slice(2);
const save = () => fs.writeFileSync(storeFile, JSON.stringify(store));
const refuse = (message, code) => {
  save();
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

if (args[0] !== "api") refuse(`fake gh: unsupported invocation: gh ${args.join(" ")}`, 3);
let method = "GET";
let target = null;
const fields = {};
const arrays = {};
for (let index = 1; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "-X" || arg === "--method") method = args[++index];
  else if (arg === "-f" || arg === "--raw-field" || arg === "-F" || arg === "--field") {
    const text = args[++index];
    const equals = text.indexOf("=");
    const key = text.slice(0, equals);
    const value = text.slice(equals + 1);
    if (key.endsWith("[]")) (arrays[key.slice(0, -2)] ??= []).push(value);
    else fields[key] = value;
  } else if (arg.startsWith("-")) refuse(`fake gh: unsupported flag ${arg}`, 3);
  else target = arg;
}

const [pathPart, query = ""] = String(target).split("?");
const params = Object.fromEntries(new URLSearchParams(query));
store.calls.push({ method, path: pathPart, params, fields, arrays, token: process.env.GH_TOKEN ?? null });
const issues = /^repos\/([^/]+\/[^/]+)\/issues$/.exec(pathPart);
const issue = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(pathPart);
const thread = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(pathPart);
const kind =
  method === "GET" && issues
    ? "list"
    : method === "POST" && issues
      ? "create"
      : method === "PATCH" && issue
        ? "update"
        : method === "GET" && thread
          ? "comments"
          : method === "POST" && thread
            ? "comment"
            : null;
if (kind === null) refuse(`fake gh: unsupported request: ${method} ${pathPart}`, 3);
if (process.env.GH_FAKE_FAIL === kind || (params.page !== undefined && process.env.GH_FAKE_FAIL === `${kind}:${params.page}`)) refuse(`gh: Resource not accessible by integration (HTTP 403)`, 1);
store.comments ??= [];
store.nextComment ??= 1;

const answer = (value) => {
  save();
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
if (kind === "list") {
  const perPage = Number(params.per_page ?? 30);
  const page = Number(params.page ?? 1);
  const matching = store.issues.filter((candidate) => candidate.state === (params.state ?? "open") && (!params.labels || candidate.labels.some((label) => label.name === params.labels)));
  answer(matching.slice((page - 1) * perPage, page * perPage));
} else if (kind === "create") {
  const created = { number: store.next++, title: fields.title, body: fields.body, state: "open", labels: (arrays.labels ?? []).map((name) => ({ name })), html_url: `https://github.com/${issues[1]}/issues/${store.next - 1}` };
  store.issues.push(created);
  answer(created);
} else if (kind === "update") {
  const found = store.issues.find((candidate) => candidate.number === Number(issue[2]));
  if (found === undefined) refuse("gh: Not Found (HTTP 404)", 1);
  if (fields.body !== undefined) found.body = fields.body;
  answer(found);
} else {
  const number = Number(thread[2]);
  if (!store.issues.some((candidate) => candidate.number === number)) refuse("gh: Not Found (HTTP 404)", 1);
  if (kind === "comments") {
    const perPage = Number(params.per_page ?? 30);
    const page = Number(params.page ?? 1);
    answer(store.comments.filter((comment) => comment.issue === number).slice((page - 1) * perPage, page * perPage));
  } else {
    const created = { id: store.nextComment++, issue: number, body: fields.body };
    store.comments.push(created);
    answer(created);
  }
}
