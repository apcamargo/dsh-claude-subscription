/**
 * Command handlers with a scripted grant manager: credential resolution and the text contract for
 * `/claude-usage` and `/claude-account`. No network.
 * @module test/commands.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_TAG,
  AUTH_PREFIX,
  NOTE_PREFIX,
  ROUTE_PREFIX,
  USAGE_TAG,
} from "../lib/client-models.js";
import { registerCommands } from "../lib/commands.js";
import { isAccountRoute } from "../lib/credentials.js";

const FIRST_ROUTE = "claude-subscription-111111111111";
const SECOND_ROUTE = "claude-subscription-222222222222";

const API_KEY_NOTE = `${NOTE_PREFIX}API-key accounts have no plan quota. Usage is billed as API credits.`;

/**
 * Register the handlers with scripted dependencies.
 * @param {object} [options]
 * @param {object[]} [options.accounts] - Accounts from `grants.listAccounts()`.
 * @param {(request: object) => unknown} [options.resolve] - `grants.resolve()` answer per request.
 *   May throw.
 * @param {(route: string) => object} [options.describe] - `grants.describe()` answer.
 * @param {(answers: object[]) => object} [options.answer] - Option labels selected for each
 *   question.
 * @param {() => Promise<object>} [options.begin] - Authorization step result.
 */
function mount({
  accounts = [],
  resolve,
  describe = async () => ({ configured: false }),
  answer,
  begin = async () => ({ status: "cancelled" }),
} = {}) {
  const handlers = new Map();
  const resolvers = [];
  const calls = { deleteStaging: 0, deleteCredential: [], remove: [], drop: [] };
  const ctx = {
    commands: {
      register(definition) {
        handlers.set(definition.name, definition);
      },
    },
    get: () => undefined,
    authorization: { begin },
  };
  const grants = {
    async listAccounts() {
      return accounts;
    },
    async resolve(request) {
      resolvers.push(request);
      return resolve === undefined ? undefined : resolve(request);
    },
    async describe(route) {
      return describe(route);
    },
    async deleteCredential(route) {
      calls.deleteCredential.push(route);
    },
    async deleteStaging() {
      calls.deleteStaging += 1;
    },
  };
  const deps = {
    ctx,
    grants,
    // Without `answer`, `ask` throws the dismissal stop signal.
    ask: async (request) => {
      if (answer === undefined)
        throw Object.assign(new Error("The question was dismissed"), { code: "ASK_CANCELLED" });
      return {
        answers: request.questions.map((question) => ({
          id: question.id,
          selected: answer(question),
        })),
      };
    },
    login: {},
    syncAccounts: () => {},
    dropRoute: (route) => calls.drop.push(route),
    removeAccount: (route) => calls.remove.push(route),
    isAccountRoute,
  };
  registerCommands(ctx, deps, { signal: new AbortController().signal, track: (work) => work });
  const run = (name, rawInput = "") => {
    const signal = new AbortController().signal;
    return handlers.get(name).handler({ agent: {}, rawInput, signal });
  };
  return { run, resolvers, calls, deps };
}

test("/claude-usage reports the API-key path for a stored api-key record", async () => {
  const stored = mount({
    accounts: [
      { route: FIRST_ROUTE, kind: "api-key", oauth: false, needsReauth: false, identity: {} },
    ],
    resolve: () => ({ oauth: false, apiKey: "sk-ant-api03-record" }),
  });
  const outcome = await stored.run("claude-usage");
  assert.equal(outcome.kind, "success");
  assert.deepEqual(outcome.text.split("\n"), [
    USAGE_TAG,
    `${ROUTE_PREFIX}${FIRST_ROUTE}`,
    API_KEY_NOTE,
  ]);
});

test("/claude-usage keeps the sign-in guidance when nothing is stored", async () => {
  const { run } = mount();
  const outcome = await run("claude-usage");
  assert.equal(outcome.kind, "success");
  assert.deepEqual(outcome.text.split("\n"), [
    USAGE_TAG,
    `${NOTE_PREFIX}No Claude credential stored. Run /claude-login, then /claude-usage again.`,
  ]);
});

