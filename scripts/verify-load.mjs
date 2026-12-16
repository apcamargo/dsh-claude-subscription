/**
 * Load the plugin through the real cordis runtime with mocked DSH services.
 * It covers inject resolution, Config parsing, per-route adapters, OAuth staging
 * against a stubbed token endpoint, the account mirror and routes, command
 * handlers with and without accounts, usage and catalog engines, and disposal.
 *
 * The run is network-free: no browser opens (`openBrowser: false`) and every
 * fetch target is stubbed.
 *
 * Run: node scripts/verify-load.mjs
 */

import { Context } from "@deepseek-ai/cordis";
import * as plugin from "../lib/index.js";
import { hashRoute, identityOf } from "../lib/credentials.js";
import { ALLOWANCE_429_BODY } from "../test/fixtures.mjs";
import { applyPathOp } from "../test/apply-path-op.mjs";

/** Build the fake DSH services and record what the plugin registers. */
function makeServices() {
  const registered = {
    published: new Map(),
    adapters: [],
    flows: [],
    commands: [],
    disposed: [],
    disposers: [],
    directory: [],
    discovery: [],
    beginRequests: [],
    replaces: [],
    liveAdapters: new Set(),
  };

  const llm = {
    registerAdapter(routes, adapter) {
      registered.adapters.push({ routes, adapter });
      // The real registry snapshots providerInfo at registration and on replace.
      // The picker shows the latest snapshot's name.
      for (const route of routes) registered.published.set(route, adapter.providerInfo(route).name);
      for (const route of routes) registered.liveAdapters.add(route);
      const label = `adapter:${routes.join(",")}`;
      const disposer = () => {
        registered.disposed.push(label);
        for (const route of routes) registered.liveAdapters.delete(route);
      };
      // The real handle's `replace(next)` re-asserts the route set. A changed
      // picker heading publishes through it.
      disposer.replace = (next) => {
        registered.replaces.push({ routes: next });
        for (const route of next) registered.published.set(route, adapter.providerInfo(route).name);
      };
      registered.disposers.push(disposer);
      return disposer;
    },
    registerConfigurableProviders(entries) {
      registered.directory.push(entries);
      return {
        replace: (next) => {
          registered.directory[registered.directory.length - 1] = next;
        },
      };
    },
    registerModelDiscovery(ns, handler) {
      registered.discovery.push({ ns, handler });
      const disposer = () => registered.disposed.push("discovery");
      registered.disposers.push(disposer);
      return disposer;
    },
  };

  const records = new Map();
  const credentials = {
    async readRecord(key) {
      return records.get(key);
    },
    async describeRecord(key) {
      const record = records.get(key);
      return record === undefined
        ? { key, configured: false }
        : { key, configured: true, kind: record.kind };
    },
    async listRecords() {
      return [...records].map(([key, record]) => ({ key, kind: record.kind }));
    },
    async modifyRecord(key, mutate) {
      // Returning undefined from the mutation skips the write, as in the real
      // store.
      const current = records.get(key);
      const next = await mutate(current);
      if (next === undefined) return current;
      records.set(key, next);
      return next;
    },
    async deleteRecord(key) {
      records.delete(key);
    },
    async resolve(ref) {
      return undefined;
    },
  };

  const authorization = {
    registerFlow(flow) {
      registered.flows.push(flow);
      const disposer = () => registered.disposed.push("flow");
      registered.disposers.push(disposer);
      return disposer;
    },
    // Command handlers must not start OAuth. Section 4 runs the flow against a
    // stubbed endpoint. This `begin` records the request and returns a cancelled
    // result.
    async begin(request) {
      registered.beginRequests.push(request);
      return { status: "cancelled" };
    },
  };

  const commands = {
    register(definition) {
      registered.commands.push(definition);
    },
  };

  const userQuestions = {
    // Sections can set `answer` to a function that returns a response. Without
    // it, `ask` throws ASK_CANCELLED and commands that ask for confirmation stop
    // before touching the store.
    answer: undefined,
    async ask(request) {
      if (this.answer === undefined) {
        throw Object.assign(new Error("The question was dismissed"), { code: "ASK_CANCELLED" });
      }
      return this.answer(request);
    },
  };

  // Settings service for the plugin's inner inject. `describe()` runs
  // synchronously on the host and returns the projected section. `mutate()`
  // applies path ops of any depth. applyPathOp creates intermediate objects and
  // honors dict fields. While an entry's fiber is still starting, `describe()`
  // omits it and the service refuses writes (`hideEntry`).
  const settingsState = { hideEntry: false };
  const sections = new Map();
  const revisions = new Map();
  const settings = {
    mutates: [],
    configure() {
      return () => {};
    },
    describe() {
      return [...sections.entries()]
        .filter(([ns]) => !(settingsState.hideEntry && ns === "claude-subscription"))
        .map(([ns, value]) => ({ ns, value, revision: revisions.get(ns) ?? 0 }));
    },
    async mutate(ns, ops) {
      if (settingsState.hideEntry && ns === "claude-subscription") {
        throw new Error(`Plugin entry "${ns}" is no longer configurable`);
      }
      this.mutates.push({ ns, ops });
      let section = sections.get(ns) ?? {};
      for (const op of ops) section = applyPathOp(section, op.path, op);
      sections.set(ns, section);
      revisions.set(ns, (revisions.get(ns) ?? 0) + 1);
    },
  };

  return {
    registered,
    settings,
    settingsState,
    userQuestions,
    services: { llm, credentials, authorization, commands, userQuestions, settings },
  };
}

