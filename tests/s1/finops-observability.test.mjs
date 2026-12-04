// SPEC-07 AC8 and AC9: the optional `observability` and `budgets` blocks of the manifest. The schema accepts them at the root, in a driftAudit and on an edge and
// nowhere else; the renderer lays an override over the fleet's block field by field, writes them as the frontmatter keys of gh-aw 1.2.2 (`observability.otlp`,
// `max-ai-credits`, `max-daily-ai-credits`, `safe-outputs.threat-detection.max-ai-credits`), adds the host of a static OTLP endpoint to the network
// allowlist, writes no secret, and writes nothing at all when the blocks are absent; `.github/workflows/aw.json` never gets one of these keys. The real
// compiler cases are opt-in (SDLC_REAL_GH_AW=1).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import YAML from "yaml";
import { MIN_GH_AW_VERSION } from "../../bin/lib/ghaw-version.mjs";
import { buildAcks, checkRendered, renderFleet } from "../../src/reconcile.mjs";
import { assertGhAwAtLeast, compileStrict, SKIP_REAL_GH_AW } from "../helpers/real-gh-aw.mjs";
import { bodyOf, frontmatterOf, workflowsOf } from "../helpers/rendered.mjs";
import { createWorkspace, miniManifest, referenceRequest } from "../helpers/mini-fleet.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const schema = JSON.parse(fs.readFileSync(`${ROOT}/schemas/sdlc.schema.json`, "utf8"));
const validate = new Ajv({ allErrors: true, strict: true }).compile(schema);
const ACTIONS_LOCK = fs.readFileSync(fileURLToPath(new URL("../fixtures/actions-lock.json", import.meta.url)), "utf8");
const W = ".github/workflows";

const OTLP = {
  endpoint: "https://otel.example.net:4318/v1/traces",
  headerSecrets: { Authorization: "OTLP_TOKEN" },
  ifMissing: "warn",
  attributes: { team: "platform" },
  resourceAttributes: { "deployment.environment": "ci" },
};
const BUDGETS = { maxAiCredits: "5K", maxDailyAiCredits: 50000, detectionMaxAiCredits: 400 };

/** The seven workflows of the mini fleet that take the blocks (the onboarding workflow takes the fleet's blocks only: tests/s1/onboard-actions.test.mjs). */
const AGENT_WORKFLOWS = ["drift-docs-site", "implement-docs-site", "drift-lab-content", "implement-lab-content", "cascade-mechanical-docs-to-hub", "cascade-ai-lab-to-hub"];

function render(t, mutateManifest, request = referenceRequest()) {
  const work = createWorkspace(t, { mutate: mutateManifest });
  const result = renderFleet(request, { cwd: work.dir });
  return { work, result, files: result.files };
}

function rendered(t, mutateManifest, request) {
  const outcome = render(t, mutateManifest, request);
  assert.equal(outcome.result.ok, true, JSON.stringify(outcome.result.result));
  return outcome.files;
}

const refusals = (t, mutateManifest) => {
  const { result } = render(t, mutateManifest);
  assert.equal(result.ok, false, "the manifest must be refused");
  return result.result.validationResults.flatMap((entry) => entry.errors);
};

const fm = (files, id) => frontmatterOf(files.get(`${W}/${id}.md`));
const withBlocks = (manifest) => {
  manifest.observability = { otlp: structuredClone(OTLP) };
  manifest.budgets = structuredClone(BUDGETS);
};

// ---------------------------------------------------------------------------------------------------------------------
// AC8: the schema
// ---------------------------------------------------------------------------------------------------------------------

const accepts = (manifest) => validate(manifest) === true;
const errorsOf = (manifest) => (validate(manifest) ? [] : validate.errors.map((error) => `${error.instancePath || "/"} ${error.keyword} ${error.params.additionalProperty ?? ""} ${error.message}`.trim()));
const edit = (change) => {
  const manifest = miniManifest();
  change(manifest);
  return manifest;
};
const atRoot = (key, value) => edit((manifest) => (manifest[key] = value));
const atProject = (key, value) => edit((manifest) => (manifest.projects[0].driftAudit[key] = value));
const atEdge = (key, value) => edit((manifest) => (manifest.dependencyEdges[0][key] = value));

