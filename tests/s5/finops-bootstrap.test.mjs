// SPEC-07 AC10: sdlc-bootstrap provisions the gh-aw 1.2.2 FinOps and OTLP repository variables from the root `observability` and `budgets` blocks of the manifest:
// GH_AW_DEFAULT_OTLP_ENDPOINT, GH_AW_DEFAULT_MAX_AI_CREDITS, GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS and GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS. A K or M suffix is written out in
// full, -1 is not written for the two limits whose runtime reads digits only, each variable is upserted (PATCH, POST only on 404) and none is ever deleted, and a manifest with
// neither block makes no request about any of them. The GH_AW_POLICY_* variables and every other name stay refused.
import assert from "node:assert/strict";
import test from "node:test";
import { createApi } from "../../bin/lib/github-api.mjs";
import {
  APP_CLIENT_ID_VARIABLE,
  DETECTION_MAX_AI_CREDITS_VARIABLE,
  GH_AW_DEFAULT_VARIABLES,
  MAX_AI_CREDITS_VARIABLE,
  MAX_DAILY_AI_CREDITS_VARIABLE,
  OTLP_ENDPOINT_VARIABLE,
  aiCreditVariableValue,
  assertWritableVariable,
  finopsVariablesOf,
  isUpsertedVariable,
  upsertVariable,
  writeVariable,
} from "../../bin/lib/actions-variables.mjs";
import { startFakeGitHub } from "./helpers/fake-github.mjs";
import { CENTRAL, createScenario } from "./helpers/harness.mjs";

const VARIABLES = `/repos/${CENTRAL}/actions/variables`;
const FOUR = ["GH_AW_DEFAULT_OTLP_ENDPOINT", "GH_AW_DEFAULT_MAX_AI_CREDITS", "GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS", "GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS"];

async function withFake(callback, options = {}) {
  const fake = await startFakeGitHub(options);
  try {
    const api = createApi({ baseUrl: fake.url, fetch: fake.fetch, token: "operator-token-fixture" });
    return await callback({ fake, api, context: { api, repo: CENTRAL } });
  } finally {
    await fake.close();
  }
}

// --- the names ---------------------------------------------------------------------------------------------------------------

test("AC10: the four GH_AW_DEFAULT_* names are exported, in the order that bootstrap writes them", () => {
  assert.deepEqual([OTLP_ENDPOINT_VARIABLE, MAX_AI_CREDITS_VARIABLE, MAX_DAILY_AI_CREDITS_VARIABLE, DETECTION_MAX_AI_CREDITS_VARIABLE], FOUR);
  assert.deepEqual([...GH_AW_DEFAULT_VARIABLES], FOUR);
  assert.equal(Object.isFrozen(GH_AW_DEFAULT_VARIABLES), true);
  for (const name of [...FOUR, APP_CLIENT_ID_VARIABLE]) assert.equal(isUpsertedVariable(name), true, name);
  for (const name of ["SDLC_SYNC_STATE_ALPHA", "GH_AW_POLICY_ALLOW_CREATE_PULL_REQUEST", "GH_AW_DEFAULT_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_PROTOCOL"]) assert.equal(isUpsertedVariable(name), false, name);
});

test("AC10: assertWritableVariable accepts the four names with a string value, besides APP_CLIENT_ID and SDLC_SYNC_STATE_<SLUG>", () => {
  for (const name of FOUR) assert.doesNotThrow(() => assertWritableVariable(name, "1000"), name);
  assert.doesNotThrow(() => assertWritableVariable("APP_CLIENT_ID", "Iv1.x"));
  assert.doesNotThrow(() => assertWritableVariable("SDLC_SYNC_STATE_ALPHA", "{}"));
});

for (const name of [
  "GH_AW_POLICY_ALLOW_CREATE_PULL_REQUEST",
  "GH_AW_POLICY_ANYTHING",
  "GH_AW_DEFAULT_OTLP_HEADERS",
  "GH_AW_DEFAULT_MAX_AI_CREDIT",
  "GH_AW_DEFAULT_MAX_AI_CREDITS_X",
  "GH_AW_DEFAULT_",
  "gh_aw_default_max_ai_credits",
  "GH_AW_DEFAULT_MAX_AI_CREDITS ",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "GH_AW_OTLP_LOGS_ENABLED",
  "SOMETHING_ELSE",
  "",
]) {
  test(`AC10: ${JSON.stringify(name)} is refused with the variable-name code, before any request`, async () => {
    assert.throws(() => assertWritableVariable(name, "1"), (error) => error.name === "SdlcError" && error.code === "variable-name");
    await withFake(async ({ fake, context }) => {
      await assert.rejects(writeVariable(name, "1", context), (error) => error.code === "variable-name");
      assert.deepEqual(fake.log, []);
    });
  });
}