const { registered, settings, settingsState, userQuestions, services } = makeServices();

const ctx = new Context();
for (const [name, service] of Object.entries(services)) ctx.provide(name, service);

const assert = (await import("node:assert/strict")).default;

const FIRST_ROUTE = hashRoute(identityOf({ accountId: "a-1", orgId: "o-1" }));
const SECOND_ROUTE = hashRoute(identityOf({ accountId: "a-2", orgId: "o-2" }));
const STALE_ROUTE = hashRoute(identityOf({ accountId: "a-3", orgId: "o-3" }));
const HIDDEN_ROUTE = hashRoute(identityOf({ accountId: "a-5", orgId: "o-5" }));
const OTHER_ROUTE = hashRoute(identityOf({ accountId: "a-6", orgId: "o-6" }));
const CATALOG_ROUTE = OTHER_ROUTE;
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const jsonResponse = (payload) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const USAGE_FIXTURE = {
  limits: [
    { kind: "session", percent: 42, resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString() },
    { group: "weekly", kind: "weekly", percent: 71 },
    {
      kind: "weekly_scoped",
      group: "weekly",
      percent: 12,
      scope: { model: { display_name: "Fable" } },
    },
  ],
  extra_usage: {
    is_enabled: true,
    utilization: 8,
    used_credits: 250,
    monthly_limit: 1000,
    currency: "USD",
    decimal_places: 2,
  },
};
const PROFILE_FIXTURE = {
  organization: { organization_type: "claude_max", rate_limit_tier: "claude_max_standard" },
};
const CATALOG_FIXTURE = {
  model_selector_config: [
    {
      models: [
        {
          id: "claude-fable-5-1",
          name: "Fable 5.1",
          runtime: {
            max_input_tokens: 1_000_000,
            max_output_tokens: 128_000,
            effort_levels: ["low", "medium", "high", "xhigh", "max"],
            default_effort: "high",
            family: "fable",
          },
        },
        {
          id: "claude-opus-5-5",
          name: "Opus 5.5",
          runtime: {
            max_input_tokens: 1_000_000,
            max_output_tokens: 128_000,
            effort_levels: ["low", "medium", "high", "xhigh", "max"],
            default_effort: "medium",
            family: "opus",
          },
        },
        {
          id: "claude-sonnet-5",
          name: "Sonnet 5",
          runtime: {
            max_input_tokens: 1_000_000,
            max_output_tokens: 128_000,
            effort_levels: ["low", "high"],
            default_effort: "high",
            family: "sonnet",
          },
        },
        {
          id: "claude-haiku-4-5-20251001",
          name: "Haiku 4.5",
          runtime: { max_input_tokens: 200_000, max_output_tokens: 64_000, family: "haiku" },
        },
      ],
    },
  ],
};
globalThis.fetch = async (url) => {
  const target = String(url);
  if (target === "https://api.anthropic.com/api/oauth/usage") return jsonResponse(USAGE_FIXTURE);
  if (target === "https://api.anthropic.com/api/oauth/profile")
    return jsonResponse(PROFILE_FIXTURE);
  if (target === "https://api.anthropic.com/api/model_selector/cc")
    return jsonResponse(CATALOG_FIXTURE);
  // Fail closed: the run is network-free, so any unstubbed URL throws.
  throw new Error(`unexpected fetch ${target}`);
};

const catalogEntry = (row) => ({
  id: row.id,
  name: row.name,
  contextWindow: row.runtime.max_input_tokens,
  maxTokens: row.runtime.max_output_tokens,
  input: ["text", "image"],
  ...(row.runtime.effort_levels === undefined ? {} : { effortLevels: row.runtime.effort_levels }),
  ...(row.runtime.default_effort === undefined
    ? {}
    : { defaultEffort: row.runtime.default_effort }),
  ...(row.runtime.family === undefined ? {} : { family: row.runtime.family }),
});
const CATALOG_ENTRIES = CATALOG_FIXTURE.model_selector_config[0].models.map(catalogEntry);
const seededCatalog = {
  accounts: Object.fromEntries(
    [FIRST_ROUTE, OTHER_ROUTE].map((route) => [
      route,
      { fetchedAt: Date.now(), etag: null, models: CATALOG_ENTRIES },
    ]),
  ),
};

// Mount as a loader would, with raw config going through the plugin's Config.
// Passing an already-parsed value would validate the volatile wrapper again
// and fail. The seeded catalog stands in for a prior snapshot because this
// settings mock does not feed volatile writes back into the mounted config.
const rawConfig = {
  debug: true,
  extraBetas: ["test-beta-0001"],
  openBrowser: false,
  catalog: seededCatalog,
};
const pluginFiber = ctx.plugin(plugin, rawConfig);
await pluginFiber;
// Give ctx.inject registrations time to settle on their own fibers.
await new Promise((resolve) => setTimeout(resolve, 20));

const settingsOf = () => settings.describe().find((row) => row.ns === "claude-subscription")?.value;

// 1. The built-in editor stubs third-party namespaces, so the plugin adds no
// configurable-provider directory row. The Config defaults parse.
assert.equal(
  registered.directory.length,
  0,
  "no configurable-provider row (the built-in editor stubs third-party namespaces)",
);
// The kill switch is a config default, on unless an operator opts out.
assert.equal(plugin.Config({}).systemPromptUpdates, true);
assert.equal(plugin.Config({ systemPromptUpdates: false }).systemPromptUpdates, false);

