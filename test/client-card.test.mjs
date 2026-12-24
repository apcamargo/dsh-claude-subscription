/**
 * End-to-end tests for the Models-page card, with a React hook stub and the host's describe/mutate
 * shapes (`{writable, hasDocument, namespaces: [view]}`, or `{ok:false, error}` on failure).
 *
 * The card once passed the describe envelope to a reader expecting a namespace value, so saved
 * lists never showed.
 * @module test/client-card.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createClientApp } from "../lib/client-app.js";
import * as models from "../lib/client-models.js";

const helpers = models;
const FIRST_ROUTE = "claude-subscription-111111111111";
const SECOND_ROUTE = "claude-subscription-222222222222";

// Hand-written ops, since reusing the builders would hide a dropped field.
const modelsPath = (route) => ["accounts", "models", route];
const savedOp = (route, value) => ({ op: "set", path: modelsPath(route), value });
const clearedOp = (route) => ({ op: "unset", path: modelsPath(route) });

/** React test double. createElement records elements, and hooks key state by call order. */
function reactStub() {
  const slots = [];
  const effects = [];
  let cursor = 0;
  return {
    React: {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState(initial) {
        const at = cursor++;
        if (slots[at] === undefined) slots[at] = { value: initial };
        const slot = slots[at];
        return [
          slot.value,
          (next) => {
            slot.value = typeof next === "function" ? next(slot.value) : next;
          },
        ];
      },
      useCallback(fn) {
        return fn;
      },
      useRef(initial) {
        const at = cursor++;
        if (slots[at] === undefined) slots[at] = { value: { current: initial } };
        return slots[at].value;
      },
      useEffect(fn) {
        effects.push(fn);
      },
    },
    resetCursor() {
      cursor = 0;
    },
    drainEffects: async () => {
      for (const effect of effects.splice(0)) effect();
    },
  };
}

/** Let the card's async reload and commit settle. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  await tick();
  await tick();
  await tick();
};

/** Remote test double following the host's describe/mutate contract. */
function hostDouble({
  mirror = {
    accounts: [{ route: FIRST_ROUTE, email: "one@example.com", status: "signedIn", addedAt: 1 }],
  },
  accountModels = { [FIRST_ROUTE]: [{ id: "claude-haiku-4-5" }] },
  snapshots = {},
  mutateResult,
  catalog = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  catalogReadings = {},
  writable = true,
} = {}) {
  const calls = { describe: 0, mutate: [], discoverModels: [] };
  const subscriptions = [];
  let revision = 7;
  const view = (rev, value) => ({
    autoGenerate: true,
    ns: "claude-subscription",
    schema: {},
    value,
    applies: "live",
    secrets: [],
    revision: rev,
  });
  // The stored section leaves out absent fields, as the real document does. A missing models key
  // uses the built-in catalog.
  const section = {
    accounts: { mirror, models: accountModels },
    usage: { snapshots },
    catalog: catalogReadings,
  };
  return {
    calls,
    subscriptions,
    emit(event, payload) {
      for (const entry of subscriptions.filter((candidate) => candidate.event === event))
        entry.listener(payload);
    },
    settings: {
      describe: async () => {
        calls.describe += 1;
        return {
          ok: true,
          value: { writable, hasDocument: true, namespaces: [view(revision, section)] },
        };
      },
      mutate: async (ns, ops, expectedRevision) => {
        calls.mutate.push({ ns, ops, expectedRevision });
        if (mutateResult !== undefined)
          return typeof mutateResult === "function" ? mutateResult(revision) : mutateResult;
        revision += 1;
        return { ok: true, value: view(revision, section) };
      },
    },
    llm: {
      discoverModels: async (_ns, request) => {
        calls.discoverModels.push(request);
        return { ok: true, value: catalog.map((id) => ({ id })) };
      },
    },
    $on: (event, listener) => {
      subscriptions.push({ event, listener });
      return () => {
        const at = subscriptions.findIndex((entry) => entry.listener === listener);
        if (at >= 0) subscriptions.splice(at, 1);
      };
    },
  };
}

/**
 * Pass-through Tooltip stand-in. The React stub never invokes components, so tests find it by
 * identity and check its props.
 * @param {{ children?: unknown }} props
 */
function cardTooltip(props) {
  return props.children;
}

async function mountCard(remote, { primitives = { Tooltip: cardTooltip }, uiWorkspace } = {}) {
  const stub = reactStub();
  // The card uses the shared Tooltip primitive, but still works when the primitives namespace is
  // missing, as on a host without the shared module.
  const app = createClientApp({
    React: stub.React,
    helpers,
    pluginName: "test-double",
    primitives,
  });
  const captured = {};
  const ctx = {
    remote,
    slots: {
      inject: (_slot, factory) => factory(),
      register: (config, component) => {
        captured[config.name] = { config, component };
        return config;
      },
    },
    // This registers slots only. The style effect needs document, which Node lacks.
    effect() {},
    get: (name) => (name === "uiWorkspace" ? uiWorkspace : undefined),
  };
  app.apply(ctx);
  const models = captured["settings.models.footer"];
  const render = () => {
    stub.resetCursor();
    return models.component(models.config.inject());
  };
  let tree = render();
  await stub.drainEffects();
  await settle();
  tree = render();
  const refresh = () => {
    tree = render();
    return tree;
  };
  return { tree, refresh, drain: stub.drainEffects };
}

function flatten(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatten).join("");
  return flatten(node.children);
}

/**
 * First match in document order. Breadth-first would find a later account's control first.
 */
function find(tree, predicate) {
  const stack = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || node === undefined || typeof node !== "object") continue;
    if (predicate(node)) return node;
    if (Array.isArray(node)) {
      stack.push(...[...node].reverse());
    } else if (node.children) {
      const children = Array.isArray(node.children) ? node.children : [node.children];
      stack.push(...[...children].reverse());
    }
  }
  return undefined;
}
const findButton = (tree, label) =>
  find(tree, (node) => node.type === "button" && flatten(node.children) === label);
const findLabeled = (tree, label) => find(tree, (node) => node.props?.["aria-label"] === label);
const byId = (tree, id) => find(tree, (node) => node.props?.id === id);
/** A panel's model-list status sentence. */
const sentence = (tree) =>
  find(tree, (node) => node.props?.role === "status" && node.props["aria-live"] === "polite");

