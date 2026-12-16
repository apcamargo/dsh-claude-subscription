/**
 * `pretest` builds the browser bundle from the sources. These tests load it
 * and check that it renders its slots.
 * @module test/client-bundle.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function flattenTree(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenTree).join("");
  return flattenTree(node.children);
}

test("the evaluated bundle renders the usage indicator without a ReferenceError", async () => {
  // The bundle serializes functions by source. A helper using a module binding
  // that HELPER_NAMES omits fails only in the browser, and the host
  // permanently drops the slot entry that throws. This test loads the bundle
  // and renders it with real data.
  const { runInNewContext } = await import("node:vm");
  execFileSync(process.execPath, ["scripts/build-client.mjs"], { cwd: root });
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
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
  let loaded;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => (loaded = module) } },
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: () => {} },
  });
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: () => ({ current: null }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  const app = loaded.factory((id) => {
    if (id === "react") return React;
    if (id === "react-dom") return {};
    throw new Error(`unmapped module ${id}`);
  });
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
  // The pie reads its account route from the session directory store. An
  // asynchronously arriving mirror row can hide the indicator. With no effects,
  // this stub catches only ReferenceErrors, so every binding on the render path
  // must still resolve in the bundle.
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

test("the client factory degrades when the host does not map react-dom", async () => {
  // The host maps react-dom, which is not an npm dependency, so some hosts may
  // leave it unmapped. The app handles ReactDOM === undefined, but the factory
  // has to get that far. If it throws, the host loses every slot entry,
  // including the Models card.
  const { runInNewContext } = await import("node:vm");
  execFileSync(process.execPath, ["scripts/build-client.mjs"], { cwd: root });
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let loaded;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => (loaded = module) } },
    localStorage: { getItem: () => null, setItem: () => {} },
  });
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: () => ({ current: null }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  let app;
  assert.doesNotThrow(() => {
    app = loaded.factory((id) => {
      if (id === "react") return React;
      throw new Error(`unmapped module ${id}`);
    });
  }, "a missing react-dom must not fail the whole client factory");
  assert.equal(typeof app?.apply, "function");
});
