/**
 * `pretest` builds the browser bundle from the sources. These tests load it and check that it
 * renders its slots.
 * @module test/client-bundle.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { assertVariablesDefined } from "../scripts/native-css.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

before(() => execFileSync(process.execPath, ["scripts/build-client.mjs"], { cwd: root }));

/** Evaluate the built bundle in a fresh context with `globals` added, and return its module. */
function loadBundle(globals = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let loaded;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => (loaded = module) } },
    localStorage: { getItem: () => null, setItem: () => {} },
    ...globals,
  });
  return loaded;
}

/** A shared-module `require` that maps only `modules`. */
const requireFrom = (modules) => (id) => {
  if (id in modules) return modules[id];
  throw new Error(`unmapped module ${id}`);
};

/** A React double whose hooks return initial values and never run effects. */
const inertReact = () => ({
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useRef: () => ({ current: null }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useCallback: (fn) => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
});

function flattenTree(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenTree).join("");
  return flattenTree(node.children);
}

test("the evaluated bundle renders the usage indicator without a ReferenceError", async () => {
  // The bundle serializes functions by source. A helper using a module binding that HELPER_NAMES
  // omits fails only in the browser, and the host permanently drops the slot entry that throws.
  // This test loads the bundle and renders it with real data.
  const route = "claude-subscription-111111111111";
  const now = Date.now();
  const store = new Map([
    [
      `claude-subscription:usage:v2:${route}`,
      JSON.stringify({
        plan: "Max",
        windows: [{ label: "5-hour", percent: 42, resetsAt: now + 3_600_000 }],
        extra: null,
        observedAt: now,
      }),
    ],
  ]);
  const loaded = loadBundle({
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: () => {} },
  });
  const app = loaded.factory(requireFrom({ react: inertReact(), "react-dom": {} }));
  const components = new Map();
  app.apply({
    effect: () => {},
    remote: { settings: {}, llm: {}, $on: () => () => {} },
    slots: {
      inject: (name, factory) => {
        return factory();
      },
      register: (options, component) => {
        components.set(options.id ?? options.key, component);
      },
    },
  });
  const usageTree = components.get("claude-usage")({
    node: {
      name: "claude-usage",
      outcome: {
        kind: "success",
        text: "Claude usage\nAccount: one@example.com\nRoute: claude-subscription-111111111111\nPlan: Max\n5-hour:      [██████░░░░░░░░░░░░░░] 42% used",
      },
    },
  });
  assert.ok(
    flattenTree(usageTree).includes("Max plan"),
    "the usage card renders through the bundle",
  );
  const accountTree = components.get("claude-account")({
    node: {
      name: "claude-account",
      outcome: {
        kind: "success",
        text: "Claude account\nAuth: Subscription (OAuth)\nAccount: one@example.com",
      },
    },
  });
  assert.ok(
    flattenTree(accountTree).includes("one@example.com"),
    "the account card renders through the bundle",
  );
  const pie = components.get("claude-subscription-usage");
  // The pie reads its account route from the session directory store. An asynchronously arriving
  // mirror row can hide the indicator. With no effects, this stub catches only ReferenceErrors, so
  // every binding on the render path must still resolve in the bundle.
  const directory = {
    subscribe: () => () => {},
    getSnapshot: () => ({ current: { provider: route, model: "claude-opus-5-5" } }),
  };
  const operations = {
    describe: async () => ({
      ok: true,
      value: {
        namespaces: [
          {
            ns: "claude-subscription",
            value: {
              accounts: {
                mirror: { accounts: [{ route, email: "one@example.com", status: "signedIn" }] },
                models: {},
              },
              usage: { snapshots: {} },
            },
          },
        ],
      },
    }),
    discoverModels: async () => ({ ok: true, value: [] }),
    onSettingsUpdated: () => () => {},
    onEvent: () => () => {},
  };
  const tree = pie({ operations, sessionId: "session-1", directory });
  assert.ok(tree, "an account route shows the indicator before the mirror pull lands");
});

test("the client factory degrades when the host does not map react-dom", () => {
  // The host maps react-dom, which is not an npm dependency, so some hosts may leave it unmapped.
  // The app handles ReactDOM === undefined, but the factory has to get that far. If it throws, the
  // host loses every slot entry, including the Models card.
  const loaded = loadBundle();
  let app;
  assert.doesNotThrow(() => {
    app = loaded.factory(requireFrom({ react: inertReact() }));
  }, "a missing react-dom must not fail the whole client factory");
  assert.equal(typeof app?.apply, "function");
});

test("the bundle installs a copied DSH rule for every class the card uses, with the license", () => {
  let style;
  const loaded = loadBundle({
    document: {
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append: (element) => (style = element) },
    },
  });
  loaded.factory(requireFrom({ react: {}, "react-dom": {} })).apply({
    effect: (run) => run(),
    remote: { settings: {}, llm: {}, $on: () => () => {} },
    slots: { inject: () => {}, register: () => {} },
  });
  const css = style.textContent;
  // Check that rules exist, not what they say, since DSH is free to restyle them.
  const app = readFileSync(new URL("../lib/client-app.js", import.meta.url), "utf8");
  const used = [...new Set(app.match(/dsh-cs-n-[A-Za-z]+/g))];
  assert.ok(used.length > 0);
  assert.deepEqual(
    used.filter((name) => !new RegExp(`\\.${name}(?![\\w-])`).test(css)),
    [],
    "classes without a rule",
  );
  assertVariablesDefined(css);
  assert.match(css, /Copyright \(c\) \d{4} DeepSeek/);
});
