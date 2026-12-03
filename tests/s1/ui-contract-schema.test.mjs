// SPEC-07 AC5-AC7: schemas/sdlc-ui-contract.schema.json, the Tier 1 contract `sdlc-ui-contract/v1`: four standardized read views, eight bounded declarative actions, a UI that is
// never the authority and a static Pages view that shows public data only, all enforced by the schema itself; and the two new schemas as part of the package.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const schema = JSON.parse(read("schemas", "sdlc-ui-contract.schema.json"));
const validate = new Ajv({ allErrors: true, strict: true }).compile(schema);
const clone = (value) => structuredClone(value);
const ACTION_IDS = ["submit-intake", "approve-pr", "approve-deployment", "request-changes", "dispatch-router", "reset-blocked", "promote-release", "set-autonomy-level"];

const action = (actionId, extra = {}) => ({ actionId, title: `Do ${actionId}`, requiredRole: "reviewer", requiredScope: ["repo:write"], authoritative: false, inputSchema: { type: "object", properties: { id: { type: "string" } } }, ...extra });
const approval = { id: "a1", title: "Approve the release", riskSummary: "Changes the live site.", evidenceLinks: ["https://example.com/evidence"], requiredRole: "release-manager", deepLinkUrl: "https://github.com/example-owner/example-repo/pull/1", kind: "pull-request", repository: "example-owner/example-repo", createdAt: "2026-12-03T10:00:00Z" };
const entry = (extra = {}) => ({ id: "e1", correlationId: "run-1-1", timestamp: "2026-12-03T10:00:00Z", kind: "run", summary: "A run finished.", status: "succeeded", ...extra });

/** A complete contract of a headless module: every view, every optional field of the views, and all eight actions. */
const FULL = Object.freeze({
  contractVersion: "sdlc-ui-contract/v1",
  moduleId: "example-owner/example-repo",
  moduleType: "factory",
  securityAuthority: false,
  surface: "portal-adapter",
  publicDataOnly: false,
  repositoryVisibility: "private",
  views: {
    summary: { status: "healthy", activeItemsCount: 3, lastRunAt: "2026-12-03T10:00:00Z", passCount: 10, failCount: 1, message: "All good." },
    approvals: [approval],
    activity: [entry({ actor: "app[bot]", targetRepo: "example-owner/private-repo", targetRepoVisibility: "private", url: "https://example.com/run/1", deployReceipt: { environment: "prod" } })],
    audit: [entry({ id: "e2", status: "pending" })],
    metrics: { aiCreditsUsed: 23, tokenSpend: { inputTokens: 1000, outputTokens: 200 }, estimatedUsd: 1.5, cycleTimeSeconds: 3600, outcomes: { acceptedCount: 4, wastedCount: 1 } },
    deployReceipts: [{ id: "r1" }],
  },
  actions: ACTION_IDS.map((id) => action(id)),
});
/** The read-only public contract of the static Pages view. */
const PUBLIC = Object.freeze({
  contractVersion: "sdlc-ui-contract/v1",
  moduleId: "example-owner/public-repo",
  moduleType: "factory",
  surface: "github-pages-public",
  publicDataOnly: true,
  repositoryVisibility: "public",
  views: {
    summary: { status: "idle", activeItemsCount: 0, lastRunAt: null },
    approvals: [],
    activity: [entry({ targetRepo: "example-owner/public-repo", targetRepoVisibility: "public" })],
    metrics: {},
  },
  actions: [],
});
const changed = (base, change) => {
  const copy = clone(base);
  change(copy);
  return copy;
};
const valid = (value) => validate(value) === true;
const why = (value) => (validate(value) ? "valid" : validate.errors.map((error) => `${error.instancePath || "/"} ${error.message}`).join("; "));

test("AC5: the schema is a draft-07 document that compiles under Ajv strict mode without ajv-formats, and its root is closed", () => {
  assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#");
  assert.doesNotThrow(() => new Ajv({ allErrors: true, strict: true }).compile(schema));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), ["actions", "contractVersion", "moduleId", "moduleType", "views"]);
  assert.deepEqual(schema.properties.contractVersion, { const: "sdlc-ui-contract/v1" });
  assert.deepEqual(Object.keys(schema.properties).sort(), ["actions", "contractVersion", "moduleId", "moduleType", "publicDataOnly", "repositoryVisibility", "securityAuthority", "surface", "views"]);
  assert.deepEqual(schema.properties.surface.enum, ["headless-cli", "github-pages-public", "portal-adapter"]);
  assert.deepEqual(schema.properties.repositoryVisibility.enum, ["public", "private", "internal"]);
});