function elements(tree) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    out.push(node);
    if (node.children) {
      const children = Array.isArray(node.children) ? node.children : [node.children];
      for (const child of children) walk(child);
    }
  };
  walk(tree);
  return out;
}

const findAll = (tree, predicate) => elements(tree).filter(predicate);

/** Unfold one model row and re-render so its fields mount. */
function unfold({ tree, refresh }, id) {
  findLabeled(tree, `Model options: ${id}`).props.onClick();
  return refresh();
}

test("each signed-in account renders as its own titled panel, and no account section renders without it", async () => {
  const remote = hostDouble({
    mirror: {
      accounts: [
        {
          route: FIRST_ROUTE,
          email: "one@example.com",
          orgName: "Personal",
          status: "signedIn",
          addedAt: 1,
        },
        {
          route: SECOND_ROUTE,
          email: "two@example.com",
          orgName: null,
          status: "signedIn",
          addedAt: 2,
        },
      ],
    },
  });
  const { tree } = await mountCard(remote);
  assert.equal(flatten(byId(tree, tree.props["aria-labelledby"])), "Claude subscription");
  const sections = findAll(tree, (node) => node.props?.role === "group");
  assert.deepEqual(
    sections.map((section) => section.props["aria-label"]).filter((label) => label.includes("@")),
    ["one@example.com", "two@example.com"],
    "one labelled group per account",
  );
  for (const section of sections.filter((candidate) =>
    candidate.props["aria-label"].includes("@"),
  )) {
    const email = section.props["aria-label"];
    assert.ok(
      find(section, (node) => node.props?.title === email && flatten(node) === email),
      "the panel titles its account, with the full address on hover",
    );
  }
  const first = sections.find((section) => section.props["aria-label"] === "one@example.com");
  assert.ok(
    find(first, (node) => node.props?.["aria-label"] === "Model options: claude-haiku-4-5"),
    "the editor is inside its account's panel",
  );
  const second = sections.find((section) => section.props["aria-label"] === "two@example.com");
  assert.equal(sentence(first), undefined);
  assert.match(flatten(sentence(second)), /all 3 available models/i);

  // An empty mirror renders no account section and shows the empty-state sentence.
  const plain = await mountCard(hostDouble({ mirror: { accounts: [] } }));
  assert.equal(
    find(
      plain.tree,
      (node) => node.props?.role === "group" && node.props?.["aria-label"]?.includes("@"),
    ),
    undefined,
  );
  assert.ok(flatten(plain.tree).includes("No account is signed in."), "the empty state says so");
});

test("a pushed settings update reloads the card and picks up the mirror", async () => {
  const remote = hostDouble({ mirror: { accounts: [] } });
  const { tree, refresh } = await mountCard(remote);
  assert.equal(
    find(tree, (node) => node.props?.role === "group" && node.props?.["aria-label"]?.includes("@")),
    undefined,
  );
  // Signing in elsewhere updates the volatile mirror and publishes an invalidation. The card then
  // calls describe again.
  remote.settings.describe = async () => {
    remote.calls.describe += 1;
    return {
      ok: true,
      value: {
        writable: true,
        hasDocument: true,
        namespaces: [
          {
            ns: "claude-subscription",
            schema: {},
            value: {
              accounts: {
                mirror: {
                  accounts: [{ route: FIRST_ROUTE, email: "late@example.com", status: "signedIn" }],
                },
                models: {},
              },
            },
            applies: "live",
            secrets: [],
            revision: 8,
          },
        ],
      },
    };
  };
  remote.emit("settings/document-updated", "claude-subscription");
  await settle();
  assert.ok(flatten(refresh()).includes("late@example.com"), "the pushed mirror reaches the card");
});

test("a needs-sign-in account shows its state and a targeted re-login action", async () => {
  const started = [];
  const uiWorkspace = { startSession: (...args) => started.push(args) };
  const remote = hostDouble({
    mirror: {
      accounts: [{ route: FIRST_ROUTE, email: "stale@example.com", status: "needsReauth" }],
    },
  });
  const { tree } = await mountCard(remote, { uiWorkspace });
  assert.ok(flatten(tree).includes("Sign-in required"), "the state is named");
  assert.ok(
    find(
      tree,
      (node) => node.props?.role === "status" && flatten(node).includes("Sign-in required"),
    ),
    "the warning is announced as a status",
  );
  const again = findButton(tree, "Sign in again");
  assert.equal(again.props["aria-label"], "Sign in again: stale@example.com");
  again.props.onClick();
  assert.deepEqual(started.at(-1), [
    undefined,
    { prompt: `/claude-login --account ${FIRST_ROUTE}`, whenDraftExists: "replace" },
  ]);
});

test("without a session opener the warning still exposes the exact command and a copy action", async () => {
  const remote = hostDouble({
    mirror: {
      accounts: [{ route: FIRST_ROUTE, email: "stale@example.com", status: "needsReauth" }],
    },
  });
  const { tree, refresh } = await mountCard(remote);
  assert.ok(flatten(tree).includes(`/claude-login --account ${FIRST_ROUTE}`));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const restore = () => {
    if (previous === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", previous);
  };
  let copied;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => (copied = text) } },
  });
  try {
    await findButton(tree, "Copy command").props.onClick();
    assert.equal(copied, `/claude-login --account ${FIRST_ROUTE}`);
    assert.ok(flatten(refresh()).includes("Copied"));

    const failed = await mountCard(remote);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error("denied");
          },
        },
      },
    });
    await findButton(failed.tree, "Copy command").props.onClick();
    assert.ok(
      flatten(failed.refresh()).includes("Copy failed. Select and copy the command instead."),
    );
  } finally {
    restore();
  }
});