test("AC8: the schema still compiles in strict mode and the mini fleet validates without the blocks", () => {
  assert.equal(errorsOf(miniManifest()).length, 0, errorsOf(miniManifest()).join("\n"));
  for (const name of ["observability", "otlp", "budgets", "aiCreditLimit"]) assert.ok(schema.definitions[name], `${name} is defined once and shared`);
});

test("AC8: observability and budgets are accepted at the root, in a driftAudit and on an edge, with every field", () => {
  const observability = { otlp: structuredClone(OTLP) };
  for (const manifest of [
    edit((m) => Object.assign(m, { observability, budgets: BUDGETS })),
    edit((m) => Object.assign(m.projects[0].driftAudit, { observability, budgets: BUDGETS })),
    edit((m) => Object.assign(m.dependencyEdges[0], { observability, budgets: BUDGETS })),
    edit((m) => Object.assign(m.dependencyEdges[1], { observability, budgets: BUDGETS })),
  ]) {
    assert.ok(accepts(manifest), errorsOf(manifest).join("\n"));
  }
  for (const manifest of [atRoot("observability", {}), atRoot("observability", { otlp: {} }), atRoot("budgets", {}), atEdge("budgets", {})]) assert.ok(accepts(manifest), errorsOf(manifest).join("\n"));
});

test("AC8: a limit is a positive integer, -1, or digits with an optional K or M suffix, and nothing else", () => {
  for (const limit of [1, 5, 1000, 9007199254740991, -1, "-1", "5K", "5k", "10M", "10m", "400", "1K", "999M"]) {
    for (const key of ["maxAiCredits", "maxDailyAiCredits", "detectionMaxAiCredits"]) {
      assert.ok(accepts(atRoot("budgets", { [key]: limit })), `${key}: ${JSON.stringify(limit)}`);
    }
  }
  for (const limit of [0, -2, -1.5, 1.5, "0", "0K", "00K", "05K", "-2", "-1K", "5G", "5KK", "K", "", " 5", "5 ", "1e3", "NaN", null, true, [], {}]) {
    for (const key of ["maxAiCredits", "maxDailyAiCredits", "detectionMaxAiCredits"]) {
      assert.equal(accepts(atRoot("budgets", { [key]: limit })), false, `${key}: ${JSON.stringify(limit)}`);
    }
  }
});

test("AC8: the endpoint is an http or https URL without white space", () => {
  for (const endpoint of ["https://otel.example.net", "http://otel.example.net:4318/v1/traces", "https://otel.example.net/a?b=c"]) assert.ok(accepts(atRoot("observability", { otlp: { endpoint } })), endpoint);
  for (const endpoint of ["otel.example.net", "ftp://otel.example.net", "https://", "https://a b", "", "${{ secrets.OTLP_ENDPOINT }}", 5, null]) {
    assert.equal(accepts(atRoot("observability", { otlp: { endpoint } })), false, JSON.stringify(endpoint));
  }
});

test("AC8: headerSecrets maps a header name to the name of a secret: a GITHUB_ secret (any case), an expression and a literal value are refused", () => {
  assert.ok(accepts(atRoot("observability", { otlp: { headerSecrets: { Authorization: "OTLP_TOKEN", "X-Team": "_TEAM_2" } } })));
  for (const secret of ["GITHUB_TOKEN", "github_token", "GitHub_Token", "GITHUB_OTLP", "gItHuB_OTLP", "${{ secrets.OTLP_TOKEN }}", "Bearer abc 123", "1TOKEN", "A-B", "", 7, null, "A".repeat(101)]) {
    assert.equal(accepts(atRoot("observability", { otlp: { headerSecrets: { Authorization: secret } } })), false, JSON.stringify(secret));
  }
  for (const header of ["", "-Authorization", "Auth orization", "Auth:orization", "A".repeat(101)]) {
    assert.equal(accepts(atRoot("observability", { otlp: { headerSecrets: { [header]: "OTLP_TOKEN" } } })), false, JSON.stringify(header));
  }
});

