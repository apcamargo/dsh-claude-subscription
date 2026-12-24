/**
 * Tests the model-card helpers: route ids, row normalization, and settings-mutate ops.
 * @module test/client-models.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCapacity,
  inheritedModel,
  insertInCatalogOrder,
  invalidCapacities,
  isAccountRoute,
  moveRow,
  orderCatalogIds,
  parseCapacity,
  readCatalog,
  normalizeRow,
  normalizeUsageView,
  readAccounts,
  readQuotaMarker,
  resetDetail,
  rowsDiffer,
  setModelsOp,
  splitExtra,
  unsetModelsOp,
} from "../lib/client-models.js";

test("splitExtra lifts the percent out of the host's extra-usage string", () => {
  assert.deepEqual(
    splitExtra(
      "[█████████░░░░░░░░░░░] 43.2% used · enabled · spent 17.26 BRL · monthly cap 40.00 BRL",
    ),
    {
      percent: 43.2,
      detail: "enabled · spent 17.26 BRL · monthly cap 40.00 BRL",
    },
  );
  // Without utilization on the wire, the result has details only and no meter.
  assert.deepEqual(splitExtra("disabled · spent 2.50 USD"), {
    detail: "disabled · spent 2.50 USD",
  });
  assert.deepEqual(splitExtra("[░░░░] 0% used"), { percent: 0, detail: "" });
  // The command pads values to the label column, which the parser ignores.
  assert.deepEqual(
    splitExtra("         [██░░░░░░░░░░░░░░░░░░] 97.6% used · enabled · spent 39.02 BRL"),
    { percent: 97.6, detail: "enabled · spent 39.02 BRL" },
  );
  assert.equal(splitExtra(""), undefined);
  assert.equal(splitExtra(null), undefined);
});

test("isAccountRoute accepts exactly the prefix plus 12 hex", () => {
  // The browser and host share this route-id contract. The browser keys the composer indicator on
  // it, and the host decides what counts as a credential record.
  for (const route of ["claude-subscription-0123456789ab", "claude-subscription-ffffffffffff"]) {
    assert.equal(isAccountRoute(route), true, `${route} is an account route`);
  }
  for (const route of [
    "claude-subscription-0123456789a",
    "claude-subscription-0123456789abc",
    "claude-subscription-0123456789AB", // uppercase is not the minted form
    "claude-subscription-",
    "claude-subscriptionx",
    "claude-subscription/login-staging",
    "claude-subscription-0123456789ab-extra",
    "anthropic",
    "",
    undefined,
    null,
    42,
  ]) {
    assert.equal(isAccountRoute(route), false, `${String(route)} is not an account route`);
  }
});

test("normalizeRow keeps schema-declared fields and drops empties", () => {
  assert.deepEqual(
    normalizeRow({ id: " claude-opus-5-5 ", name: " Opus ", contextWindow: 500000, maxTokens: 1 }),
    {
      id: "claude-opus-5-5",
      name: "Opus",
      contextWindow: 500000,
      maxTokens: 1,
    },
  );
  // Empty capacity fields are dropped so the built-in capacity applies.
  assert.deepEqual(
    normalizeRow({ id: "claude-haiku-4-5", name: "  ", contextWindow: "", maxTokens: 0 }),
    {
      id: "claude-haiku-4-5",
    },
  );
  // Modalities keep only known values, and only when non-empty.
  assert.deepEqual(normalizeRow({ id: "x", input: ["text", "voice", "image"] }).input, [
    "text",
    "image",
  ]);
  assert.equal(normalizeRow({ id: "x", input: [] }).input, undefined);
  assert.equal(normalizeRow({ name: "no id" }), undefined);
  assert.equal(normalizeRow({ id: "   " }), undefined);
});

test("the op builders target the account's strict settings path", () => {
  // The gateway's ops codec expects a strict JSON union, so these exact shapes are part of the wire
  // contract.
  const route = "claude-subscription-111111111111";
  const padded = { id: " claude-opus-5-5 ", name: "  ", contextWindow: "" };
  assert.deepEqual(setModelsOp([padded, { bogus: true }], route), {
    op: "set",
    path: ["accounts", "models", route],
    value: [{ id: "claude-opus-5-5" }],
  });
  assert.deepEqual(unsetModelsOp(route), { op: "unset", path: ["accounts", "models", route] });
});

test("readAccounts reads the per-account view: mirror, lists, and snapshots", () => {
  const mirror = {
    accounts: [
      {
        route: "claude-subscription-111111111111",
        email: "a@x.com",
        orgName: null,
        status: "signedIn",
        addedAt: 1,
      },
      {
        route: "claude-subscription-222222222222",
        email: "b@x.com",
        orgName: "Team",
        status: "needsReauth",
        addedAt: 2,
      },
    ],
  };
  const view = [
    { ns: "other-plugin", revision: 9, value: {} },
    {
      ns: "claude-subscription",
      revision: 7,
      value: {
        accounts: {
          mirror,
          models: { "claude-subscription-111111111111": [{ id: "claude-haiku-4-5" }] },
        },
        usage: {
          snapshots: { "claude-subscription-111111111111": { observedAt: 5, windows: [] } },
        },
      },
    },
  ];
  const accounts = readAccounts(view);
  assert.equal(accounts.revision, 7);
  assert.deepEqual(accounts.mirror.accounts[1], {
    route: "claude-subscription-222222222222",
    email: "b@x.com",
    orgName: "Team",
    status: "needsReauth",
  });
  assert.deepEqual(accounts.models, {
    "claude-subscription-111111111111": [{ id: "claude-haiku-4-5" }],
  });
  assert.deepEqual(accounts.snapshots, {
    "claude-subscription-111111111111": { observedAt: 5, windows: [] },
  });
  // Absent or malformed sections read as empty and never crash.
  const empty = readAccounts(undefined);
  assert.deepEqual(empty.mirror, { accounts: [] });
  assert.deepEqual(empty.models, {});
  assert.deepEqual(empty.snapshots, {});
  assert.deepEqual(
    readAccounts([
      {
        ns: "claude-subscription",
        revision: 1,
        value: { accounts: { mirror: { accounts: [{ bogus: true }, null, { route: "" }] } } },
      },
    ]).mirror,
    {
      accounts: [],
    },
  );
});

test("rowsDiffer compares normalized rows, ignoring field order", () => {
  assert.equal(rowsDiffer([{ id: "a", name: "x" }], [{ name: "x", id: "a" }]), false);
  assert.equal(rowsDiffer([{ id: "a" }], [{ id: "a" }, { id: "b" }]), true);
  assert.equal(rowsDiffer([{ id: "a", contextWindow: 5 }], [{ id: "a", contextWindow: 6 }]), true);
  assert.equal(rowsDiffer([], []), false);
});

const MARKER_ROUTE = "claude-subscription-111111111111";
const OTHER_ACCOUNT_ROUTE = "claude-subscription-222222222222";

test("readQuotaMarker reads a fresh marker on a signed-in route", () => {
  const now = 1_000_000;
  assert.deepEqual(
    readQuotaMarker(
      { route: MARKER_ROUTE, at: now - 60_000 },
      [{ route: MARKER_ROUTE, email: "a@x.com", status: "signedIn" }],
      now,
    ),
    { route: MARKER_ROUTE, at: now - 60_000, email: "a@x.com", others: false },
  );
});

test("a stale or future marker reads as absent", () => {
  const now = 1_000_000;
  const rows = [{ route: MARKER_ROUTE, email: "a@x.com", status: "signedIn" }];
  // The marker persists in settings across restarts. The TTL stops an expired exhaustion marker
  // from opening a modal later.
  assert.equal(
    readQuotaMarker({ route: MARKER_ROUTE, at: now - 16 * 60_000 }, rows, now),
    undefined,
  );
  // A future stamp (clock skew, a hostile write) is not a fresh marker.
  assert.equal(readQuotaMarker({ route: MARKER_ROUTE, at: now + 60_000 }, rows, now), undefined);
});

test("a malformed marker reads as absent", () => {
  const now = 1_000_000;
  const rows = [{ route: MARKER_ROUTE, email: "a@x.com", status: "signedIn" }];
  for (const raw of [
    null,
    undefined,
    "marker",
    5,
    [],
    {},
    { route: "" },
    { route: MARKER_ROUTE },
    { route: MARKER_ROUTE, at: "now" },
  ]) {
    assert.equal(readQuotaMarker(raw, rows, now), undefined, JSON.stringify(raw) ?? String(raw));
  }
});

test("a marker for a route that is not signed in reads as absent", () => {
  const now = 1_000_000;
  const signedOut = { route: MARKER_ROUTE, at: now - 60_000 };
  assert.equal(readQuotaMarker(signedOut, [], now), undefined);
  // Signed-out and stale-token rows cannot have served the failed request.
  assert.equal(
    readQuotaMarker(signedOut, [{ route: MARKER_ROUTE, status: "signedOut" }], now),
    undefined,
  );
  assert.equal(
    readQuotaMarker(signedOut, [{ route: MARKER_ROUTE, status: "needsReauth" }], now),
    undefined,
  );
  // An API-key mirror row has no allowance window.
  assert.equal(
    readQuotaMarker(signedOut, [{ route: MARKER_ROUTE, status: "apiKey" }], now),
    undefined,
  );
});

test("a fresh marker with several signed-in accounts flags the others hint", () => {
  const now = 1_000_000;
  assert.equal(
    readQuotaMarker(
      { route: MARKER_ROUTE, at: now - 60_000 },
      [
        { route: MARKER_ROUTE, email: "a@x.com", status: "signedIn" },
        { route: OTHER_ACCOUNT_ROUTE, email: "b@x.com", status: "signedIn" },
        // A signed-out third must not turn the hint on by itself.
        { route: "claude-subscription-333333333333", email: "c@x.com", status: "signedOut" },
      ],
      now,
    ).others,
    true,
  );
});

test("normalizeUsageView gates on a real observation and reads nulls as absent", () => {
  const view = normalizeUsageView({
    observedAt: 5000,
    plan: "Max",
    windows: [
      { label: "5-hour", percent: 34, resetsAt: 9000 },
      { label: "Weekly", percent: 5 },
      { label: "junk", percent: "x" },
      null,
      { percent: 7 },
    ],
    extra: null,
  });
  assert.deepEqual(view, {
    observedAt: 5000,
    plan: "Max",
    windows: [
      { label: "5-hour", percent: 34, resetsAt: 9000 },
      { label: "Weekly", percent: 5 },
    ],
    extra: undefined,
  });
  // Unpublished sections and non-snapshot values read as absent. A snapshot needs a finite
  // observedAt.
  assert.equal(normalizeUsageView({}), undefined);
  assert.equal(normalizeUsageView({ windows: [] }), undefined);
  assert.equal(normalizeUsageView({ observedAt: "x", windows: [] }), undefined);
  assert.equal(normalizeUsageView({ observedAt: 1, windows: "junk" }), undefined);
  assert.equal(normalizeUsageView(null), undefined);
  assert.equal(normalizeUsageView(undefined), undefined);
  assert.equal(normalizeUsageView("snapshot"), undefined);
  assert.deepEqual(normalizeUsageView({ observedAt: 7, plan: null, windows: [], extra: null }), {
    observedAt: 7,
    plan: undefined,
    windows: [],
    extra: undefined,
  });
});

test("resetDetail recomputes the countdown from either cache shape", () => {
  const now = 1_000_000;
  // The host-published epoch form ticks live.
  assert.equal(resetDetail({ resetsAt: now + 90 * 60_000 }, now - 1000, now), "resets in 1h 30m");
  assert.equal(resetDetail({ resetsAt: now + 30 * 60_000 }, now, now), "resets in 30m");
  assert.equal(
    resetDetail({ resetsAt: now + 3 * 86_400_000 + 7 * 3_600_000 }, now, now),
    "resets in 3d 7h",
  );
  assert.equal(resetDetail({ resetsAt: now - 1 }, now, now), "resets now");
  assert.equal(resetDetail({ resetsAt: "x" }, now, now), "", "a non-numeric epoch is not an epoch");

  // A string reset anchors at observation time, so it keeps ticking between fetches.
  assert.equal(
    resetDetail({ reset: "resets in 3h 19m" }, now - 10 * 60_000, now),
    "resets in 3h 9m",
  );
  assert.equal(resetDetail({ reset: "resets in 3h 19m" }, now, now), "resets in 3h 19m");
  assert.equal(resetDetail({ reset: "resets in 1m" }, now - 5 * 60_000, now), "resets now");
  // The parser strips the absolute-clock suffix before anchoring.
  assert.equal(
    resetDetail({ reset: "resets in 3h 19m · at 11:10 AM" }, now, now),
    "resets in 3h 19m",
  );
  assert.equal(resetDetail({ reset: "resets now" }, now, now), "resets now");
  // Without an anchor, the stored text is returned unchanged.
  assert.equal(resetDetail({ reset: "resets in 3h 19m" }, undefined, now), "resets in 3h 19m");
  assert.equal(resetDetail({ reset: "resets in" }, now, now), "resets in");
  assert.equal(resetDetail({ reset: "" }, now, now), "");
  assert.equal(resetDetail(null, now, now), "");
  assert.equal(resetDetail(undefined, now, now), "");
  // The epoch form wins over a stale string.
  assert.equal(
    resetDetail({ resetsAt: now + 60_000, reset: "resets in 9h" }, now, now),
    "resets in 1m",
  );
});

const ids = (rows) => rows.map((row) => row.id);
const rowsOf = (...names) => names.map((id) => ({ id }));

test("moveRow drops a row on either half of another", () => {
  const rows = rowsOf("a", "b", "c");
  assert.deepEqual(ids(moveRow(rows, "c", "a", "before")), ["c", "a", "b"]);
  assert.deepEqual(ids(moveRow(rows, "a", "b", "after")), ["b", "a", "c"]);
  // No-op drops return the original reference.
  assert.equal(moveRow(rows, "a", "b", "before"), rows);
  assert.equal(moveRow(rows, "b", "b", "after"), rows);
  assert.equal(moveRow(rows, "gone", "a", "after"), rows);
});

test("orderCatalogIds follows the account's reading, then the published catalog", () => {
  const offered = ["a", "b", "other", "c"];
  assert.deepEqual(orderCatalogIds(offered, rowsOf("c", "b", "a"), rowsOf("a")), [
    "c",
    "b",
    "a",
    "other",
  ]);
  assert.deepEqual(orderCatalogIds(offered, [], rowsOf("c", "a")), ["c", "a", "b", "other"]);
  assert.deepEqual(orderCatalogIds(offered, undefined, undefined), offered);
});

test("insertInCatalogOrder places a row beside its catalog neighbors", () => {
  const order = ["a", "b", "c", "d"];
  const add = (listed, id) => ids(insertInCatalogOrder(rowsOf(...listed), { id }, order));
  assert.deepEqual(add(["a", "c"], "b"), ["a", "b", "c"]);
  // After a user reorder, the row still follows its closest earlier catalog neighbor.
  assert.deepEqual(add(["c", "a"], "b"), ["c", "a", "b"]);
  assert.deepEqual(add(["c", "a"], "d"), ["c", "d", "a"]);
  // Nothing earlier is listed, so it goes before the closest later one.
  assert.deepEqual(add(["c", "b"], "a"), ["c", "a", "b"]);
  // Append if the catalog doesn't list the model, or if the list is empty.
  assert.deepEqual(add(["a"], "unknown"), ["a", "unknown"]);
  assert.deepEqual(add([], "b"), ["b"]);
});

test("parseCapacity reads the native K and M spellings", () => {
  assert.equal(parseCapacity(" 200K "), 200_000);
  assert.equal(parseCapacity("2.3m"), 2_300_000);
  assert.equal(parseCapacity("131072"), 131_072);
  assert.equal(parseCapacity(""), undefined);
  assert.ok(Number.isNaN(parseCapacity("lots")));
});

test("formatCapacity writes the native K and M spellings", () => {
  assert.equal(formatCapacity(1_000_000), "1M");
  assert.equal(formatCapacity(200_000), "200K");
  assert.equal(formatCapacity(131_072), "131072");
});

test("invalidCapacities names the fields that are not positive counts", () => {
  assert.deepEqual(invalidCapacities({ contextWindow: Number.NaN, maxTokens: 0 }), [
    "contextWindow",
    "maxTokens",
  ]);
  assert.deepEqual(invalidCapacities({ contextWindow: 1 }), []);
});

test("inheritedModel reads the account's own catalog, else the published one", () => {
  const catalog = readCatalog({
    accounts: {
      own: {
        models: [
          { id: "m", name: "Opus", input: ["text", "audio"] },
          { id: "bare", name: "bare", input: [] },
        ],
      },
      empty: { models: [] },
    },
    published: {
      models: [
        { id: "m", name: "claude Published", input: ["text", "image"] },
        { id: "other", name: "Other", input: ["text"] },
      ],
    },
  });
  assert.deepEqual(inheritedModel(catalog, "own", "m"), { name: "Claude Opus", input: ["text"] });
  for (const route of ["empty", "unread"]) {
    assert.deepEqual(inheritedModel(catalog, route, "m"), {
      name: "claude Published",
      input: ["text", "image"],
    });
  }
  const none = { name: undefined, input: undefined };
  // An account with its own reading takes nothing from the published one.
  assert.deepEqual(inheritedModel(catalog, "own", "other"), none);
  // A name that just repeats the id is ignored.
  assert.deepEqual(inheritedModel(catalog, "own", "bare"), none);
});