test("each account's editor saves to its own settings path", async () => {
  const remote = hostDouble({
    mirror: {
      accounts: [
        { route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" },
        { route: SECOND_ROUTE, email: "two@example.com", status: "signedIn" },
      ],
    },
    accountModels: { [SECOND_ROUTE]: [{ id: "claude-sonnet-5-5" }] },
  });
  const mounted = await mountCard(remote);
  const { refresh } = mounted;
  const tree = unfold(mounted, "claude-sonnet-5-5");
  const nameInput = findLabeled(tree, "claude-sonnet-5-5 display name");
  nameInput.props.onChange({ target: { value: "Sonnet (team)" } });
  const group = find(refresh(), (node) => node.props?.["aria-label"] === "two@example.com");
  const save = findButton(group, "Apply");
  save.props.onClick();
  await settle();
  const last = remote.calls.mutate.at(-1);
  assert.equal(last.expectedRevision, 7);
  assert.deepEqual(
    last.ops,
    [savedOp(SECOND_ROUTE, [{ id: "claude-sonnet-5-5", name: "Sonnet (team)" }])],
    "the op carries the account's route",
  );
});

test("staged edits survive the host's own settings writes", async () => {
  const remote = hostDouble({
    mirror: { accounts: [{ route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" }] },
  });
  const mounted = await mountCard(remote);
  const { refresh } = mounted;
  findLabeled(unfold(mounted, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "Keep me" },
  });
  refresh();
  // The host writes mirror and usage updates to this document while an edit is staged. A settings
  // reload must not wipe that edit.
  remote.emit("settings/document-updated", "claude-subscription");
  await settle();
  const after = refresh();
  assert.equal(
    findLabeled(after, "claude-haiku-4-5 display name").props.value,
    "Keep me",
    "the staged edit survives the reload",
  );
  findButton(after, "Apply").props.onClick();
  await settle();
  assert.deepEqual(remote.calls.mutate.at(-1).ops, [
    savedOp(FIRST_ROUTE, [{ id: "claude-haiku-4-5", name: "Keep me" }]),
  ]);
});

test("a settings conflict against an unchanged base retries once against the fresh revision", async () => {
  let conflicts = 1;
  let describes = 0;
  const remote = hostDouble({
    mirror: { accounts: [{ route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" }] },
  });
  // The edit starts at revision 7 and the conflict re-read returns 8. The retry must send 8 because
  // the closure's `state.revision` is still 7.
  const describe = remote.settings.describe;
  remote.settings.describe = async () => {
    describes += 1;
    const answer = await describe();
    answer.value.namespaces[0].revision = describes === 1 ? 7 : 8;
    return answer;
  };
  remote.settings.mutate = async (ns, ops, expectedRevision) => {
    remote.calls.mutate.push({ ns, ops, expectedRevision });
    if (conflicts > 0) {
      conflicts -= 1;
      return { ok: false, error: { code: "settings/conflict", message: "changed", details: {} } };
    }
    // A successful write returns the projected namespace, including the host-maintained sections.
    const described = await remote.settings.describe();
    return { ok: true, value: { ...described.value.namespaces[0], revision: 9 } };
  };
  const mounted = await mountCard(remote);
  const { refresh } = mounted;
  findLabeled(unfold(mounted, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "Retried" },
  });
  refresh();
  findButton(refresh(), "Apply").props.onClick();
  await settle();
  refresh();
  assert.equal(remote.calls.mutate.length, 2, "the save retried once");
  assert.equal(
    remote.calls.mutate[0].expectedRevision,
    7,
    "the first write used the loaded revision",
  );
  assert.equal(
    remote.calls.mutate[1].expectedRevision,
    8,
    "the retry used the revision the document moved to",
  );
  assert.equal(findButton(refresh(), "Apply").props.disabled, true, "nothing left to apply");
  assert.equal(flatten(refresh()).includes("Unsaved changes"), false);
  assert.equal(flatten(refresh()).includes("apply again"), false);
});

test("a conflict that cannot be retried asks for a re-apply and keeps the staged edit", async () => {
  // The saved list changed while the edit was staged. The card ignores the server's text, shows its
  // own guidance, and does not retry.
  let describes = 0;
  const remote = hostDouble({
    mirror: { accounts: [{ route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" }] },
  });
  const describe = remote.settings.describe;
  remote.settings.describe = async () => {
    describes += 1;
    const answer = await describe();
    const view = answer.value.namespaces[0];
    if (describes > 1) {
      view.value.accounts.models[FIRST_ROUTE] = [{ id: "claude-haiku-4-5", name: "Someone else" }];
      view.revision = 8;
    }
    return answer;
  };
  remote.settings.mutate = async (ns, ops, expectedRevision) => {
    remote.calls.mutate.push({ ns, ops, expectedRevision });
    return { ok: false, error: { code: "settings/conflict", message: "changed", details: {} } };
  };
  const first = await mountCard(remote);
  const { refresh } = first;
  findLabeled(unfold(first, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "Mine" },
  });
  refresh();
  findButton(refresh(), "Apply").props.onClick();
  await settle();
  refresh();
  assert.equal(remote.calls.mutate.length, 1, "no retry when the saved list moved under the edit");
  assert.ok(flatten(refresh()).includes("apply again"), "the card asks the user to re-apply");
  assert.equal(
    findLabeled(refresh(), "claude-haiku-4-5 display name").props.value,
    "Mine",
    "the staged edit survives",
  );
});

test("a second conflict stops after one retry and keeps the staged edit", async () => {
  // The card still shows its own guidance, never the server's message.
  const stubborn = hostDouble({
    mutateResult: {
      ok: false,
      error: {
        code: "settings/conflict",
        message: "The settings document changed while editing",
        details: {},
      },
    },
  });
  const mounted = await mountCard(stubborn);
  findLabeled(unfold(mounted, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "Renamed" },
  });
  mounted.refresh();
  findButton(mounted.refresh(), "Apply").props.onClick();
  await settle();
  mounted.refresh();
  assert.equal(stubborn.calls.describe, 2, "the conflict path re-describes for the fresh revision");
  assert.equal(stubborn.calls.mutate.length, 2, "the save retried once");
  assert.ok(
    flatten(mounted.refresh()).includes("apply again"),
    "the conflict notice carries the card's guidance",
  );
  assert.equal(
    findLabeled(mounted.refresh(), "claude-haiku-4-5 display name").props.value,
    "Renamed",
    "the staged edit survives",
  );
});

test("a rejecting describe lands in the error phase instead of loading forever", async () => {
  const remote = hostDouble();
  remote.settings.describe = async () => {
    throw new Error("no active connection");
  };
  const { tree } = await mountCard(remote);
  assert.ok(flatten(tree).includes("no active connection"), "the error phase renders the message");
});

test("a rejecting mutate surfaces its message on the card and resets busy", async () => {
  const remote = hostDouble();
  remote.settings.mutate = async () => {
    throw new Error("namespace not started");
  };
  const mounted = await mountCard(remote);
  const { refresh } = mounted;
  findLabeled(unfold(mounted, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "X" },
  });
  const panel = () => findLabeled(refresh(), "one@example.com");
  assert.equal(panel().props["data-footer-note"], undefined);
  findButton(refresh(), "Apply").props.onClick();
  await settle();
  refresh();
  assert.ok(flatten(refresh()).includes("namespace not started"), "the rejection message renders");
  assert.equal(findButton(refresh(), "Apply").props.disabled, false, "busy is reset");
  assert.equal(panel().props["data-footer-note"], true, "the stylesheet makes room for the note");
});

test("built-in mode shows no model list, just the state sentence and one Customize button", async () => {
  const { tree } = await mountCard(hostDouble({ accountModels: {} }));
  assert.ok(findButton(tree, "Customize models"), "Customize is the way into a custom list");
  assert.equal(findLabeled(tree, "Model to add"), undefined, "no add picker in built-in mode");
  assert.equal(findButton(tree, "Restore defaults"), undefined, "nothing to switch back from");
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    assert.equal(flatten(tree).includes(id), false, `the built-in id ${id} is not listed`);
  }
  const state = sentence(tree);
  assert.match(flatten(state), /all 3 available models/i);
  assert.equal(findButton(tree, "Customize models").props["aria-describedby"], state.props.id);
});

test("the caption states the reading's age, and names the published fallback", async () => {
  const own = await mountCard(
    hostDouble({ catalogReadings: { accounts: { [FIRST_ROUTE]: { fetchedAt: Date.now() } } } }),
  );
  assert.ok(flatten(own.tree).includes("Updated just now"), "an account reading states its age");
  assert.equal(
    flatten(own.tree).includes("Published catalog"),
    false,
    "the normal path is not labelled",
  );

  // Without an account reading the list comes from the shared published document. The caption names
  // it because that source is not plan-accurate.
  const fallback = await mountCard(
    hostDouble({ catalogReadings: { published: { fetchedAt: Date.now() } } }),
  );
  assert.ok(
    flatten(fallback.tree).includes("Published catalog · just now"),
    "the fallback names its source",
  );
});

test("Customize seeds every catalog id with blank overrides and stays staged until Apply", async () => {
  const remote = hostDouble({ accountModels: {} });
  const { tree, refresh } = await mountCard(remote);
  findButton(tree, "Customize models").props.onClick();
  await settle();
  const next = refresh();
  assert.equal(remote.calls.mutate.length, 0, "Customize alone never writes");
  assert.ok(flatten(next).includes("Customized"), "the heading names the custom list");
  assert.ok(findLabeled(next, "Model options: claude-sonnet-5-5"), "the seeded rows are listed");
  assert.ok(flatten(next).includes("Unsaved changes"));
  findButton(next, "Apply").props.onClick();
  await settle();
  assert.deepEqual(
    remote.calls.mutate.at(-1).ops,
    [
      savedOp(FIRST_ROUTE, [
        { id: "claude-opus-5-5" },
        { id: "claude-sonnet-5-5" },
        { id: "claude-haiku-5-5" },
      ]),
    ],
    "ids only, so the rows keep inheriting built-in values",
  );
});

test("restoring then customizing again brings the edited rows back; Cancel returns to the saved list", async () => {
  const remote = hostDouble();
  const mounted = await mountCard(remote);
  const { refresh } = mounted;
  findLabeled(unfold(mounted, "claude-haiku-4-5"), "claude-haiku-4-5 display name").props.onChange({
    target: { value: "Mine" },
  });
  findButton(refresh(), "Restore defaults").props.onClick();
  const restored = refresh();
  assert.match(flatten(sentence(restored)), /when you apply/i);
  findButton(restored, "Customize models").props.onClick();
  await settle();
  assert.equal(
    findLabeled(refresh(), "claude-haiku-4-5 display name").props.value,
    "Mine",
    "the edited rows return, not the catalog",
  );
  assert.equal(findLabeled(refresh(), "claude-opus-5-5 display name"), undefined, "no reseed");
  findButton(refresh(), "Restore defaults").props.onClick();
  findButton(refresh(), "Cancel").props.onClick();
  assert.equal(
    findLabeled(refresh(), "claude-haiku-4-5 display name").props.value,
    "",
    "Cancel goes back to the saved list",
  );
  assert.equal(findButton(refresh(), "Apply").props.disabled, true);
});

test("restoring a list that was never saved leaves nothing to apply", async () => {
  const mounted = await mountCard(hostDouble({ accountModels: {} }));
  findButton(mounted.tree, "Customize models").props.onClick();
  await settle();
  findButton(mounted.refresh(), "Restore defaults").props.onClick();
  const restored = mounted.refresh();
  assert.match(flatten(sentence(restored)), /all 3 available models/i);
  assert.equal(findButton(restored, "Apply").props.disabled, true);
});

test("an emptied list says so and blocks Apply", async () => {
  const { tree, refresh } = await mountCard(hostDouble());
  assert.equal(sentence(tree), undefined, "rows speak for themselves");
  findLabeled(tree, "Delete model claude-haiku-4-5").props.onClick();
  const empty = refresh();
  assert.match(flatten(sentence(empty)), /restore the defaults/i);
  assert.equal(findButton(empty, "Apply").props.disabled, true, "an empty list cannot be saved");
});

test("a failing catalog lookup leaves the card usable", async () => {
  const remote = hostDouble({ accountModels: {} });
  remote.llm.discoverModels = async () => ({ ok: false, error: { message: "boom" } });
  const { tree, refresh } = await mountCard(remote);
  assert.match(flatten(sentence(tree)), /all available models are in use/i);
  findButton(tree, "Customize models").props.onClick();
  await settle();
  assert.ok(
    flatten(refresh()).includes("boom"),
    "the failure surfaces when seeding needs the catalog",
  );
});

test("a custom list shows its rows folded, overrides included", async () => {
  const mounted = await mountCard(
    hostDouble({
      accountModels: { [FIRST_ROUTE]: [{ id: "claude-haiku-4-5", contextWindow: 200000 }] },
    }),
  );
  assert.equal(findLabeled(mounted.tree, "claude-haiku-4-5 context window"), undefined);
  const toggle = findLabeled(mounted.tree, "Model options: claude-haiku-4-5");
  assert.equal(toggle.props["aria-expanded"], false);
  const expanded = (tree) =>
    find(rowOf(tree, "claude-haiku-4-5"), (node) => node.props?.["data-expanded"] === true);
  assert.equal(expanded(mounted.tree), undefined);
  const open = unfold(mounted, "claude-haiku-4-5");
  assert.ok(expanded(open), "the stylesheet lays out an unfolded row by this attribute");
  assert.equal(
    findLabeled(open, "claude-haiku-4-5 context window").props.value,
    "200K",
    "stored counts are written the short way",
  );
  assert.ok(findLabeled(open, "claude-haiku-4-5 max output tokens"));
  assert.equal(findLabeled(open, "Model ID: claude-haiku-4-5").props.readOnly, true);
});

test("Restore defaults is staged and writes only on Apply", async () => {
  const remote = hostDouble();
  const { tree, refresh } = await mountCard(remote);
  assert.equal(findButton(tree, "Apply").props.disabled, true, "nothing staged yet");
  findButton(tree, "Restore defaults").props.onClick();
  const staged = refresh();
  assert.equal(remote.calls.mutate.length, 0, "the switch alone never writes");
  assert.match(flatten(staged), /when you apply/i, "the card previews the built-in mode");
  assert.ok(flatten(staged).includes("Unsaved changes"));
  findButton(staged, "Apply").props.onClick();
  await settle();
  assert.deepEqual(remote.calls.mutate.at(-1).ops, [clearedOp(FIRST_ROUTE)]);
});

test("the add picker offers only catalog models the list does not carry", async () => {
  const { tree, refresh } = await mountCard(
    hostDouble({ accountModels: { [FIRST_ROUTE]: [{ id: "claude-opus-5-5" }] } }),
  );
  const offered = (t) =>
    findAll(findLabeled(t, "Model to add"), (node) => node.type === "option")
      .map((option) => option.props.value)
      .filter((value) => value !== "");
  assert.deepEqual(
    offered(tree),
    ["claude-sonnet-5-5", "claude-haiku-5-5"],
    "the listed id is not an option",
  );
  const addButton = (t) => findButton(t, "Add");
  assert.equal(addButton(tree).props.disabled, true, "no selection yet");
  findLabeled(tree, "Model to add").props.onChange({ target: { value: "claude-sonnet-5-5" } });
  const ready = refresh();
  assert.equal(addButton(ready).props.disabled, false);
  addButton(ready).props.onClick();
  const next = refresh();
  assert.ok(findLabeled(next, "Model options: claude-sonnet-5-5"), "the new row renders");
  assert.deepEqual(offered(next), ["claude-haiku-5-5"], "the added id leaves the picker");
});

test("a list holding every catalog model replaces the picker with a sentence", async () => {
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map((id) => ({ id }));
  const { tree } = await mountCard(hostDouble({ accountModels: { [FIRST_ROUTE]: models } }));
  assert.equal(findLabeled(tree, "Model to add"), undefined, "nothing left to pick");
  assert.match(flatten(tree), /already in the list/i);
});

test("a failed catalog load names the failure and Retry reloads the picker", async () => {
  const remote = hostDouble();
  let attempts = 0;
  remote.llm.discoverModels = async () => {
    attempts += 1;
    return attempts === 1
      ? { ok: false, error: { message: "boom" } }
      : { ok: true, value: [{ id: "claude-opus-5-5" }] };
  };
  const { tree, refresh } = await mountCard(remote);
  assert.match(flatten(tree), /could not be loaded/i);
  assert.equal(findLabeled(tree, "Model to add"), undefined, "no picker without a catalog");
  findButton(tree, "Retry").props.onClick();
  await settle();
  const next = refresh();
  assert.deepEqual(
    findAll(findLabeled(next, "Model to add"), (node) => node.type === "option").map(
      (option) => option.props.value,
    ),
    ["", "claude-opus-5-5"],
    "the retry's catalog fills the picker",
  );
});

test("an input type can be unchecked, but not the last one", async () => {
  const remote = hostDouble({
    accountModels: { [FIRST_ROUTE]: [{ id: "claude-haiku-4-5", contextWindow: 1000 }] },
  });
  const Checkbox = () => null;
  const mounted = await mountCard(remote, { primitives: { Checkbox } });
  const box = (t, label) => find(t, (node) => node.type === Checkbox && node.props.label === label);
  const open = unfold(mounted, "claude-haiku-4-5");
  assert.deepEqual(
    ["Text", "Image"].map((label) => [
      box(open, label).props.checked,
      box(open, label).props.disabled,
    ]),
    [
      [true, false],
      [true, false],
    ],
  );
  box(open, "Image").props.onChange(false);
  const textOnly = mounted.refresh();
  assert.equal(box(textOnly, "Text").props.disabled, true, "one type must stay");
  findButton(textOnly, "Apply").props.onClick();
  await settle();
  assert.deepEqual(
    remote.calls.mutate.at(-1).ops[0],
    savedOp(FIRST_ROUTE, [{ id: "claude-haiku-4-5", contextWindow: 1000, input: ["text"] }]),
  );
});

test("the card degrades to native controls without the shared primitives namespace", async () => {
  // Empty primitives force the native checkbox, button, and list.
  const remote = hostDouble({
    accountModels: { [FIRST_ROUTE]: [{ id: "claude-haiku-4-5", contextWindow: 1000 }] },
  });
  const mounted = await mountCard(remote, { primitives: {} });
  assert.ok(
    flatten(mounted.tree).includes("claude-haiku-4-5"),
    "the models card is unaffected by the absent namespace",
  );
  const open = unfold(mounted, "claude-haiku-4-5");
  assert.ok(findLabeled(open, "Delete model claude-haiku-4-5"), "remove stays reachable");
  const label = find(open, (node) => node.type === "label" && flatten(node) === "Image");
  const image = find(label, (node) => node.type === "input" && node.props.type === "checkbox");
  image.props.onChange({ target: { checked: false } });
  findButton(mounted.refresh(), "Apply").props.onClick();
  await settle();
  assert.deepEqual(remote.calls.mutate.at(-1).ops, [
    savedOp(FIRST_ROUTE, [{ id: "claude-haiku-4-5", contextWindow: 1000, input: ["text"] }]),
  ]);
});

test("the header's sign-in button is persistent and pre-fills /claude-login, signed in or not", async () => {
  const started = [];
  const uiWorkspace = { startSession: (...args) => started.push(args) };
  for (const mirror of [
    { accounts: [] },
    { accounts: [{ route: FIRST_ROUTE, email: "user@example.com", status: "signedIn" }] },
  ]) {
    const mounted = await mountCard(hostDouble({ mirror }), { uiWorkspace });
    const button = findButton(mounted.tree, "Add account");
    assert.ok(button, "the button renders whatever the sign-in state is");
    assert.equal(button.props["aria-label"], "Add account");
    button.props.onClick();
    assert.deepEqual(started.at(-1), [
      undefined,
      { prompt: "/claude-login", whenDraftExists: "replace" },
    ]);
  }
});

test("one button refreshes every account's catalog, and no panel carries its own", async () => {
  const routes = [FIRST_ROUTE, SECOND_ROUTE];
  const remote = hostDouble({
    mirror: {
      accounts: routes.map((route, index) => ({
        route,
        email: `user${index}@example.com`,
        status: "signedIn",
      })),
    },
  });
  const { tree } = await mountCard(remote);
  const button = findButton(tree, "Refresh models");
  assert.ok(button, "the card carries the one refresh");
  assert.equal(
    elements(tree).filter(
      (node) => node.type === "button" && flatten(node.children).startsWith("Refresh"),
    ).length,
    1,
    "exactly one refresh control, not one per account",
  );
  remote.calls.discoverModels.length = 0;
  button.props.onClick();
  assert.deepEqual(
    remote.calls.discoverModels.map((request) => request?.provider),
    routes.map((route) => `catalog:${route}#refresh`),
    "one immediate refresh per live account",
  );
  // With nothing to refresh, the control stays visible but disabled.
  const empty = await mountCard(hostDouble({ mirror: { accounts: [] } }));
  assert.equal(findButton(empty.tree, "Refresh models").props.disabled, true);
});

test("a per-account sign-out targets the route, which stays unique when two accounts share an email", async () => {
  // A personal plan and a Team seat can share an email, and /claude-logout refuses an ambiguous
  // email, so each panel's action names its own route.
  const started = [];
  const uiWorkspace = { startSession: (...args) => started.push(args) };
  const shared = "same@example.com";
  const routes = [FIRST_ROUTE, SECOND_ROUTE];
  const mounted = await mountCard(
    hostDouble({
      mirror: { accounts: routes.map((route) => ({ route, email: shared, status: "signedIn" })) },
    }),
    { uiWorkspace },
  );
  const buttons = elements(mounted.tree).filter(
    (node) => node.type === "button" && node.props?.["aria-label"] === `Sign out: ${shared}`,
  );
  assert.equal(buttons.length, 2, "both panels offer their own sign-out");
  for (const button of buttons) button.props.onClick();
  assert.deepEqual(
    started.map(([, options]) => options.prompt),
    routes.map((route) => `/claude-logout ${route}`),
    "each panel signs out its own route",
  );
});

test("without a session-opening service the card names the command and renders no empty action seats", async () => {
  const { tree } = await mountCard(
    hostDouble({
      mirror: {
        accounts: [{ route: FIRST_ROUTE, email: "user@example.com", status: "signedIn" }],
      },
    }),
  );
  assert.equal(findButton(tree, "Add account"), undefined);
  assert.equal(findButton(tree, "Sign out"), undefined);
  assert.ok(
    flatten(tree).includes("Run /claude-login in any session to sign in."),
    "the fallback text renders",
  );
});

/** The parts of a drag event the rows read. `clientY` picks the half of a 40px row. */
const dragEvent = (clientY = 0) => ({
  clientY,
  relatedTarget: null,
  preventDefault() {},
  dataTransfer: { setData() {} },
  currentTarget: {
    contains: () => false,
    getBoundingClientRect: () => ({ top: 0, height: 40 }),
  },
});
const BEFORE = 5;
const AFTER = 35;
const foldToggle = (tree) => find(tree, (node) => node.props?.["aria-controls"] !== undefined);
const rowOf = (tree, id) => find(tree, (node) => node.props?.["data-row-key"] === id);
const listedIds = (tree) =>
  findAll(tree, (node) => node.props?.["data-row-key"] !== undefined).map(
    (node) => node.props["data-row-key"],
  );
const THREE = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const threeRows = () => ({ [FIRST_ROUTE]: THREE.map((id) => ({ id })) });

/** Drag one row onto another, re-rendering between events as React would. */
function dragOnto(mounted, fromId, targetId, clientY) {
  rowOf(mounted.refresh(), fromId).props.onDragStart(dragEvent());
  rowOf(mounted.refresh(), targetId).props.onDragOver(dragEvent(clientY));
  rowOf(mounted.refresh(), targetId).props.onDrop(dragEvent(clientY));
  return mounted.refresh();
}

test("dragging a folded row reorders the list, and Apply saves that order", async () => {
  const remote = hostDouble({ accountModels: threeRows() });
  const mounted = await mountCard(remote);
  const [opus, sonnet, haiku] = THREE;

  rowOf(mounted.tree, haiku).props.onDragStart(dragEvent());
  rowOf(mounted.refresh(), opus).props.onDragOver(dragEvent(BEFORE));
  const over = mounted.refresh();
  assert.equal(rowOf(over, haiku).props["data-dragging"], true);
  assert.equal(rowOf(over, opus).props["data-drop-target"], "before");
  rowOf(over, opus).props.onDrop(dragEvent(BEFORE));
  assert.deepEqual(listedIds(mounted.refresh()), [haiku, opus, sonnet]);

  const after = dragOnto(mounted, haiku, sonnet, AFTER);
  assert.deepEqual(listedIds(after), [opus, sonnet, haiku], "back to the saved order");
  assert.equal(findButton(after, "Apply").props.disabled, true, "which leaves nothing to apply");

  const moved = dragOnto(mounted, opus, sonnet, AFTER);
  assert.equal(remote.calls.mutate.length, 0, "a drop only stages");
  findButton(moved, "Apply").props.onClick();
  await settle();
  assert.deepEqual(remote.calls.mutate.at(-1).ops, [
    savedOp(FIRST_ROUTE, [{ id: sonnet }, { id: opus }, { id: haiku }]),
  ]);
});

test("an unfolded row doesn't drag, while the folded rows beside it still do", async () => {
  const mounted = await mountCard(hostDouble({ accountModels: threeRows() }));
  const open = unfold(mounted, THREE[0]);
  assert.equal(rowOf(open, THREE[0]).props.draggable, undefined);
  assert.equal(rowOf(open, THREE[1]).props.draggable, true);
  assert.deepEqual(listedIds(dragOnto(mounted, THREE[2], THREE[1], BEFORE)), [
    THREE[0],
    THREE[2],
    THREE[1],
  ]);
});

test("a row can't be dropped into another account's list", async () => {
  const remote = hostDouble({
    mirror: {
      accounts: [
        { route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" },
        { route: SECOND_ROUTE, email: "two@example.com", status: "signedIn" },
      ],
    },
    accountModels: {
      ...threeRows(),
      [SECOND_ROUTE]: [{ id: THREE[0] }, { id: THREE[1] }],
    },
  });
  const mounted = await mountCard(remote);
  const panel = (t, email) => findLabeled(t, email);
  rowOf(panel(mounted.tree, "one@example.com"), THREE[2]).props.onDragStart(dragEvent());
  const target = rowOf(panel(mounted.refresh(), "two@example.com"), THREE[0]);
  let accepted = false;
  target.props.onDragOver({ ...dragEvent(BEFORE), preventDefault: () => (accepted = true) });
  target.props.onDrop(dragEvent(BEFORE));
  const after = mounted.refresh();
  assert.equal(accepted, false, "the browser shows no drop");
  assert.deepEqual(listedIds(panel(after, "one@example.com")), THREE);
  assert.deepEqual(listedIds(panel(after, "two@example.com")), THREE.slice(0, 2));
});

test("each account seeds and offers models in its own catalog order", async () => {
  const [opus, sonnet, haiku] = THREE;
  const orders = {
    "one@example.com": [haiku, sonnet, opus],
    "two@example.com": [sonnet, haiku, opus],
  };
  const reading = (order) => ({ fetchedAt: Date.now(), models: order.map((id) => ({ id })) });
  const mounted = await mountCard(
    hostDouble({
      mirror: {
        accounts: [
          { route: FIRST_ROUTE, email: "one@example.com", status: "signedIn" },
          { route: SECOND_ROUTE, email: "two@example.com", status: "signedIn" },
        ],
      },
      accountModels: {},
      catalogReadings: {
        accounts: {
          [FIRST_ROUTE]: reading(orders["one@example.com"]),
          [SECOND_ROUTE]: reading(orders["two@example.com"]),
        },
      },
    }),
  );
  const panel = (email) => findLabeled(mounted.refresh(), email);
  for (const [email, order] of Object.entries(orders)) {
    findButton(panel(email), "Customize models").props.onClick();
    await settle();
    assert.deepEqual(listedIds(panel(email)), order, email);
    findLabeled(panel(email), `Delete model ${order[1]}`).props.onClick();
    findLabeled(panel(email), "Model to add").props.onChange({ target: { value: order[1] } });
    findButton(panel(email), "Add").props.onClick();
    assert.deepEqual(listedIds(panel(email)), order, `${email} after re-adding`);
  }
});

test("read-only settings disable editing and dragging", async () => {
  const mounted = await mountCard(hostDouble({ writable: false, accountModels: threeRows() }));
  assert.equal(rowOf(mounted.tree, THREE[0]).props.draggable, undefined);
  assert.equal(findButton(mounted.tree, "Restore defaults").props.disabled, true);
  const open = unfold(mounted, THREE[0]);
  assert.equal(findLabeled(open, `${THREE[0]} display name`).props.disabled, true);
  assert.equal(findLabeled(open, `Delete model ${THREE[0]}`).props.disabled, true);
});

test("the Models heading folds its list, and Customize unfolds it", async () => {
  const mounted = await mountCard(hostDouble({ accountModels: {} }));
  const toggle = foldToggle(mounted.tree);
  assert.equal(toggle.props["aria-expanded"], true);
  toggle.props.onClick();
  const folded = mounted.refresh();
  assert.equal(foldToggle(folded).props["aria-expanded"], false);
  assert.equal(byId(folded, toggle.props["aria-controls"]).props.hidden, true);
  findButton(folded, "Customize models").props.onClick();
  await settle();
  assert.equal(foldToggle(mounted.refresh()).props["aria-expanded"], true);
});

test("a drag that ends without a drop clears the drag state and the host's drag preview", async () => {
  const calls = [];
  const useRowDragPreview = () => ({
    start: () => calls.push("start"),
    clear: () => {
      calls.push("clear");
      return true;
    },
  });
  const mounted = await mountCard(hostDouble({ accountModels: threeRows() }), {
    primitives: { useRowDragPreview },
  });
  rowOf(mounted.tree, THREE[0]).props.onDragStart(dragEvent());
  rowOf(mounted.refresh(), THREE[0]).props.onDragEnd();
  assert.deepEqual(calls, ["start", "clear"]);
  assert.equal(rowOf(mounted.refresh(), THREE[0]).props["data-dragging"], undefined);
});

test("the host's row animation is keyed by model id", async () => {
  const AnimatedRows = () => null;
  const mounted = await mountCard(hostDouble({ accountModels: threeRows() }), {
    primitives: { AnimatedRows },
  });
  const list = find(mounted.tree, (node) => node.type === AnimatedRows);
  assert.deepEqual(list.props.rowKeys, THREE);
});

test("leaving a row clears its drop marker", async () => {
  const mounted = await mountCard(hostDouble({ accountModels: threeRows() }));
  const [opus, , haiku] = THREE;
  rowOf(mounted.tree, haiku).props.onDragStart(dragEvent());
  rowOf(mounted.refresh(), opus).props.onDragOver(dragEvent(BEFORE));
  assert.equal(rowOf(mounted.refresh(), opus).props["data-drop-target"], "before");
  rowOf(mounted.refresh(), opus).props.onDragLeave(dragEvent(BEFORE));
  assert.equal(rowOf(mounted.refresh(), opus).props["data-drop-target"], undefined);
});

/** Run `body` with a document that records which ids take focus. */
async function recordingFocus(body) {
  const focused = [];
  globalThis.document = {
    getElementById: (id) => ({ focus: () => focused.push(id) }),
  };
  try {
    await body(focused);
  } finally {
    delete globalThis.document;
  }
}

test("keyboard focus follows the controls that replace or disable themselves", async () => {
  await recordingFocus(async (focused) => {
    const mounted = await mountCard(hostDouble({ accountModels: {} }));
    const after = async (act) => {
      await act();
      await settle();
      const tree = mounted.refresh();
      await mounted.drain();
      return tree;
    };
    const focusedText = (tree) => flatten(byId(tree, focused.at(-1)));
    let tree = await after(() => findButton(mounted.refresh(), "Customize models").props.onClick());
    assert.equal(focusedText(tree), "Restore defaults");
    assert.equal(findButton(tree, "Cancel").props.disabled, false);
    tree = await after(() => findButton(mounted.refresh(), "Restore defaults").props.onClick());
    assert.equal(focusedText(tree), "Customize models");
    await after(() => findButton(mounted.refresh(), "Customize models").props.onClick());
    tree = await after(() => findButton(mounted.refresh(), "Apply").props.onClick());
    assert.match(focusedText(tree), /^Models/);
  });
});

const HAIKU = "claude-haiku-4-5";
const maxOutput = (tree) => findLabeled(tree, `${HAIKU} max output tokens`);
const haikuToggle = (tree) => findLabeled(tree, `Model options: ${HAIKU}`);

/** Mount the card with unreadable text typed into the unfolded row's max output field. */
async function typeUnreadableCapacity() {
  const remote = hostDouble();
  const mounted = await mountCard(remote);
  maxOutput(unfold(mounted, HAIKU)).props.onChange({ target: { value: "lots" } });
  return { remote, mounted };
}

/** Click Apply and return the re-rendered card. */
function apply(mounted) {
  findButton(mounted.refresh(), "Apply").props.onClick();
  return mounted.refresh();
}

test("Apply refuses an unreadable capacity, says why, and keeps the typed text", async () => {
  const { remote, mounted } = await typeUnreadableCapacity();
  const refused = apply(mounted);
  assert.equal(remote.calls.mutate.length, 0);
  assert.equal(maxOutput(refused).props.value, "lots");
  assert.ok(flatten(refused).includes("Max output tokens must be a positive count"));
});

test("a refused Apply unfolds the list and row and focuses the field", async () => {
  await recordingFocus(async (focused) => {
    const { mounted } = await typeUnreadableCapacity();
    haikuToggle(mounted.refresh()).props.onClick();
    foldToggle(mounted.refresh()).props.onClick();
    const refused = apply(mounted);
    await mounted.drain();
    assert.equal(maxOutput(refused).props["aria-invalid"], true, "the row is unfolded again");
    assert.equal(foldToggle(refused).props["aria-expanded"], true, "so is the list");
    assert.equal(byId(refused, focused.at(-1)).props["aria-label"], `${HAIKU} max output tokens`);
  });
});

test("a row refused by Apply stays marked while folded", async () => {
  const { mounted } = await typeUnreadableCapacity();
  haikuToggle(apply(mounted)).props.onClick();
  assert.equal(rowOf(mounted.refresh(), HAIKU).props["data-invalid"], true);
});

test("a corrected capacity applies after a refusal", async () => {
  const { remote, mounted } = await typeUnreadableCapacity();
  maxOutput(apply(mounted)).props.onChange({ target: { value: "1M" } });
  apply(mounted);
  await settle();
  assert.deepEqual(remote.calls.mutate.at(-1).ops, [
    savedOp(FIRST_ROUTE, [{ id: HAIKU, maxTokens: 1_000_000 }]),
  ]);
});

test("Cancel discards typed capacity text", async () => {
  const { mounted } = await typeUnreadableCapacity();
  findButton(mounted.refresh(), "Cancel").props.onClick();
  assert.equal(maxOutput(mounted.refresh()).props.value, "");
});

test("a row shows what its own account's catalog gives it", async () => {
  const id = "claude-haiku-4-5";
  const Checkbox = () => null;
  const account = (route, email) => ({ route, email, status: "signedIn", addedAt: 1 });
  const mounted = await mountCard(
    hostDouble({
      mirror: {
        accounts: [
          account(FIRST_ROUTE, "one@example.com"),
          account(SECOND_ROUTE, "two@example.com"),
        ],
      },
      accountModels: { [FIRST_ROUTE]: [{ id }], [SECOND_ROUTE]: [{ id }] },
      catalogReadings: {
        accounts: { [FIRST_ROUTE]: { models: [{ id, name: "Haiku Mini", input: ["text"] }] } },
        published: { models: [{ id, name: "Haiku", input: ["text", "image"] }] },
      },
    }),
    { primitives: { Checkbox } },
  );
  const panels = (t) =>
    ["one@example.com", "two@example.com"].map((email) => findLabeled(t, email));
  for (const panel of panels(mounted.tree))
    findLabeled(panel, `Model options: ${id}`).props.onClick();
  const [first, second] = panels(mounted.refresh());
  const name = (panel) => findLabeled(panel, `${id} display name`).props.placeholder;
  const imageChecked = (panel) =>
    find(panel, (node) => node.type === Checkbox && node.props.label === "Image").props.checked;
  assert.equal(name(first), "Claude Haiku Mini");
  assert.equal(name(second), "Claude Haiku");
  assert.equal(imageChecked(first), false);
  assert.equal(imageChecked(second), true);
});

test("loading the catalog for Customize doesn't read as an Apply in flight", async () => {
  const remote = hostDouble({ accountModels: {} });
  let release;
  remote.llm.discoverModels = () => new Promise((resolve) => (release = resolve));
  const mounted = await mountCard(remote);
  findButton(mounted.tree, "Customize models").props.onClick();
  const pending = mounted.refresh();
  assert.equal(
    findButton(pending, "Customize models").props.disabled,
    true,
    "the lookup is pending",
  );
  assert.ok(findButton(pending, "Apply"), "not Applying…");
  release({ ok: true, value: [] });
  await settle();
});