test("AC8: raw headers, an unknown key at any level, a bad ifMissing and a non-string attribute are refused, each naming the key", () => {
  const named = (manifest, text) => assert.ok(errorsOf(manifest).some((error) => error.includes(text)), `${text}: ${errorsOf(manifest).join(" | ")}`);
  named(atRoot("observability", { otlp: { headers: "Authorization=abc" } }), "additionalProperties headers");
  named(atRoot("observability", { otlp: { headers: { Authorization: "abc" } } }), "additionalProperties headers");
  named(atRoot("observability", { otlp: { unknown: 1 } }), "additionalProperties unknown");
  named(atRoot("observability", { collector: {} }), "additionalProperties collector");
  named(atRoot("budgets", { maxCredits: 5 }), "additionalProperties maxCredits");
  named(atProject("budgets", { unknown: 5 }), "additionalProperties unknown");
  named(atEdge("observability", { otlp: { endpoint: "https://x.example.net", unknown: 1 } }), "additionalProperties unknown");
  for (const ifMissing of ["fail", "WARN", "", true, null]) assert.equal(accepts(atRoot("observability", { otlp: { ifMissing } })), false, JSON.stringify(ifMissing));
  for (const ifMissing of ["error", "warn", "ignore"]) assert.ok(accepts(atRoot("observability", { otlp: { ifMissing } })), ifMissing);
  for (const key of ["attributes", "resourceAttributes"]) {
    assert.equal(accepts(atRoot("observability", { otlp: { [key]: { a: 1 } } })), false, `${key}: a number`);
    assert.equal(accepts(atRoot("observability", { otlp: { [key]: ["a"] } })), false, `${key}: an array`);
    assert.ok(accepts(atRoot("observability", { otlp: { [key]: { a: "b", "c.d": "e" } } })), key);
  }
});

test("AC8: the blocks are accepted only where the schema places them", () => {
  const block = { otlp: { ifMissing: "warn" } };
  assert.equal(accepts(edit((m) => (m.projects[0].observability = block))), false, "not on the project itself");
  assert.equal(accepts(edit((m) => (m.projects[0].budgets = { maxAiCredits: 5 }))), false, "not on the project itself");
  assert.equal(accepts(edit((m) => (m.state = { dialect: "preserve", budgets: {} }))), false, "not in state");
  assert.ok(accepts(atProject("observability", block)));
  assert.ok(accepts(atEdge("observability", block)));
});