test("AC10: the value of a GH_AW_DEFAULT_* variable is a string of at most 48 KB", () => {
  for (const name of FOUR) {
    assert.throws(() => assertWritableVariable(name, 1000), (error) => error.code === "variable-value", `${name}: a number`);
    assert.throws(() => assertWritableVariable(name, "x".repeat(49 * 1024)), (error) => error.code === "variable-value", `${name}: 49 KB`);
  }
});

// --- the values --------------------------------------------------------------------------------------------------------------

test("AC10: a K is a thousand and an M a million, and the value is the canonical base-10 integer", () => {
  const expected = [
    ["5K", "5000"],
    ["5k", "5000"],
    ["10M", "10000000"],
    ["10m", "10000000"],
    ["1K", "1000"],
    ["999M", "999000000"],
    [5000, "5000"],
    ["5000", "5000"],
    [1, "1"],
    ["1", "1"],
    [-1, "-1"],
    ["-1", "-1"],
    ["9223372036854775807", "9223372036854775807"],
    ["9223372036854775K", "9223372036854775000"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991"],
  ];
  for (const [limit, value] of expected) assert.equal(aiCreditVariableValue(limit), value, JSON.stringify(limit));
});

test("AC10: a value that is not a number of credits, or that no 64-bit integer holds, has no variable value", () => {
  for (const limit of [0, "0", "0K", -2, "-2", "-1K", "-1M", 1.5, "1.5", "5G", "K", "", " 5", "5K ", "1e3", null, undefined, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY, "9223372036854775808", "9223372036854776K", "9223372036854775M", 2 ** 60]) {
    assert.equal(aiCreditVariableValue(limit), null, JSON.stringify(limit));
  }
});

test("AC10: finopsVariablesOf reads the root blocks only, in a fixed order, and is empty without them", () => {
  assert.deepEqual(finopsVariablesOf({ projects: [], dependencyEdges: [] }), []);
  assert.deepEqual(finopsVariablesOf({ observability: {}, budgets: {} }), []);
  assert.deepEqual(finopsVariablesOf({ observability: { otlp: {} } }), []);
  const all = finopsVariablesOf({
    budgets: { detectionMaxAiCredits: 300, maxDailyAiCredits: "10M", maxAiCredits: "5K" },
    observability: { otlp: { endpoint: "https://otel.example.net:4318", headerSecrets: { Authorization: "OTLP_TOKEN" }, ifMissing: "warn" } },
  });
  assert.deepEqual(all, [
    { name: "GH_AW_DEFAULT_OTLP_ENDPOINT", value: "https://otel.example.net:4318" },
    { name: "GH_AW_DEFAULT_MAX_AI_CREDITS", value: "5000" },
    { name: "GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS", value: "10000000" },
    { name: "GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS", value: "300" },
  ]);
  assert.deepEqual(finopsVariablesOf({ budgets: { maxAiCredits: 7 } }), [{ name: "GH_AW_DEFAULT_MAX_AI_CREDITS", value: "7" }]);
  const overrides = finopsVariablesOf({
    projects: [{ driftAudit: { budgets: { maxAiCredits: 1 }, observability: { otlp: { endpoint: "https://x.example.net" } } } }],
    dependencyEdges: [{ budgets: { maxAiCredits: 2 }, observability: { otlp: { endpoint: "https://y.example.net" } } }],
  });
  assert.deepEqual(overrides, [], "a project's or an edge's block is in its workflow's frontmatter, never a variable");
});

test("AC10: -1 is not written for the limit of a run or of the detection, and is written for the daily limit", () => {
  assert.deepEqual(finopsVariablesOf({ budgets: { maxAiCredits: -1, detectionMaxAiCredits: "-1" } }), []);
  assert.deepEqual(finopsVariablesOf({ budgets: { maxAiCredits: -1, maxDailyAiCredits: -1, detectionMaxAiCredits: -1 } }), [{ name: "GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS", value: "-1" }]);
  assert.deepEqual(finopsVariablesOf({ budgets: { maxAiCredits: "-1", maxDailyAiCredits: "-1", detectionMaxAiCredits: 250 } }), [
    { name: "GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS", value: "-1" },
    { name: "GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS", value: "250" },
  ]);
});

test("AC10: a limit that cannot be a 64-bit integer variable stops the run with the variable-value code, naming the key and not the value of any credential", () => {
  assert.throws(
    () => finopsVariablesOf({ budgets: { maxDailyAiCredits: "9223372036854776K" } }),
    (error) => error.name === "SdlcError" && error.code === "variable-value" && /budgets\.maxDailyAiCredits/.test(error.message) && /GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS/.test(error.message),
  );
  assert.throws(() => finopsVariablesOf({ budgets: { maxAiCredits: 0 } }), (error) => error.code === "variable-value");
});

test("AC10: an OTLP endpoint that the reconciler would refuse (embedded credentials, IP literal, wildcard, non-http) is rejected before any variable write, without leaking the credential", () => {
  for (const endpoint of [
    "https://user:supersecret@otel.example.com",
    "https://127.0.0.1:4318",
    "https://[::1]:4318",
    "https://*.example.com",
    "ftp://otel.example.com",
    "not-a-url",
  ]) {
    assert.throws(
      () => finopsVariablesOf({ observability: { otlp: { endpoint } } }),
      (error) => error.name === "SdlcError" && error.code === "variable-value" && /observability\.otlp\.endpoint/.test(error.message) && !error.message.includes("supersecret"),
      endpoint,
    );
  }
});

// --- the upsert --------------------------------------------------------------------------------------------------------------

for (const name of FOUR) {
  test(`AC10: ${name} is updated with PATCH when it exists, and no POST is sent`, async () => {
    await withFake(async ({ fake, context }) => {
      fake.setVariable(CENTRAL, name, "old");
      assert.deepEqual(await upsertVariable(context, name, "5000"), { name, outcome: "updated" });
      assert.deepEqual(fake.log.map((entry) => `${entry.method} ${entry.path}`), [`PATCH ${VARIABLES}/${name}`]);
      assert.deepEqual(fake.log[0].body, { name, value: "5000" });
      assert.equal(fake.variablesOf(CENTRAL)[name], "5000");
    });
  });

  test(`AC10: ${name} is created with POST when PATCH answers 404, through the generic writer too`, async () => {
    await withFake(async ({ fake, context }) => {
      assert.deepEqual(await writeVariable(name, "5000", context), { name, outcome: "created" });
      assert.deepEqual(fake.log.map((entry) => `${entry.method} ${entry.path}`), [`PATCH ${VARIABLES}/${name}`, `POST ${VARIABLES}`]);
      assert.deepEqual(fake.log[1].body, { name, value: "5000" });
      assert.equal(fake.variablesOf(CENTRAL)[name], "5000");
    });
  });
}

test("AC10: a state variable is still created only when missing: a GET first, no PATCH, and an existing one is left alone", async () => {
  await withFake(async ({ fake, context }) => {
    fake.setVariable(CENTRAL, "SDLC_SYNC_STATE_ALPHA", "kept");
    assert.deepEqual(await writeVariable("SDLC_SYNC_STATE_ALPHA", "new", context), { name: "SDLC_SYNC_STATE_ALPHA", outcome: "exists" });
    assert.deepEqual(fake.log.map((entry) => entry.method), ["GET"]);
    assert.equal(fake.variablesOf(CENTRAL).SDLC_SYNC_STATE_ALPHA, "kept");
  });
});

for (const status of [401, 403, 422, 500]) {
  test(`AC10: PATCH of a GH_AW_DEFAULT_* variable answers ${status}: abort naming the 'Variables' repository permission, no POST, no token in the message`, async () => {
    await withFake(async ({ fake, context }) => {
      fake.override("PATCH", `${VARIABLES}/GH_AW_DEFAULT_MAX_AI_CREDITS`, { status, body: { message: "Resource not accessible" } });
      await assert.rejects(upsertVariable(context, "GH_AW_DEFAULT_MAX_AI_CREDITS", "5000"), (error) => {
        assert.match(error.message, new RegExp(`PATCH ${VARIABLES}/GH_AW_DEFAULT_MAX_AI_CREDITS answered ${status}`));
        assert.match(error.message, /'Variables' repository permission/);
        assert.doesNotMatch(error.message, /operator-token-fixture/);
        return true;
      });
      assert.deepEqual(fake.log.map((entry) => entry.method), ["PATCH"]);
    });
  });
}

// --- a whole bootstrap run ---------------------------------------------------------------------------------------------------

const writesOf = (scenario) => scenario.fake.requests("PATCH /repos/:owner/:repo/actions/variables/:name", "POST /repos/:owner/:repo/actions/variables");
const finopsWrites = (scenario) => writesOf(scenario).filter((entry) => entry.path.includes("GH_AW_DEFAULT_") || entry.body?.name?.startsWith("GH_AW_DEFAULT_"));

async function bootstrapWith(change, { before } = {}) {
  const scenario = await createScenario();
  scenario.workspace.editManifest(change);
  before?.(scenario);
  const run = await scenario.bootstrap([], { env: scenario.env(scenario.appCredentials()) });
  return { scenario, run };
}

test("AC10: a manifest with the blocks gets the four variables on the central repository, normalised, each created with PATCH then POST", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.observability = { otlp: { endpoint: "https://otel.example.net:4318/v1/traces", headerSecrets: { Authorization: "OTLP_TOKEN" } } };
    data.budgets = { maxAiCredits: "5K", maxDailyAiCredits: "10M", detectionMaxAiCredits: 400 };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_OTLP_ENDPOINT, "https://otel.example.net:4318/v1/traces");
    assert.equal(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_MAX_AI_CREDITS, "5000");
    assert.equal(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS, "10000000");
    assert.equal(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS, "400");
    const sequence = finopsWrites(scenario).map((entry) => `${entry.method} ${entry.path.slice(entry.path.lastIndexOf("/variables") + "/variables".length) || "/"}`);
    assert.deepEqual(sequence, FOUR.flatMap((name) => [`PATCH /${name}`, "POST /"]));
    for (const entry of finopsWrites(scenario)) assert.ok(entry.path.startsWith(`/repos/${CENTRAL}/`), `the central repository only: ${entry.path}`);
    assert.deepEqual(scenario.fake.requests("DELETE /repos/:owner/:repo/actions/variables/:name"), [], "nothing is deleted");
    assert.equal(scenario.fake.log.some((entry) => entry.method === "DELETE"), false);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: the variables are written after the APP_CLIENT_ID and the state variables, and before any secret", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.budgets = { maxAiCredits: 2000 };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    const log = scenario.fake.log.map((entry, index) => ({ ...entry, index }));
    const at = (predicate) => log.find(predicate)?.index ?? -1;
    const clientId = at((entry) => entry.path === `${VARIABLES}/APP_CLIENT_ID`);
    const state = at((entry) => entry.method === "POST" && entry.body?.name?.startsWith("SDLC_SYNC_STATE_"));
    const finops = at((entry) => entry.path.endsWith("/GH_AW_DEFAULT_MAX_AI_CREDITS"));
    const secret = at((entry) => entry.method === "PUT" && entry.path.includes("/actions/secrets/"));
    assert.ok(clientId >= 0 && state > clientId && finops > state && secret > finops, JSON.stringify({ clientId, state, finops, secret }));
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: the names are in the summary report, sorted with the others, and no value is", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.observability = { otlp: { endpoint: "https://otel.example.net:4318" } };
    data.budgets = { maxDailyAiCredits: 123456 };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.variablesSet.filter((name) => name.startsWith("GH_AW_DEFAULT_")), ["GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS", "GH_AW_DEFAULT_OTLP_ENDPOINT"]);
    assert.ok(report.variablesSet.includes("APP_CLIENT_ID"));
    assert.equal(run.stdout.includes("123456"), false, "the report holds names, never values");
    assert.equal(run.stdout.includes("otel.example.net"), false);
    assert.equal((run.stdout + run.stderr).includes("operator-token-fixture"), false);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: -1 is not written for the limit of a run or of the detection, and is written for the daily limit", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.budgets = { maxAiCredits: -1, maxDailyAiCredits: -1, detectionMaxAiCredits: "-1" };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    const variables = scenario.fake.variablesOf(CENTRAL);
    assert.equal("GH_AW_DEFAULT_MAX_AI_CREDITS" in variables, false);
    assert.equal("GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS" in variables, false);
    assert.equal(variables.GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS, "-1");
    assert.equal(finopsWrites(scenario).filter((entry) => entry.path.endsWith("/GH_AW_DEFAULT_MAX_AI_CREDITS")).length, 0, "no request at all for it");
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: a second run updates the variables with PATCH alone, writes nothing else, and a variable that the manifest no longer sets stays as it is", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.budgets = { maxAiCredits: "5K", maxDailyAiCredits: 9000 };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    scenario.workspace.editManifest((data) => {
      data.budgets = { maxAiCredits: "6K" };
    });
    const before = scenario.fake.log.length;
    const second = await scenario.bootstrap([], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(second.code, 0, second.stderr);
    const later = scenario.fake.log.slice(before).filter((entry) => entry.path.includes("GH_AW_DEFAULT_") || entry.body?.name?.startsWith("GH_AW_DEFAULT_"));
    assert.deepEqual(later.map((entry) => `${entry.method} ${entry.path.split("/").at(-1)}`), ["PATCH GH_AW_DEFAULT_MAX_AI_CREDITS"]);
    assert.equal(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_MAX_AI_CREDITS, "6000");
    assert.equal(scenario.fake.variablesOf(CENTRAL).GH_AW_DEFAULT_MAX_DAILY_AI_CREDITS, "9000", "the daily limit is no longer in the manifest and is not deleted");
    assert.equal(scenario.fake.log.some((entry) => entry.method === "DELETE"), false);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: with neither block in the manifest there is no request about any GH_AW_DEFAULT_ variable, and the variables are the ones that were written before", async () => {
  const scenario = await createScenario();
  try {
    const run = await scenario.bootstrap([], { env: scenario.env(scenario.appCredentials()) });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(finopsWrites(scenario), []);
    assert.equal(/GH_AW_DEFAULT_/.test(JSON.stringify(scenario.fake.log)), false, "not in a path, a query or a body");
    assert.equal(/GH_AW_DEFAULT_/.test(JSON.stringify(scenario.gh.log())), false, "not in a gh call either");
    assert.deepEqual(Object.keys(scenario.fake.variablesOf(CENTRAL)).filter((name) => !name.startsWith("SDLC_SYNC_STATE_")), ["APP_CLIENT_ID"]);
    assert.deepEqual(JSON.parse(run.stdout).variablesSet.filter((name) => name.startsWith("GH_AW_")), []);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: empty blocks, and the blocks of a project and of an edge, make no variable either", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.observability = { otlp: {} };
    data.budgets = {};
    data.projects[0].driftAudit.budgets = { maxAiCredits: 100 };
    data.projects[0].driftAudit.observability = { otlp: { endpoint: "https://project.example.net" } };
    data.dependencyEdges[0].budgets = { maxDailyAiCredits: 200 };
    data.dependencyEdges[0].observability = { otlp: { endpoint: "https://edge.example.net" } };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(finopsWrites(scenario), []);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: a limit that no 64-bit integer holds stops the run before anything is written: no variable, no secret, no reconcile", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.budgets = { maxAiCredits: "5K", maxDailyAiCredits: "9223372036854776K" };
  });
  try {
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /budgets\.maxDailyAiCredits/);
    assert.equal(run.stdout, "");
    assert.deepEqual(scenario.fake.requests("POST /repos/:owner/:repo/actions/variables", "PATCH /repos/:owner/:repo/actions/variables/:name", "PUT /repos/:owner/:repo/actions/secrets/:name"), []);
    assert.equal(scenario.reconcile.calls.length, 0);
    assert.deepEqual(scenario.fake.variablesOf(CENTRAL), {});
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: a 403 on a GH_AW_DEFAULT_* variable names the 'Variables' permission and stops before any secret and before the reconciler", async () => {
  const { scenario, run } = await bootstrapWith(
    (data) => {
      data.budgets = { maxAiCredits: 2000 };
    },
    {
      before: (current) => current.fake.override("PATCH", `${VARIABLES}/GH_AW_DEFAULT_MAX_AI_CREDITS`, { status: 403, body: { message: "Resource not accessible" } }),
    },
  );
  try {
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /'Variables' repository permission/);
    assert.equal(run.stdout, "");
    assert.deepEqual(scenario.fake.requests("PUT /repos/:owner/:repo/actions/secrets/:name"), []);
    assert.equal(scenario.reconcile.calls.length, 0);
  } finally {
    await scenario.cleanup();
  }
});

test("AC10: a GH_AW_POLICY_ variable is still never named, with the blocks in the manifest too", async () => {
  const { scenario, run } = await bootstrapWith((data) => {
    data.observability = { otlp: { endpoint: "https://otel.example.net" } };
    data.budgets = { maxAiCredits: "5K", maxDailyAiCredits: "50K", detectionMaxAiCredits: "1K" };
  });
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(/GH_AW_POLICY_/.test(JSON.stringify(scenario.fake.log) + JSON.stringify(scenario.gh.log()) + run.stdout + run.stderr), false);
    for (const entry of scenario.fake.log) assert.equal(/\/(orgs|organizations|enterprises|environments)\//.test(entry.path), false, entry.path);
  } finally {
    await scenario.cleanup();
  }
});