// 1b. Model discovery registers for the settings namespace and serves the
// built-in catalog to the browser card's "Fetch models". A discovery call
// without `ping:` does not refresh an account.
{
  const discovery = registered.discovery.find(
    (candidate) => candidate.ns === "claude-subscription",
  );
  assert.ok(discovery, "model discovery is registered for the settings namespace");
  const found = await discovery.handler({ provider: "claude-subscription" });
  assert.equal(found.length, 0, "no reading exists before an account signs in");
  // With no account yet, a ping for its future route publishes no snapshot.
  await discovery.handler({ provider: `ping:${FIRST_ROUTE}` });
  await settle(30);
  assert.equal(
    settings.mutates.some(
      (call) => call.ops[0]?.op === "set" && call.ops[0]?.path?.[0] === "usage",
    ),
    false,
    "a ping for a route that is not an account publishes no snapshot",
  );
}

// 2. The authorization flow registers under the login staging key. The account's
// route depends on its identity, known only after the OAuth exchange. The host
// authorization seam confirms the commit it observed on the flow's own key.
assert.equal(registered.flows.length, 1);
assert.equal(registered.flows[0].key, "claude-subscription/login-staging");
assert.equal(registered.flows[0].methods[0].id, "oauth");

// 3. Every command handler runs on an accountless install.
{
  for (const command of registered.commands) {
    const outcome = await command.handler({
      agent: { name: "verify-load" },
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success", `${command.name} runs with no credential stored`);
    if (command.name === "claude-account") {
      const lines = outcome.text.split("\n");
      assert.equal(lines[0], "Claude account");
      assert.equal(lines[1], "Auth: Not signed in");
      assert.match(lines[2], /^Note: No Claude credential stored\./);
    }
  }
  assert.equal(registered.beginRequests.length, 1, "login begins the authorization flow");
  assert.equal(
    registered.beginRequests[0].key,
    registered.flows[0].key,
    "the command drives the plugin's own flow",
  );
  assert.equal(
    await services.credentials.readRecord("claude-subscription/login-staging"),
    undefined,
    "a cancelled login leaves no staging record",
  );
}

// 4. The full flow runs against a stubbed token endpoint. Its session commits the
// grant to the staging key, and the flow then stores the account on the hash
// route for its identity.
const flow = registered.flows[0];
const committed = [];
{
  const tokenRequests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.anthropic.com/v1/oauth/token")) {
      tokenRequests.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          access_token: "sk-ant-oat01-verify",
          refresh_token: "r-verify",
          expires_in: 3600,
          account: { uuid: "a-1", email_address: "verify@example.com" },
          organization: { uuid: "o-1", name: "Verify Org" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    await flow.run({
      method: "oauth",
      signal: new AbortController().signal,
      notify() {},
      prompt: async () => "verify-code",
      commit: async (record) => {
        committed.push(record);
        // The real seam writes through credentials and fires the store event. This
        // harness does both by hand.
        await services.credentials.modifyRecord(flow.key, () => record);
        ctx.emit("credentials/record-updated", flow.key);
      },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(tokenRequests.length, 1, "exactly one token exchange");
  assert.equal(tokenRequests[0].grant_type, "authorization_code");
  assert.equal(tokenRequests[0].code, "verify-code");
  assert.equal(committed.length, 1, "the flow commits the grant through the session");
  assert.equal(committed[0].kind, "grant");
  assert.equal(committed[0].payload.access, "sk-ant-oat01-verify");
  assert.equal(committed[0].payload.email, "verify@example.com");
  assert.deepEqual(
    JSON.parse(JSON.stringify(committed[0].payload)),
    committed[0].payload,
    "the payload survives the store's strict JSON validation",
  );
  const stored = await services.credentials.readRecord(`claude-subscription/${FIRST_ROUTE}`);
  assert.equal(stored.kind, "grant");
  assert.equal(stored.payload.email, "verify@example.com");
  assert.ok(Number.isFinite(stored.payload.addedAt), "the adopted grant carries its sign-in order");
  // The flow leaves the staging record for the seam's post-attempt check. The
  // command's finally block removes it.
  assert.ok(
    await services.credentials.readRecord("claude-subscription/login-staging"),
    "the flow leaves the staging record for the command to retire",
  );
}

// 4b. The adopted account's record event resyncs routes and writes the display
// mirror. This fake store does not fire `credentials/record-updated`, so the
// harness emits it.
ctx.emit("credentials/record-updated", `claude-subscription/${FIRST_ROUTE}`);
await settle(150);
{
  const mirrorOp = settings.mutates
    .filter((call) => call.ops[0]?.path?.[0] === "accounts")
    .map((call) => call.ops[0])
    .filter((op) => op.path[1] === "mirror")
    .at(-1);
  assert.ok(mirrorOp, "the account mirror was written");
  assert.deepEqual(mirrorOp.path, ["accounts", "mirror"]);
  assert.deepEqual(
    mirrorOp.value.accounts.map((account) => [account.route, account.email, account.status]),
    [[FIRST_ROUTE, "verify@example.com", "signedIn"]],
  );
  assert.equal(registered.liveAdapters.has(FIRST_ROUTE), true, "the account's route is registered");
  assert.equal(registered.adapters.length, 1, "one adapter, one route");
  assert.deepEqual(registered.adapters[0].routes, [FIRST_ROUTE]);
}
const adapter = registered.adapters[0].adapter;
// The picker heading names the plan after the background lookup.
assert.match(adapter.providerInfo(FIRST_ROUTE).name, /^Claude (subscription|Max)$/);

// 5. Catalog access and the OAuth capability declaration for this route.
{
  // The record event fetched the fixture selector. Wait for the background
  // publish before reading the models.
  await settle(400);
  const models = await adapter.listModels(FIRST_ROUTE);
  assert.equal(models.length, 4);
  assert.equal(models[0].id, "claude-fable-5-1");
  const info = await adapter.resolveModel(FIRST_ROUTE, "claude-opus-5-5", undefined);
  assert.equal(info.context.contextWindow, 1000000);
  assert.equal(info.reasoning.defaultEffort, "medium");
  // The catalog leaves prompt-update capability unset. prepareCall declares it for
  // every model on this OAuth route.
  assert.equal(info.systemPromptUpdate, undefined);
}
// 6. Credential round trip. The stored grant serves prepareCall.
const prepared = await adapter.prepareCall(FIRST_ROUTE, "claude-haiku-4-5-20251001", undefined);
assert.equal(prepared.model.id, "claude-haiku-4-5-20251001");
assert.equal(typeof prepared.stream, "function");
assert.equal(prepared.model.systemPromptUpdate, "in-history");

// 6b. With an account stored, every handler runs again. A dismissed
// confirmation (`ASK_CANCELLED`) stops login and logout before they touch the
// grant. `/claude-usage` fetches the plan endpoints with the stored token.
{
  let usageOutcome;
  let accountOutcome;
  for (const command of registered.commands) {
    const outcome = await command.handler({
      agent: { name: "verify-load" },
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success", `${command.name} runs with a credential stored`);
    if (command.name === "claude-usage") usageOutcome = outcome;
    if (command.name === "claude-account") accountOutcome = outcome;
  }
  const accountLines = accountOutcome.text.split("\n");
  assert.equal(accountLines[0], "Claude account");
  assert.equal(accountLines[1], "Auth: Subscription (OAuth)");
  assert.equal(accountLines[2], "Account: verify@example.com");
  assert.equal(accountLines[3], "Organization: Verify Org");
  assert.equal(accountLines[4], "Plan: Max");
  assert.ok(accountLines.includes(`Route: ${FIRST_ROUTE}`), "the account text names its route");
  const lines = usageOutcome.text.split("\n");
  assert.equal(lines[0], "Claude usage");
  assert.equal(lines[1], "Account: verify@example.com");
  assert.equal(lines[2], `Route: ${FIRST_ROUTE}`);
  assert.equal(lines[3], "Plan: Max");
  assert.match(lines.at(-1), /^Observed: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.ok(
    !Number.isNaN(Date.parse(lines.at(-1).slice("Observed: ".length))),
    "Observed stamps a parseable ISO time",
  );
  assert.match(usageOutcome.text, /\[████████░░░░░░░░░░░░\] 42% used/);
}
assert.ok(
  await services.credentials.readRecord(`claude-subscription/${FIRST_ROUTE}`),
  "a dismissed logout keeps the stored credential",
);

// 6c. Storing a second account resyncs the route set with a second adapter named
// for that account. Targeted commands can reach it.
{
  await services.credentials.modifyRecord(`claude-subscription/${SECOND_ROUTE}`, () => ({
    kind: "grant",
    payload: {
      access: "sk-ant-oat01-second",
      refresh: "r2",
      expires: Date.now() + 3600_000,
      email: "other@example.com",
      accountId: "a-2",
      orgId: "o-2",
      plan: "Ultra",
      addedAt: Date.now(),
    },
  }));
  ctx.emit("credentials/record-updated", `claude-subscription/${SECOND_ROUTE}`);
  await settle(150);
  const second = registered.adapters.find((entry) => entry.routes[0] === SECOND_ROUTE);
  assert.ok(second, "the second account's adapter is registered");
  assert.equal(second.adapter.providerInfo(SECOND_ROUTE).name, "Claude Ultra (other@example.com)");
  assert.equal(
    registered.adapters
      .find((entry) => entry.routes[0] === FIRST_ROUTE)
      .adapter.providerInfo(FIRST_ROUTE).name,
    "Claude Max (verify@example.com)",
    "the first account gains the email once a second account exists, and its refreshed plan",
  );
  assert.equal(
    registered.published.get(SECOND_ROUTE),
    "Claude Ultra (other@example.com)",
    "the registry was handed the final heading, not the previous one",
  );
  assert.equal(
    registered.published.get(FIRST_ROUTE),
    "Claude Max (verify@example.com)",
    "the first route's published heading gains the email",
  );
  const mirrorOp = settings.mutates.filter((call) => call.ops[0]?.path?.[1] === "mirror").at(-1)
    .ops[0];
  assert.equal(mirrorOp.value.accounts.length, 2, "the mirror lists both accounts");
  // The targeted usage command reaches the second account without asking.
  let secondUsage;
  for (const command of registered.commands) {
    if (command.name !== "claude-usage") continue;
    const outcome = await command.handler({
      agent: { name: "verify-load" },
      rawInput: "other@example.com",
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success");
    secondUsage = outcome;
  }
  assert.equal(
    secondUsage.text.split("\n")[2],
    `Route: ${SECOND_ROUTE}`,
    "the argument selected the second account",
  );
  // Seed the saved model list so logout's unset is observable.
  await settings.mutate("claude-subscription", [
    { op: "set", path: ["accounts", "models", SECOND_ROUTE], value: [{ id: "claude-haiku-4-5" }] },
  ]);
  // A confirmed logout deletes the second account's record, removes its route, and
  // drops its usage snapshot.
  userQuestions.answer = (request) => ({
    answers: request.questions.map((question) => ({ id: question.id, selected: ["Sign out"] })),
  });
  try {
    const logout = registered.commands.find((command) => command.name === "claude-logout");
    const outcome = await logout.handler({
      agent: { name: "verify-load" },
      rawInput: "other@example.com",
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success");
    assert.match(outcome.text, /Removed other@example\.com/);
    assert.match(
      outcome.text,
      /removed from this machine only/,
      "the text says the removal is local",
    );
  } finally {
    userQuestions.answer = undefined;
  }
  assert.equal(
    await services.credentials.readRecord(`claude-subscription/${SECOND_ROUTE}`),
    undefined,
    "the removed record is deleted",
  );
  await settle(200);
  assert.equal(
    registered.liveAdapters.has(SECOND_ROUTE),
    false,
    "the removed route is no longer registered",
  );
  assert.equal(
    registered.disposed.includes(`adapter:${SECOND_ROUTE}`),
    true,
    "the adapter was disposed",
  );
  assert.equal(registered.liveAdapters.has(FIRST_ROUTE), true, "the first account is unaffected");
  assert.ok(
    settings.mutates.some((call) =>
      call.ops.some(
        (op) => op.op === "unset" && op.path[0] === "usage" && op.path[2] === SECOND_ROUTE,
      ),
    ),
    "the removed account's usage snapshot is dropped",
  );
  assert.ok(
    settings.mutates.some((call) =>
      call.ops.some(
        (op) => op.op === "unset" && op.path.join("/") === `accounts/models/${SECOND_ROUTE}`,
      ),
    ),
    "the removed account's saved model list is dropped",
  );
  const latestMirror = settings.mutates.filter((call) => call.ops[0]?.path?.[1] === "mirror").at(-1)
    .ops[0];
  assert.deepEqual(
    latestMirror.value.accounts.map((account) => account.route),
    [FIRST_ROUTE],
    "the mirror drops the removed account",
  );
}

// 6d. The mirror sync survives the mount-time race with the plugin's fiber. The
// real settings service projects only active fibers, so a sync after mount is
// refused ("no longer configurable") and must retry until `describe()` returns
// the entry.
{
  const untouched = settings.mutates.length;
  settingsState.hideEntry = true;
  ctx.emit("credentials/record-updated", `claude-subscription/${FIRST_ROUTE}`);
  await settle(400);
  assert.equal(settings.mutates.length, untouched, "a refused write records nothing");
  settingsState.hideEntry = false;
  await settle(3600);
  assert.ok(settings.mutates.length > untouched, "the retry lands the refused sync");
}

// 6e. A ping publishes the signed-in account's snapshot into its per-account
// section, and an immediate re-ping is blocked by the cooldown. The persisted
// sections must also survive the Config schema at mount.
{
  const discovery = registered.discovery.find(
    (candidate) => candidate.ns === "claude-subscription",
  );
  const usageWrites = () =>
    settings.mutates.filter(
      (call) => call.ops[0]?.path?.[0] === "usage" && call.ops[0].op === "set",
    );
  const accountSnapshot = () =>
    usageWrites().filter(
      (call) => call.ops[0].path[2] === FIRST_ROUTE && call.ops[0].value.plan !== null,
    );
  // The logout above triggered a usage refresh through this account's record
  // event, so this ping falls inside the per-account fetch floor. The fetch is
  // scheduled, so wait it out.
  await discovery.handler({ provider: `ping:${FIRST_ROUTE}` });
  const deadline = Date.now() + 35_000;
  while (accountSnapshot().length === 0 && Date.now() < deadline) await settle(250);
  assert.ok(accountSnapshot().length >= 1, "the engine published the pinged account's snapshot");
  const snapshotOp = accountSnapshot().at(-1).ops[0];
  assert.deepEqual(snapshotOp.path, ["usage", "snapshots", FIRST_ROUTE]);
  const snapshot = snapshotOp.value;
  assert.equal(snapshot.plan, "Max", "the publish carries the fixture plan");
  assert.deepEqual(
    snapshot.windows.map((window) => [window.label, window.percent]),
    [
      ["5-hour", 42],
      ["Weekly", 71],
      ["Weekly (Fable only)", 12],
    ],
  );
  assert.ok(Number.isFinite(snapshot.windows[0].resetsAt), "the reset stamp is an epoch");
  const writes = accountSnapshot().length;
  await discovery.handler({ provider: `ping:${FIRST_ROUTE}` });
  await settle(150);
  assert.equal(accountSnapshot().length, writes, "the cooldown-blocked ping writes nothing");
  const persisted = settingsOf();
  const parsed = plugin.Config({
    debug: true,
    extraBetas: [],
    openBrowser: false,
    accounts: { mirror: persisted.accounts.mirror, models: persisted.accounts.models ?? {} },
    usage: { snapshots: persisted.usage.snapshots },
  });
  const unwrap = (field) => (typeof field?.get === "function" ? field.get() : field);
  assert.deepEqual(
    unwrap(parsed.usage).snapshots,
    persisted.usage.snapshots,
    "the usage snapshots survive the mount parse unchanged",
  );
  assert.deepEqual(
    unwrap(parsed.accounts).mirror,
    persisted.accounts.mirror,
    "the account mirror survives the mount parse unchanged",
  );
}

// 6f. A retry scheduled before the mount window closed must not overwrite a newer
// sync. The section generation moved on, so the stale retry returns without
// writing and the newer route stays mirrored.
{
  settingsState.hideEntry = true;
  ctx.emit("credentials/record-updated", `claude-subscription/${FIRST_ROUTE}`);
  await settle(400); // sync A was refused and retries in about a second
  settingsState.hideEntry = false;
  await services.credentials.modifyRecord(`claude-subscription/${STALE_ROUTE}`, () => ({
    kind: "grant",
    payload: {
      access: "sk-ant-oat01-stale",
      refresh: "r3",
      expires: Date.now() + 3600_000,
      email: "stale@example.com",
      accountId: "a-3",
      orgId: "o-3",
      plan: "Pro",
      addedAt: Date.now(),
    },
  }));
  ctx.emit("credentials/record-updated", `claude-subscription/${STALE_ROUTE}`);
  await settle(300); // sync B has written the mirror with the new route before A's retry
  await settle(2500); // past the 1 s retry, so A must not replay its older value
  const routes = settingsOf().accounts.mirror.accounts.map((account) => account.route);
  assert.ok(routes.includes(STALE_ROUTE), "a stale retry does not drop the newer sync's route");
  assert.ok(routes.includes(FIRST_ROUTE), "the older account is still mirrored");
}

// 6f2. When a request on an OAuth account hits a quota error with a long
// Retry-After, the plugin stores the marker and refreshes usage.
{
  const allowFetch = globalThis.fetch;
  const exhaustedUsage = {
    ...USAGE_FIXTURE,
    limits: [{ ...USAGE_FIXTURE.limits[0], percent: 100 }],
  };
  const messagesResponse = () =>
    new Response(ALLOWANCE_429_BODY, {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "7200" },
    });
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/v1/messages")) return messagesResponse();
    if (target === "https://api.anthropic.com/api/oauth/usage") return jsonResponse(exhaustedUsage);
    return allowFetch(url);
  };
  try {
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          provider: FIRST_ROUTE,
          model: "claude-haiku-4-5-20251001",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
          // The stream fails before it yields a chunk.
        }
      },
      (error) => {
        assert.equal(error.code, "QUOTA", "the long-floor allowance 429 is terminal");
        assert.equal(error.failure.providerRetryAfterMs, 7_200_000);
        return true;
      },
    );
    await settle(200); // wait for the marker write and immediate usage refresh
    const markerOp = settings.mutates.find(
      (call) => call.ops[0]?.path?.[0] === "usage" && call.ops[0]?.path?.[1] === "lastQuotaFailure",
    )?.ops[0];
    assert.ok(markerOp, "the quota failure recorded the marker");
    assert.deepEqual(markerOp.path, ["usage", "lastQuotaFailure"]);
    assert.equal(markerOp.value.route, FIRST_ROUTE);
    assert.ok(Number.isFinite(markerOp.value.at), "the marker carries its timestamp");
    const refreshed = settings.mutates
      .filter((call) => call.ops[0]?.path?.[0] === "usage" && call.ops[0].op === "set")
      .map((call) => call.ops[0])
      .filter((op) => op.path[2] === FIRST_ROUTE)
      .at(-1);
    assert.ok(refreshed, "the failure refreshed the account's usage snapshot");
    assert.equal(
      refreshed.value.windows[0].percent,
      100,
      "the refresh published the exhausted reading",
    );
  } finally {
    globalThis.fetch = allowFetch;
  }
}

// 6g. `--all` removes every stored account and cannot be combined with an explicit
// account.
{
  const logout = registered.commands.find((command) => command.name === "claude-logout");
  const before = (await services.credentials.listRecords()).length;
  const invalid = await logout.handler({
    agent: { name: "verify-load" },
    rawInput: "--all stale@example.com",
    signal: new AbortController().signal,
  });
  assert.equal(invalid.kind, "error");
  assert.match(invalid.text, /either an account or --all/);
  assert.equal(
    (await services.credentials.listRecords()).length,
    before,
    "the rejected combination changes nothing",
  );
  assert.equal(before, 2, "both stored accounts are still signed in");
  userQuestions.answer = (request) => ({
    answers: request.questions.map((question) => ({ id: question.id, selected: ["Sign out"] })),
  });
  try {
    const outcome = await logout.handler({
      agent: { name: "verify-load" },
      rawInput: "--all",
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success");
    assert.match(outcome.text, /Removed 2 accounts/);
  } finally {
    userQuestions.answer = undefined;
  }
  assert.equal(
    (await services.credentials.listRecords()).length,
    0,
    "every stored record is deleted",
  );
  await settle(200);
  assert.deepEqual(
    settingsOf().accounts.mirror.accounts,
    [],
    "the mirror lists no removed accounts",
  );
  assert.equal(
    registered.liveAdapters.size,
    0,
    "no route remains: the plugin registers nothing without an account",
  );
}

// 6h. A post-logout ping for a removed route must not recreate its usage snapshot.
// The discovery callback checks whether the route is still live and clears the
// snapshot without fetching.
{
  const discovery = registered.discovery.find(
    (candidate) => candidate.ns === "claude-subscription",
  );
  const writesForRemovedRoute = () =>
    settings.mutates.filter(
      (call) =>
        call.ops[0]?.op === "set" &&
        call.ops[0]?.path?.[0] === "usage" &&
        call.ops[0]?.path?.[2] === STALE_ROUTE,
    ).length;
  const before = writesForRemovedRoute();
  await discovery.handler({ provider: `ping:${STALE_ROUTE}` });
  await settle(100);
  assert.equal(writesForRemovedRoute(), before, "a removed route's ping publishes no snapshot");
}

// 6h2. Logout must still remove the target route when settings writes are refused.
// The route set comes from credentials.
{
  await services.credentials.modifyRecord(`claude-subscription/${OTHER_ROUTE}`, () => ({
    kind: "grant",
    payload: {
      access: "sk-ant-oat01-other",
      refresh: "r-other",
      expires: Date.now() + 3600_000,
      email: "other@example.com",
      accountId: "a-6",
      orgId: "o-6",
      plan: "Pro",
      addedAt: Date.now(),
    },
  }));
  await services.credentials.modifyRecord(`claude-subscription/${HIDDEN_ROUTE}`, () => ({
    kind: "grant",
    payload: {
      access: "sk-ant-oat01-hide",
      refresh: "r-hide",
      expires: Date.now() + 3600_000,
      email: "hide@example.com",
      accountId: "a-5",
      orgId: "o-5",
      plan: "Pro",
      addedAt: Date.now() + 1,
    },
  }));
  ctx.emit("credentials/record-updated", `claude-subscription/${HIDDEN_ROUTE}`);
  ctx.emit("credentials/record-updated", `claude-subscription/${OTHER_ROUTE}`);
  await settle(200);
  assert.equal(registered.liveAdapters.has(HIDDEN_ROUTE), true);
  settingsState.hideEntry = true;
  userQuestions.answer = (request) => ({
    answers: request.questions.map((question) => ({ id: question.id, selected: ["Sign out"] })),
  });
  try {
    const logout = registered.commands.find((command) => command.name === "claude-logout");
    const outcome = await logout.handler({
      agent: { name: "verify-load" },
      rawInput: "hide@example.com",
      signal: new AbortController().signal,
    });
    assert.equal(outcome.kind, "success");
  } finally {
    userQuestions.answer = undefined;
    settingsState.hideEntry = false;
  }
  await settle(300);
  assert.equal(
    registered.liveAdapters.has(HIDDEN_ROUTE),
    false,
    "the route is removed even while settings writes are refused",
  );
  assert.equal(registered.liveAdapters.has(OTHER_ROUTE), true, "the other account is unaffected");
}

// 6i. Cleanup removes the single-account usage field and an orphan snapshot even
// when it first runs inside the mount window. An entry that `describe()` does
// not show yet still needs cleanup, so the plugin retries the unset once it
// becomes visible. `hideEntry` models that window, and this mounts a second
// isolated instance with the legacy fields seeded.
{
  const windowHarness = makeServices();
  await windowHarness.settings.mutate("claude-subscription", [
    {
      op: "set",
      path: ["usage", "snapshot"],
      value: { observedAt: 1, plan: null, windows: [], extra: null },
    },
    {
      op: "set",
      path: ["usage", "snapshots", "claude-subscription-444444444444"],
      value: { observedAt: 1, plan: null, windows: [], extra: null },
    },
  ]);
  const seeded = windowHarness.settings
    .describe()
    .find((row) => row.ns === "claude-subscription").value;
  assert.ok(seeded.usage.snapshot !== undefined);
  assert.ok(seeded.usage.snapshots["claude-subscription-444444444444"] !== undefined);
  windowHarness.settingsState.hideEntry = true;
  const mountCtx = new Context();
  for (const [name, service] of Object.entries(windowHarness.services))
    mountCtx.provide(name, service);
  await mountCtx.plugin(plugin, { ...rawConfig });
  await settle(20);
  assert.equal(
    windowHarness.settings.mutates.some((call) => call.ops.some((op) => op.op === "unset")),
    false,
    "the first cleanup attempt is refused by the mount window",
  );
  windowHarness.settingsState.hideEntry = false;
  mountCtx.emit("credentials/record-updated", "claude-subscription/claude-subscription");
  const removableFieldsPresent = () => {
    const section = windowHarness.settings
      .describe()
      .find((row) => row.ns === "claude-subscription")?.value;
    return (
      section?.usage?.snapshot !== undefined ||
      section?.usage?.snapshots?.["claude-subscription-444444444444"] !== undefined
    );
  };
  const deadline = Date.now() + 8_000;
  while (removableFieldsPresent() && Date.now() < deadline) await settle(100);
  assert.equal(
    removableFieldsPresent(),
    false,
    "the single-account field and the stale usage snapshot are removed through the mount window",
  );
  assert.ok(
    windowHarness.settings.mutates.some((call) =>
      call.ops.some((op) => op.op === "unset" && op.path.join("/") === "usage/snapshot"),
    ),
    "the single-account usage field unset landed",
  );
  assert.ok(
    windowHarness.settings.mutates.some((call) =>
      call.ops.some(
        (op) =>
          op.op === "unset" &&
          op.path.join("/") === "usage/snapshots/claude-subscription-444444444444",
      ),
    ),
    "the orphan usage snapshot was cleared",
  );
  for (const disposer of windowHarness.registered.disposers) disposer();
}

// 6j. The model catalog reads the account selector on demand, publishes it per
// route, and projects it through discovery. The stored section also has to parse
// through Config at mount.
{
  const discovery = registered.discovery.find(
    (candidate) => candidate.ns === "claude-subscription",
  );
  const SERVED_CATALOG_FIXTURE = {
    model_selector_config: [
      {
        models: [
          {
            id: "claude-opus-5-5",
            name: "Opus 5.5",
            section: "main",
            runtime: {
              max_input_tokens: 1_000_000,
              max_output_tokens: 128_000,
              effort_levels: ["low", "medium", "high", "xhigh", "max"],
              default_effort: "medium",
              family: "opus",
            },
          },
        ],
      },
    ],
  };
  const PUBLISHED_CATALOG_FIXTURE = {
    schema_version: 1,
    version: 1,
    expires_at: "2030-01-01T00:00:00Z",
    surfaces: {
      cc: {
        model_selector_config: [
          {
            models: [
              {
                id: "claude-sonnet-5-5",
                name: "Sonnet 5.5",
                runtime: {
                  max_input_tokens: 1_000_000,
                  max_output_tokens: 128_000,
                  effort_levels: ["low", "high"],
                  default_effort: "high",
                },
              },
            ],
          },
        ],
      },
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === "https://api.anthropic.com/api/model_selector/cc")
      return jsonResponse(SERVED_CATALOG_FIXTURE);
    if (target === "https://downloads.claude.ai/model-catalog/v1/catalog.json")
      return jsonResponse(PUBLISHED_CATALOG_FIXTURE);
    if (target === "https://api.anthropic.com/api/oauth/usage") return jsonResponse(USAGE_FIXTURE);
    if (target === "https://api.anthropic.com/api/oauth/profile")
      return jsonResponse(PROFILE_FIXTURE);
    throw new Error(`unexpected fetch ${target}`);
  };
  try {
    // A refresh asks the host to fetch this route's selector. The reply is the
    // current reading, and the published write lands asynchronously.
    await discovery.handler({ provider: `catalog:${CATALOG_ROUTE}#refresh` });
    const deadline = Date.now() + 5_000;
    const currentReading = () => settingsOf()?.catalog?.accounts?.[CATALOG_ROUTE];
    while (currentReading()?.models?.[0]?.id !== "claude-opus-5-5" && Date.now() < deadline)
      await settle(50);
    const reading = currentReading();
    assert.ok(reading, "the account selector reading was published");
    assert.equal(reading.models[0].id, "claude-opus-5-5");
    assert.equal(reading.models[0].contextWindow, 1_000_000);
    assert.ok(Number.isFinite(reading.fetchedAt));
    // A discovery call returns a list. This mock settings service does not push
    // volatile updates back into the plugin's config, so unit tests cover the
    // projection.
    const served = await discovery.handler({ provider: `catalog:${CATALOG_ROUTE}` });
    assert.ok(Array.isArray(served) && served.length > 0);
    // An explicit refresh for a route that is not a live account takes the fallback
    // and fetches the shared published reading.
    await discovery.handler({ provider: "catalog:claude-subscription-000000000000#refresh" });
    const publishedDeadline = Date.now() + 5_000;
    while (settingsOf()?.catalog?.published === undefined && Date.now() < publishedDeadline)
      await settle(50);
    assert.equal(settingsOf()?.catalog?.published?.models?.[0]?.id, "claude-sonnet-5-5");
    // The stored section survives Config parsing at mount.
    assert.doesNotThrow(() => plugin.Config({ catalog: settingsOf().catalog }));
    // Removing an account outside `/claude-logout` also drops its reading and saved
    // list through route reconciliation.
    await settings.mutate("claude-subscription", [
      {
        op: "set",
        path: ["accounts", "models", CATALOG_ROUTE],
        value: [{ id: "claude-opus-5-5" }],
      },
    ]);
    await services.credentials.deleteRecord(`claude-subscription/${CATALOG_ROUTE}`);
    ctx.emit("credentials/record-updated", `claude-subscription/${CATALOG_ROUTE}`);
    const clearDeadline = Date.now() + 5_000;
    while (
      settingsOf()?.catalog?.accounts?.[CATALOG_ROUTE] !== undefined &&
      Date.now() < clearDeadline
    )
      await settle(100);
    assert.equal(
      settingsOf()?.catalog?.accounts?.[CATALOG_ROUTE],
      undefined,
      "an externally removed account's reading is dropped",
    );
    assert.equal(
      settingsOf()?.accounts?.models?.[CATALOG_ROUTE],
      undefined,
      "and its saved list is dropped",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 7. The cordis host runner drives disposal through its lifecycle, which this
// harness does not replicate. The plugin itself disposes registrations only
// when an account is gone, and account sync does that for the routes removed
// above.
assert.ok(
  registered.disposed.includes(`adapter:${SECOND_ROUTE}`),
  "the removed route was disposed by the account sync",
);
const routeCount = registered.adapters.length;
assert.equal(registered.disposers.length, routeCount + 2, "every registration returned a disposer");
for (const disposer of registered.disposers) disposer();
assert.equal(
  new Set(registered.disposed.filter((label) => label.startsWith("adapter:"))).size,
  routeCount,
  "every route's adapter is disposed",
);
assert.ok(
  registered.disposed.includes("discovery") && registered.disposed.includes("flow"),
  "discovery and the flow are disposed",
);

console.log("PLUGIN LOAD VERIFIED");
console.log(`  adapter routes: ${registered.adapters.map((entry) => entry.routes[0]).join(", ")}`);
console.log(`  flow key: ${registered.flows[0].key}`);
console.log(`  commands: ${registered.commands.map((c) => "/" + c.name).join(", ")}`);
console.log(`  handlers verified: ${registered.commands.length} (empty and two-account stores)`);
console.log(`  network-free: yes (browser: no, token endpoint: stubbed)`);