test("AC8: the experimental keys of gh-aw 1.4.x are not part of the schema", () => {
  for (const key of ["connectors", "modelRouting", "safe_output_authorization", "router"]) {
    assert.ok(errorsOf(atRoot(key, {})).some((error) => error.includes(`additionalProperties ${key}`)), key);
    assert.equal(accepts(atProject(key, {})), false, `${key} in a driftAudit`);
    assert.equal(accepts(atEdge(key, {})), false, `${key} on an edge`);
  }
  const text = JSON.stringify(schema);
  for (const key of ["modelRouting", "safe_output_authorization", "connectors"]) assert.equal(text.includes(`"${key}"`), false, key);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC9: the floor of gh-aw
// ---------------------------------------------------------------------------------------------------------------------

test("AC9: the floor is gh-aw 1.2.2 in the version gate and in the security baseline of the request", (t) => {
  assert.equal(MIN_GH_AW_VERSION, "1.2.2");
  assert.equal(referenceRequest().securityBaseline.minGhAwVersion, "1.2.2");
  assert.equal(render(t, () => {}).result.ok, true);
  for (const pin of ["1.0.1", ">=v1.0.1", "v1.2.1", "1.2.1"]) {
    const { result } = render(t, () => {}, referenceRequest({ ghAwVersionPin: pin }));
    assert.equal(result.ok, false, `a pin of ${pin}`);
  }
  const { result } = render(t, () => {}, referenceRequest({ securityBaseline: { ...referenceRequest().securityBaseline, minGhAwVersion: "1.0.1" } }));
  assert.equal(result.ok, false, "a baseline of 1.0.1");
  assert.match(JSON.stringify(result.result), /request-invalid-value/);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC9: rendering
// ---------------------------------------------------------------------------------------------------------------------

test("AC9: with no block anywhere, no workflow carries an observability or budget key", (t) => {
  const files = rendered(t, () => {});
  for (const id of AGENT_WORKFLOWS) {
    const front = fm(files, id);
    for (const key of ["observability", "max-ai-credits", "max-daily-ai-credits"]) assert.equal(key in front, false, `${id}: ${key}`);
    assert.deepEqual(front["safe-outputs"]["threat-detection"], { "continue-on-error": false }, id);
  }
  for (const [file, text] of files) assert.equal(/otlp|max-ai-credits|max-daily-ai-credits/.test(text), false, file);
});

test("AC9: empty blocks render exactly what no block renders", (t) => {
  const plain = rendered(t, () => {});
  const empty = rendered(t, (manifest) => {
    manifest.observability = { otlp: {} };
    manifest.budgets = {};
    manifest.projects[0].driftAudit.observability = {};
    manifest.dependencyEdges[1].budgets = {};
  });
  assert.deepEqual([...empty.entries()], [...plain.entries()]);
});

test("AC9: the fleet's blocks are rendered into the drift, implementation, mechanical and AI cascade workflows", (t) => {
  const files = rendered(t, withBlocks);
  for (const id of AGENT_WORKFLOWS) {
    const front = fm(files, id);
    assert.deepEqual(
      front.observability,
      {
        otlp: {
          endpoint: "https://otel.example.net:4318/v1/traces",
          headers: { Authorization: "${{ secrets.OTLP_TOKEN }}" },
          "if-missing": "warn",
          attributes: { team: "platform" },
          "resource-attributes": { "deployment.environment": "ci" },
        },
      },
      id,
    );
    assert.equal(front["max-ai-credits"], "5K", id);
    assert.equal(front["max-daily-ai-credits"], 50000, id);
    assert.deepEqual(front["safe-outputs"]["threat-detection"], { "continue-on-error": false, "max-ai-credits": 400 }, `${id}: the detection limit sits beside continue-on-error: false`);
  }
});

test("AC9: a header is the reference to its secret, and no value of any secret, and no raw header, reaches a workflow", (t) => {
  const files = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.observability.otlp.headerSecrets = { Authorization: "OTLP_TOKEN", "X-Team": "TEAM_TOKEN" };
  });
  const front = fm(files, "drift-docs-site");
  assert.deepEqual(front.observability.otlp.headers, { Authorization: "${{ secrets.OTLP_TOKEN }}", "X-Team": "${{ secrets.TEAM_TOKEN }}" });
  for (const id of AGENT_WORKFLOWS) {
    const text = files.get(`${W}/${id}.md`);
    assert.equal(/headerSecrets|header-secrets|if_missing|ifMissing|resourceAttributes/.test(text), false, `${id}: the manifest's spellings stay in the manifest`);
    assert.equal(/Bearer|Basic [A-Za-z0-9+/=]{8,}/.test(text), false, id);
  }
});

test("AC9: each limit renders on its own, and a limit that is not set renders no key", (t) => {
  const only = (budgets) => fm(rendered(t, (manifest) => (manifest.budgets = budgets)), "drift-docs-site");
  const credits = only({ maxAiCredits: 2500 });
  assert.equal(credits["max-ai-credits"], 2500);
  assert.equal("max-daily-ai-credits" in credits, false);
  assert.deepEqual(credits["safe-outputs"]["threat-detection"], { "continue-on-error": false });
  const daily = only({ maxDailyAiCredits: "1M" });
  assert.equal(daily["max-daily-ai-credits"], "1M");
  assert.equal("max-ai-credits" in daily, false);
  const detection = only({ detectionMaxAiCredits: "2K" });
  assert.deepEqual(detection["safe-outputs"]["threat-detection"], { "continue-on-error": false, "max-ai-credits": "2K" });
  assert.equal("max-ai-credits" in detection, false, "the detection limit is not the limit of the agent");
  assert.equal("observability" in detection, false);
});

test("AC9: -1 (no limit) stays in the frontmatter, as the integer or the string that the manifest holds", (t) => {
  const front = fm(rendered(t, (manifest) => (manifest.budgets = { maxAiCredits: -1, maxDailyAiCredits: "-1", detectionMaxAiCredits: -1 })), "drift-docs-site");
  assert.strictEqual(front["max-ai-credits"], -1);
  assert.strictEqual(front["max-daily-ai-credits"], "-1");
  assert.strictEqual(front["safe-outputs"]["threat-detection"]["max-ai-credits"], -1);
});

test("AC9: a project's block is laid over the fleet's field by field, so that one field set there never drops another of the fleet's", (t) => {
  const files = rendered(t, (manifest) => {
    manifest.budgets = { maxAiCredits: "5K", maxDailyAiCredits: 50000, detectionMaxAiCredits: 400 };
    manifest.projects[0].driftAudit.budgets = { maxDailyAiCredits: 20000 };
  });
  const own = fm(files, "drift-docs-site");
  assert.equal(own["max-ai-credits"], "5K", "kept from the fleet");
  assert.equal(own["max-daily-ai-credits"], 20000, "the project's own");
  assert.equal(own["safe-outputs"]["threat-detection"]["max-ai-credits"], 400, "kept from the fleet");
  assert.deepEqual(
    ["max-ai-credits", "max-daily-ai-credits"].map((key) => fm(files, "implement-docs-site")[key]),
    ["5K", 20000],
    "the implementation workflow takes the project's blocks too (renderImplement carries them explicitly)",
  );
  const other = fm(files, "drift-lab-content");
  assert.deepEqual([other["max-ai-credits"], other["max-daily-ai-credits"]], ["5K", 50000], "another project keeps the fleet's block");
});

test("AC9: a fleet limit of -1 survives a project that sets another limit", (t) => {
  const files = rendered(t, (manifest) => {
    manifest.budgets = { maxAiCredits: -1 };
    manifest.projects[0].driftAudit.budgets = { maxDailyAiCredits: 20000 };
  });
  const own = fm(files, "drift-docs-site");
  assert.strictEqual(own["max-ai-credits"], -1);
  assert.equal(own["max-daily-ai-credits"], 20000);
});

test("AC9: an edge's block is laid over the fleet's too, for a mechanical and for an AI edge", (t) => {
  const files = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.dependencyEdges[0].budgets = { maxAiCredits: 100 };
    manifest.dependencyEdges[1].budgets = { detectionMaxAiCredits: "-1" };
    manifest.dependencyEdges[1].observability = { otlp: { ifMissing: "ignore" } };
  });
  const mechanical = fm(files, "cascade-mechanical-docs-to-hub");
  assert.deepEqual([mechanical["max-ai-credits"], mechanical["max-daily-ai-credits"], mechanical["safe-outputs"]["threat-detection"]["max-ai-credits"]], [100, 50000, 400]);
  const ai = fm(files, "cascade-ai-lab-to-hub");
  assert.deepEqual([ai["max-ai-credits"], ai["max-daily-ai-credits"], ai["safe-outputs"]["threat-detection"]["max-ai-credits"]], ["5K", 50000, "-1"]);
  assert.equal(ai.observability.otlp["if-missing"], "ignore", "the edge's field");
  assert.equal(ai.observability.otlp.endpoint, OTLP.endpoint, "the fleet's other fields stay");
  assert.deepEqual(ai.observability.otlp.headers, { Authorization: "${{ secrets.OTLP_TOKEN }}" });
});