test("AC5: a contract with all four read views, their optional parts and all eight actions is valid, and so is the smallest one", () => {
  assert.equal(valid(FULL), true, why(FULL));
  assert.equal(valid(PUBLIC), true, why(PUBLIC));
  const smallest = { contractVersion: "sdlc-ui-contract/v1", moduleId: "m", moduleType: "t", views: { summary: { status: "idle", activeItemsCount: 0, lastRunAt: null }, approvals: [], activity: [], metrics: {} }, actions: [] };
  assert.equal(valid(smallest), true, why(smallest));
  for (const surface of ["headless-cli", "portal-adapter"]) assert.equal(valid({ ...smallest, surface }), true, surface);
  for (const visibility of ["public", "private", "internal"]) assert.equal(valid({ ...smallest, repositoryVisibility: visibility }), true, visibility);
});

test("AC5: the actionId is one of exactly eight, each of them valid on its own, and a scope is a non-empty string or a non-empty list of them", () => {
  const ids = schema.definitions.actionDescriptor.properties.actionId.enum;
  assert.deepEqual(ids, ACTION_IDS);
  for (const id of ACTION_IDS) assert.equal(valid({ ...FULL, actions: [action(id)] }), true, id);
  for (const scope of ["repo:write", ["a"], ["a", "b"]]) assert.equal(valid({ ...FULL, actions: [action("approve-pr", { requiredScope: scope })] }), true, JSON.stringify(scope));
  for (const scope of ["", [], [""], [1], 1, null, undefined]) {
    const descriptor = action("approve-pr", { requiredScope: scope });
    if (scope === undefined) delete descriptor.requiredScope;
    assert.equal(valid({ ...FULL, actions: [descriptor] }), false, JSON.stringify(scope));
  }
});