test("/claude-usage resolves the account's route", async () => {
  const { run, resolvers } = mount({
    accounts: [
      {
        route: SECOND_ROUTE,
        kind: "grant",
        oauth: true,
        needsReauth: false,
        email: "dev@example.com",
        identity: {},
      },
    ],
    resolve: () => undefined,
  });
  const outcome = await run("claude-usage");
  assert.equal(outcome.kind, "success");
  assert.match(outcome.text, /dev@example\.com is not signed in/);
  assert.equal(resolvers[0].route, SECOND_ROUTE);
});

test("/claude-account reports a refusal its own resolve discovered", async () => {
  const email = "dev@example.com";
  const { run } = mount({
    accounts: [
      { route: FIRST_ROUTE, kind: "grant", oauth: true, needsReauth: false, email, identity: {} },
    ],
    resolve: () => {
      throw Object.assign(new Error("HTTP 401: refresh token rejected"), { status: 401 });
    },
    // The failed refresh sets the flag after `accounts` was listed.
    describe: () => ({
      configured: true,
      oauth: true,
      route: FIRST_ROUTE,
      email,
      expires: Date.now() + 3_600_000,
      expired: false,
      needsReauth: true,
    }),
  });
  const outcome = await run("claude-account");
  assert.equal(outcome.kind, "success");
  const lines = outcome.text.split("\n");
  assert.equal(lines[0], ACCOUNT_TAG);
  assert.equal(lines[1], `${AUTH_PREFIX}Needs sign-in again`);
  assert.ok(
    lines.some((line) => line.startsWith(NOTE_PREFIX) && line.includes(`/claude-login ${email}`)),
    "the note names the re-login command",
  );
});

test("a selected account option names its account, display label and all", async () => {
  // The selector labels rows by email, so resolution matches that label.
  const accounts = [
    {
      route: FIRST_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "a@x.com",
      plan: "Pro",
      orgName: "Personal",
      identity: {},
    },
    {
      route: SECOND_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "b@x.com",
      plan: "Max",
      orgName: "Acme",
      identity: {},
    },
  ];
  const seen = [];
  const offered = [];
  const { run } = mount({
    accounts,
    answer: (question) => {
      seen.push(question.question);
      offered.push(...question.options);
      return [question.options.find((option) => option.label === "b@x.com").label];
    },
  });
  const outcome = await run("claude-account");
  assert.deepEqual(seen, ["Which account?"], "several accounts ask");
  assert.deepEqual(
    offered,
    [
      { label: "a@x.com", description: "Pro plan" },
      { label: "b@x.com", description: "Max plan" },
      { label: "Cancel", description: "Do nothing" },
    ],
    "the email is the row's main text and the plan its dimmed description",
  );
  assert.equal(outcome.kind, "success");
  assert.match(outcome.text, /^Account: b@x\.com$/m, "the selected account is the one rendered");
  assert.match(outcome.text, new RegExp(`^${ROUTE_PREFIX}${SECOND_ROUTE}$`, "m"));
});

test("a shared email keeps selector rows distinct while the plan stays dimmed", async () => {
  // The selector returns labels, so shared emails need the organization. The plan cannot
  // distinguish them.
  const accounts = [
    {
      route: FIRST_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "a@x.com",
      plan: "Pro",
      orgName: "Personal",
      identity: {},
    },
    {
      route: SECOND_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "a@x.com",
      plan: "Max",
      orgName: "Acme",
      identity: {},
    },
  ];
  let offered = [];
  const { run } = mount({
    accounts,
    answer: (question) => {
      offered = question.options;
      return [question.options.find((option) => option.label === "a@x.com (Acme)").label];
    },
  });
  const outcome = await run("claude-account");
  assert.deepEqual(offered, [
    { label: "a@x.com (Personal)", description: "Pro plan" },
    { label: "a@x.com (Acme)", description: "Max plan" },
    { label: "Cancel", description: "Do nothing" },
  ]);
  assert.equal(outcome.kind, "success");
  assert.match(
    outcome.text,
    /^Account: a@x\.com$/m,
    "the selected row still names the shared email",
  );
  assert.match(outcome.text, new RegExp(`^${ROUTE_PREFIX}${SECOND_ROUTE}$`, "m"));
});