test("AC9: headerSecrets, attributes and resourceAttributes merge key by key, and an own endpoint replaces the fleet's", (t) => {
  const files = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.projects[0].driftAudit.observability = {
      otlp: {
        endpoint: "https://collector.example.org/v1/traces",
        headerSecrets: { "X-Team": "TEAM_TOKEN" },
        attributes: { service: "docs", team: "docs" },
        resourceAttributes: { region: "eu" },
      },
    };
  });
  const own = fm(files, "drift-docs-site").observability.otlp;
  assert.equal(own.endpoint, "https://collector.example.org/v1/traces");
  assert.deepEqual(own.headers, { Authorization: "${{ secrets.OTLP_TOKEN }}", "X-Team": "${{ secrets.TEAM_TOKEN }}" });
  assert.deepEqual(own.attributes, { service: "docs", team: "docs" });
  assert.deepEqual(own["resource-attributes"], { "deployment.environment": "ci", region: "eu" });
  assert.equal(own["if-missing"], "warn", "a field that the project does not set stays the fleet's");
  assert.equal(fm(files, "drift-lab-content").observability.otlp.endpoint, OTLP.endpoint, "another project keeps the fleet's block");
});

test("AC9: the host of a static endpoint joins the network allowlist, the URLs of the Copilot engine and the acknowledgement; nothing else of the URL does", (t) => {
  const files = rendered(t, withBlocks);
  for (const id of ["drift-docs-site", "implement-docs-site", "drift-lab-content", "implement-lab-content"]) {
    const front = fm(files, id);
    assert.deepEqual(front.network.allowed, ["example.org", "otel.example.net"], id);
    assert.deepEqual(front.engine.args, ["--allow-url", "example.org", "--allow-url", "otel.example.net"], id);
  }
  assert.deepEqual(fm(files, "cascade-mechanical-docs-to-hub").network.allowed, ["otel.example.net"]);
  assert.deepEqual(fm(files, "cascade-ai-lab-to-hub").network.allowed, ["api.github.com", "otel.example.net"]);
  for (const id of AGENT_WORKFLOWS) assert.equal(JSON.stringify(fm(files, id).network).includes("4318"), false, `${id}: no port or path in the allowlist`);
  const work = createWorkspace(t, { mutate: withBlocks });
  const ack = buildAcks(referenceRequest(), { cwd: work.dir }).drift.find((entry) => entry.workflowId === "drift-docs-site");
  assert.deepEqual(ack.allowedNetworkDomains, ["example.org", "otel.example.net"]);
});