const INVALID = {
  "an unlisted actionId": (value) => (value.actions[0].actionId = "delete-everything"),
  "another contractVersion": (value) => (value.contractVersion = "sdlc-ui-contract/v2"),
  "no contractVersion": (value) => delete value.contractVersion,
  "no moduleId": (value) => delete value.moduleId,
  "no moduleType": (value) => delete value.moduleType,
  "no views": (value) => delete value.views,
  "no actions": (value) => delete value.actions,
  "an unknown root key": (value) => (value.extra = 1),
  "an unknown surface": (value) => (value.surface = "mobile-app"),
  "a publicDataOnly that is not a boolean": (value) => (value.publicDataOnly = "yes"),
  "an unknown visibility": (value) => (value.repositoryVisibility = "secret"),
  "no summary view": (value) => delete value.views.summary,
  "no approvals view": (value) => delete value.views.approvals,
  "no activity view": (value) => delete value.views.activity,
  "no metrics view": (value) => delete value.views.metrics,
  "an unknown view": (value) => (value.views.secrets = []),
  "a summary without a status": (value) => delete value.views.summary.status,
  "a summary status that is not one of five": (value) => (value.views.summary.status = "great"),
  "a summary without activeItemsCount": (value) => delete value.views.summary.activeItemsCount,
  "a negative activeItemsCount": (value) => (value.views.summary.activeItemsCount = -1),
  "a fractional activeItemsCount": (value) => (value.views.summary.activeItemsCount = 1.5),
  "a summary without lastRunAt": (value) => delete value.views.summary.lastRunAt,
  "a lastRunAt that is a number": (value) => (value.views.summary.lastRunAt = 5),
  "a negative passCount": (value) => (value.views.summary.passCount = -1),
  "an unknown summary key": (value) => (value.views.summary.extra = 1),
  "an approval without an id": (value) => delete value.views.approvals[0].id,
  "an approval without a title": (value) => delete value.views.approvals[0].title,
  "an approval without a risk summary": (value) => delete value.views.approvals[0].riskSummary,
  "an approval without evidence links": (value) => delete value.views.approvals[0].evidenceLinks,
  "evidence links that are not strings": (value) => (value.views.approvals[0].evidenceLinks = [1]),
  "an approval without a required role": (value) => delete value.views.approvals[0].requiredRole,
  "an approval without a deep link": (value) => delete value.views.approvals[0].deepLinkUrl,
  "an unknown approval key": (value) => (value.views.approvals[0].extra = 1),
  "an activity entry without a correlation id": (value) => delete value.views.activity[0].correlationId,
  "an activity entry without a timestamp": (value) => delete value.views.activity[0].timestamp,
  "an activity entry without a kind": (value) => delete value.views.activity[0].kind,
  "an activity entry without a summary": (value) => delete value.views.activity[0].summary,
  "an activity status that is not one of five": (value) => (value.views.activity[0].status = "done"),
  "an activity visibility that is not one of three": (value) => (value.views.activity[0].targetRepoVisibility = "secret"),
  "an unknown activity key": (value) => (value.views.activity[0].extra = 1),
  "an audit entry that breaks the activity schema": (value) => delete value.views.audit[0].status,
  "a negative aiCreditsUsed": (value) => (value.views.metrics.aiCreditsUsed = -1),
  "a negative estimatedUsd": (value) => (value.views.metrics.estimatedUsd = -0.01),
  "a negative cycleTimeSeconds": (value) => (value.views.metrics.cycleTimeSeconds = -1),
  "a negative token count": (value) => (value.views.metrics.tokenSpend.inputTokens = -1),
  "an unknown token spend key": (value) => (value.views.metrics.tokenSpend.total = 1),
  "a fractional outcome count": (value) => (value.views.metrics.outcomes.acceptedCount = 0.5),
  "an unknown metrics key": (value) => (value.views.metrics.extra = 1),
  "deployReceipts that is not a list": (value) => (value.views.deployReceipts = {}),
  "an action without an actionId": (value) => delete value.actions[0].actionId,
  "an action without a title": (value) => delete value.actions[0].title,
  "an action without a required role": (value) => delete value.actions[0].requiredRole,
  "an action without a required scope": (value) => delete value.actions[0].requiredScope,
  "an action without authoritative": (value) => delete value.actions[0].authoritative,
  "an action without an input schema": (value) => delete value.actions[0].inputSchema,
  "an input schema without a type": (value) => (value.actions[0].inputSchema = { properties: {} }),
  "an input schema of another type": (value) => (value.actions[0].inputSchema = { type: "array" }),
  "an unknown action key": (value) => (value.actions[0].extra = 1),
};
for (const [label, change] of Object.entries(INVALID)) {
  test(`AC5: a contract with ${label} is invalid`, () => {
    assert.equal(valid(changed(FULL, change)), false);
  });
}

test("AC6: no payload claims that the UI is the authority: securityAuthority and every authoritative are the constant false", () => {
  assert.deepEqual(schema.properties.securityAuthority.const, false);
  assert.deepEqual(schema.definitions.actionDescriptor.properties.authoritative, { const: false });
  assert.equal(valid({ ...FULL, securityAuthority: false }), true);
  for (const claim of [true, "false", 0, null]) {
    assert.equal(valid({ ...FULL, securityAuthority: claim }), false, `securityAuthority ${JSON.stringify(claim)}`);
    assert.equal(valid({ ...FULL, actions: [action("approve-pr", { authoritative: claim })] }), false, `authoritative ${JSON.stringify(claim)}`);
  }
  for (const surface of ["headless-cli", "github-pages-public", "portal-adapter"]) {
    const base = surface === "github-pages-public" ? PUBLIC : { ...FULL, surface };
    assert.equal(valid({ ...base, securityAuthority: true }), false, surface);
  }
});