test("a shared email is reported as ambiguous instead of picking one account", async () => {
  // Personal and Team accounts can share an id and email. Only the route distinguishes them.
  const accounts = [
    {
      route: FIRST_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "a@x.com",
      orgName: "Personal",
      identity: {},
    },
    {
      route: SECOND_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "a@x.com",
      orgName: "Acme",
      identity: {},
    },
  ];
  const { run } = mount({ accounts });
  const outcome = await run("claude-usage", "a@x.com");
  assert.equal(outcome.kind, "error");
  assert.match(outcome.text, /matches more than one account/);
  assert.ok(
    outcome.text.includes(FIRST_ROUTE) && outcome.text.includes(SECOND_ROUTE),
    "it names the routes that disambiguate",
  );
});

test("a second /claude-login is refused while the active attempt can still finish", async () => {
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const { run, calls } = mount({
    begin: async () => {
      attempts += 1;
      entered();
      await gate;
      return { status: "cancelled" };
    },
  });
  const first = run("claude-login");
  await started;
  const second = await run("claude-login");
  assert.equal(second.kind, "error", "a second login is refused while the first is running");
  assert.equal(attempts, 1, "the refused command starts no second authorization");
  release();
  assert.equal((await first).kind, "success");
  assert.equal(calls.deleteStaging, 1, "only the completed attempt cleans up its staging record");
});

test("/claude-login hands the pasted code to the sign-in flow", async () => {
  let pasted;
  const { run } = mount({
    begin: async ({ interaction }) => {
      pasted = await interaction.prompt({ message: "Paste the code" });
      return { status: "cancelled" };
    },
    answer: () => ["code-from-user"],
  });
  await run("claude-login");
  assert.equal(pasted, "code-from-user");
});

test("/claude-logout removes the account and rejects unknown options", async () => {
  const { run, calls } = mount({
    accounts: [
      {
        route: FIRST_ROUTE,
        kind: "grant",
        oauth: true,
        needsReauth: false,
        email: "one@example.com",
        identity: {},
      },
    ],
    answer: () => ["Sign out"],
  });
  const rejected = await run("claude-logout", "--force");
  assert.equal(rejected.kind, "error");
  assert.match(rejected.text, /Unknown option/);
  assert.equal(calls.deleteCredential.length, 0, "an unknown option changes nothing");

  const outcome = await run("claude-logout");
  assert.equal(outcome.kind, "success");
  assert.match(outcome.text, /Removed one@example\.com/);
  assert.deepEqual(calls.deleteCredential, [FIRST_ROUTE], "the credential is deleted");
  assert.deepEqual(calls.remove, [FIRST_ROUTE], "the account settings are removed");
  assert.deepEqual(calls.drop, [FIRST_ROUTE], "the route is dropped even if the sync was skipped");
});

test("/claude-logout --all removes every stored account", async () => {
  const accounts = [
    {
      route: FIRST_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "one@example.com",
      identity: {},
    },
    {
      route: SECOND_ROUTE,
      kind: "grant",
      oauth: true,
      needsReauth: false,
      email: "two@example.com",
      identity: {},
    },
  ];
  const { run, calls } = mount({ accounts, answer: () => ["Sign out"] });
  const outcome = await run("claude-logout", "--all");
  assert.equal(outcome.kind, "success");
  assert.match(outcome.text, /Removed 2 accounts/);
  assert.deepEqual(calls.deleteCredential, [FIRST_ROUTE, SECOND_ROUTE]);
  assert.deepEqual(calls.remove, [FIRST_ROUTE, SECOND_ROUTE]);
  assert.deepEqual(calls.drop, [FIRST_ROUTE, SECOND_ROUTE]);
});