test("AC9: a host that is already listed is listed once, and an endpoint in capitals is lower-cased", (t) => {
  const files = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.observability.otlp.endpoint = "https://Example.ORG:4318/";
  });
  assert.deepEqual(fm(files, "drift-docs-site").network.allowed, ["example.org"]);
  assert.deepEqual(fm(files, "drift-docs-site").engine.args, ["--allow-url", "example.org"]);
});

test("AC9: a fleet with budgets and no endpoint changes no network allowlist", (t) => {
  const plain = rendered(t, () => {});
  const budgeted = rendered(t, (manifest) => (manifest.budgets = BUDGETS));
  for (const id of AGENT_WORKFLOWS) {
    assert.deepEqual(fm(budgeted, id).network, fm(plain, id).network, id);
    assert.deepEqual(fm(budgeted, id).engine, fm(plain, id).engine, id);
  }
});

test("AC9: .github/workflows/aw.json never carries the blocks: it renders the same with and without them", (t) => {
  const plain = rendered(t, () => {});
  const blocked = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.projects[0].driftAudit.budgets = { maxAiCredits: 1 };
    manifest.dependencyEdges[0].observability = { otlp: { ifMissing: "ignore" } };
  });
  const text = blocked.get(`${W}/aw.json`);
  assert.equal(text, plain.get(`${W}/aw.json`));
  const config = JSON.parse(text);
  assert.equal(config.strict, true);
  assert.deepEqual(Object.keys(config).filter((key) => key !== "strict" && key !== "protected_files"), []);
});