const PUBLIC_INVALID = {
  "publicDataOnly false": (value) => (value.publicDataOnly = false),
  "no publicDataOnly": (value) => delete value.publicDataOnly,
  "repositoryVisibility private": (value) => (value.repositoryVisibility = "private"),
  "repositoryVisibility internal": (value) => (value.repositoryVisibility = "internal"),
  "no repositoryVisibility": (value) => delete value.repositoryVisibility,
  "a pending approval": (value) => (value.views.approvals = [approval]),
  "an action": (value) => (value.actions = [action("approve-pr")]),
  "a deploy receipt in the views": (value) => (value.views.deployReceipts = [{ id: "r1" }]),
  "an activity entry that names a private repository": (value) => (value.views.activity = [entry({ targetRepo: "acme/private-repo", targetRepoVisibility: "private" })]),
  "an activity entry that names an internal repository": (value) => (value.views.activity = [entry({ targetRepo: "acme/internal-repo", targetRepoVisibility: "internal" })]),
  "an activity entry that names a repository and no visibility": (value) => (value.views.activity = [entry({ targetRepo: "acme/private-repo" })]),
  "an activity entry of kind deploy-receipt": (value) => (value.views.activity = [entry({ kind: "deploy-receipt" })]),
  "an activity entry of kind verify-receipt": (value) => (value.views.activity = [entry({ kind: "verify-receipt" })]),
  "an activity entry with a deployReceipt": (value) => (value.views.activity = [entry({ deployReceipt: { environment: "prod" } })]),
  "an audit entry that names a private repository": (value) => (value.views.audit = [entry({ targetRepo: "acme/private-repo", targetRepoVisibility: "private" })]),
  "an audit entry of kind deploy-receipt": (value) => (value.views.audit = [entry({ kind: "deploy-receipt" })]),
};
for (const [label, change] of Object.entries(PUBLIC_INVALID)) {
  test(`AC6: under surface github-pages-public, ${label} is invalid`, () => {
    assert.equal(valid(changed(PUBLIC, change)), false);
  });
}

test("AC6: the same documents are valid on a surface that is not the public static one, and a read-only public payload is valid", () => {
  for (const [label, change] of Object.entries(PUBLIC_INVALID)) {
    if (/^(?:publicDataOnly|no publicDataOnly|repositoryVisibility|no repositoryVisibility)/.test(label)) continue;
    const portal = changed(PUBLIC, (value) => {
      value.surface = "portal-adapter";
      change(value);
    });
    assert.equal(valid(portal), true, `${label}: ${why(portal)}`);
  }
  assert.equal(valid(PUBLIC), true, why(PUBLIC));
  const withAudit = changed(PUBLIC, (value) => (value.views.audit = [entry({ targetRepo: "example-owner/public-repo", targetRepoVisibility: "public" }), entry({ id: "e9" })]));
  assert.equal(valid(withAudit), true, why(withAudit));
  const withoutSurface = changed(PUBLIC, (value) => {
    delete value.surface;
    value.repositoryVisibility = "private";
    value.views.approvals = [approval];
  });
  assert.equal(valid(withoutSurface), true, "the public rules bind a document that says it is the public surface");
});

test("AC7: both new schemas are reachable through the existing ./schemas/* export and are in the package, which keeps its five export keys and its files allowlist", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(Object.keys(pkg.exports).sort(), ["./drift-lib", "./package.json", "./reconcile", "./schemas/*", "./script-kit"]);
  assert.equal(pkg.exports["./schemas/*"], "./schemas/*");
  assert.deepEqual(pkg.files, ["src", "bin", "schemas", "prompts", "LICENSE", "README.md", "CHANGELOG.md"]);
  for (const name of ["sdlc-module.schema.json", "sdlc-ui-contract.schema.json"]) {
    const resolved = import.meta.resolve(`ai-sdlc-factory/schemas/${name}`);
    assert.ok(resolved.endsWith(`/schemas/${name}`), resolved);
    assert.deepEqual(JSON.parse(fs.readFileSync(new URL(resolved), "utf8")), JSON.parse(read("schemas", name)));
  }
});

test("AC7: npm pack lists both schema files", () => {
  const run = spawnSync("npm pack --dry-run --json --ignore-scripts", { cwd: ROOT, encoding: "utf8", shell: true });
  assert.equal(run.status, 0, run.stderr);
  const [packed] = JSON.parse(run.stdout);
  const files = packed.files.map((file) => file.path);
  for (const name of ["schemas/sdlc-module.schema.json", "schemas/sdlc-ui-contract.schema.json", "bin/lib/module-presets.mjs"]) assert.ok(files.includes(name), name);
});