test("AC9: the blocks change only the workflows that they apply to: the router is the same text, and the prompts are untouched", (t) => {
  const plain = rendered(t, () => {});
  const blocked = rendered(t, withBlocks);
  assert.equal(blocked.get(`${W}/cascade-router.yml`), plain.get(`${W}/cascade-router.yml`));
  for (const id of AGENT_WORKFLOWS) assert.equal(bodyOf(blocked.get(`${W}/${id}.md`)), bodyOf(plain.get(`${W}/${id}.md`)), `${id}: the prompt`);
});

test("AC9: a rendering with the blocks is deterministic", (t) => {
  assert.deepEqual([...rendered(t, withBlocks).entries()], [...rendered(t, withBlocks).entries()]);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC9: what the reconciler refuses
// ---------------------------------------------------------------------------------------------------------------------

for (const [endpoint, why] of [
  ["https://user:secret@otel.example.net/v1/traces", "embeds credentials"],
  ["https://token@otel.example.net", "embeds credentials"],
  ["https://10.1.2.3:4318", "an IP literal"],
  ["http://127.0.0.1:4318", "an IP literal"],
  ["https://[::1]:4318", "an IP literal"],
  ["https://*.example.net", "a wildcard"],
  ["https://otel.*.example.net/v1", "a wildcard"],
  ["https://%2A.example.net", "a wildcard"],
]) {
  for (const [place, put] of [
    ["the fleet", (manifest) => (manifest.observability = { otlp: { endpoint } })],
    ["a project", (manifest) => (manifest.projects[0].driftAudit.observability = { otlp: { endpoint } })],
    ["an edge", (manifest) => (manifest.dependencyEdges[0].observability = { otlp: { endpoint } })],
  ]) {
    test(`AC9: an endpoint with ${why} (${endpoint}) in ${place} is refused as observability-endpoint-invalid`, (t) => {
      const errors = refusals(t, put);
      assert.ok(errors.some((error) => error.startsWith("observability-endpoint-invalid: ")), errors.join("\n"));
      assert.equal(errors.some((error) => error.includes("secret@") || error.includes("user:secret")), false, "the refusal does not echo a credential");
    });
  }
}

test("AC9: the refusal of an endpoint writes no file and names the manifest location of the endpoint", (t) => {
  const { work, result } = render(t, (manifest) => (manifest.projects[1].driftAudit.observability = { otlp: { endpoint: "https://10.0.0.1" } }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.files ?? new Map(), new Map());
  const errors = result.result.validationResults.flatMap((entry) => entry.errors);
  assert.ok(errors.some((error) => error.includes("#/projects/1/driftAudit/observability/otlp/endpoint")), errors.join("\n"));
  assert.equal(fs.existsSync(`${work.dir}/.github`), false);
});

test("AC9: an expression opener anywhere in a block is refused by the rule that refuses it everywhere", (t) => {
  for (const put of [
    (manifest) => (manifest.observability = { otlp: { attributes: { team: "${{ secrets.TEAM }}" } } }),
    (manifest) => (manifest.observability = { otlp: { resourceAttributes: { "${{ x }}": "y" } } }),
    (manifest) => (manifest.projects[0].driftAudit.observability = { otlp: { attributes: { team: "${{ vars.TEAM }}" } } }),
    (manifest) => (manifest.budgets = { maxAiCredits: "${{ vars.LIMIT }}" }),
  ]) {
    const { result } = render(t, put);
    assert.equal(result.ok, false);
  }
  const errors = refusals(t, (manifest) => (manifest.observability = { otlp: { attributes: { team: "${{ secrets.TEAM }}" } } }));
  assert.ok(errors.some((error) => error.startsWith("manifest-expression-opener: ")), errors.join("\n"));
});

/** The drift workflow of the mini fleet, re-serialised with `change` applied to its frontmatter. */
function withFrontmatter(files, id, change) {
  const file = `${W}/${id}.md`;
  const front = frontmatterOf(files.get(file));
  change(front);
  return new Map(files).set(file, `---\n${YAML.stringify(front, { lineWidth: 0, indent: 2, aliasDuplicateObjects: false, minContentWidth: 0 })}---\n\n${bodyOf(files.get(file))}\n`);
}

test("AC9: checkRendered refuses an OTLP header that is not the reference to a secret (otlp-header-literal), and accepts the ones that the renderer writes", (t) => {
  const files = rendered(t, withBlocks);
  const manifest = miniManifest();
  withBlocks(manifest);
  const flagged = (changed) => checkRendered(changed, referenceRequest(), manifest).filter((entry) => !entry.valid);
  assert.deepEqual(flagged(files), []);
  for (const literal of ["abc123", "Bearer abc123", "${{ secrets.OTLP_TOKEN }} ", "${{ vars.OTLP_TOKEN }}", "${{ secrets.A }}${{ secrets.B }}", "${{ secrets.OTLP_TOKEN || 'x' }}", "${{ secrets.GITHUB_TOKEN }}", "${{ secrets.github_token }}", "${{ secrets.GitHub_Token }}", "", 7, null]) {
    const changed = withFrontmatter(files, "drift-docs-site", (front) => (front.observability.otlp.headers.Authorization = literal));
    const results = flagged(changed);
    assert.deepEqual(results.map((entry) => entry.file), [`${W}/drift-docs-site.md`], JSON.stringify(literal));
    assert.ok(results[0].errors.some((error) => error.startsWith("otlp-header-literal: ")), results[0].errors.join("\n"));
  }
  const asString = withFrontmatter(files, "drift-docs-site", (front) => (front.observability.otlp.headers = "Authorization=abc"));
  assert.ok(flagged(asString)[0].errors.some((error) => error.startsWith("otlp-header-literal: ")), "the deprecated comma-separated form is a literal too");
});

test("AC9: checkRendered looks at no other key of the block: an endpoint that comes from a variable is not a header", (t) => {
  const files = rendered(t, withBlocks);
  const manifest = miniManifest();
  withBlocks(manifest);
  const changed = withFrontmatter(files, "drift-docs-site", (front) => (front.observability.otlp.endpoint = "${{ secrets.OTLP_ENDPOINT }}"));
  assert.deepEqual(checkRendered(changed, referenceRequest(), manifest).filter((entry) => !entry.valid), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC9: the real compiler (opt-in)
// ---------------------------------------------------------------------------------------------------------------------

test("AC9 real compiler: every workflow of a fleet with the blocks everywhere compiles under gh aw compile --strict", { skip: SKIP_REAL_GH_AW }, (t) => {
  assertGhAwAtLeast("1.2.2");
  const files = rendered(t, (manifest) => {
    withBlocks(manifest);
    manifest.projects[0].driftAudit.budgets = { maxDailyAiCredits: "20K" };
    manifest.projects[0].driftAudit.observability = { otlp: { headerSecrets: { "X-Team": "TEAM_TOKEN" } } };
    manifest.dependencyEdges[0].budgets = { maxAiCredits: -1, detectionMaxAiCredits: "-1" };
    manifest.dependencyEdges[1].observability = { otlp: { ifMissing: "ignore" } };
  });
  const outcome = compileStrict(t, files, { actionsLock: ACTIONS_LOCK });
  assert.equal(outcome.results.length, 7, outcome.stderr);
  assert.deepEqual(outcome.results.filter((entry) => entry.valid !== true), []);
  assert.equal(outcome.code, 0, outcome.stderr);
});

test("AC9 real compiler: the compiler reads the keys: a limit that it refuses (0) fails the workflow that carries it, which the manifest schema keeps out", { skip: SKIP_REAL_GH_AW }, (t) => {
  assertGhAwAtLeast("1.2.2");
  const files = rendered(t, withBlocks);
  const outcome = compileStrict(t, withFrontmatter(files, "drift-docs-site", (front) => (front["max-ai-credits"] = 0)), { actionsLock: ACTIONS_LOCK });
  const invalid = outcome.results.filter((entry) => entry.valid !== true);
  assert.deepEqual(invalid.map((entry) => entry.workflow), ["drift-docs-site.md"], JSON.stringify(outcome.results));
  assert.ok(workflowsOf(files).length >= 6);
});
