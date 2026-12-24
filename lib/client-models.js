/**
 * Pure Models-page logic, including row normalization, settings mutations, and host/browser
 * constants. Node tests load it without React.
 *
 * @module @apcamargo/dsh-claude-subscription/client-models
 */

/** Every account route and credential id starts with this prefix. lib/credentials.js re-exports it,
 * and the browser bundle inlines it. The rest of a route is 12 hex characters from the identity
 * hash (`hashRoute` in lib/credentials.js). */
export const ACCOUNT_ROUTE_PREFIX = "claude-subscription";

/** Discovery provider prefix for one account's catalog. `catalog:<route>` returns its available
 * models, not its saved list, which would leave the add picker empty. A `#<marker>` suffix
 * instructs the host. */
export const CATALOG_PREFIX = "catalog:";
/** Marker asking the host to fetch the catalog again. */
export const CATALOG_REFRESH_SUFFIX = "refresh";

/**
 * Check whether `route` matches `<prefix><12-char hex>`. Both the browser indicator and host
 * credentials depend on this format. Keep the RegExp inline because `build-client.mjs` serializes
 * constants with `JSON.stringify`.
 * @param {string} route
 * @returns {boolean}
 */
export function isAccountRoute(route) {
  return (
    typeof route === "string" && new RegExp(`^${ACCOUNT_ROUTE_PREFIX}-[0-9a-f]{12}$`).test(route)
  );
}

/** Settings namespace the Models card edits. Must match `settingsNs` in `lib/index.js` or
 * describe/mutate will miss the document. */
export const SETTINGS_NS = "claude-subscription";

/** Path of the editable model list, `accounts.models.<route>`. The host never writes it, and the
 * card never writes host-owned `accounts.mirror`, so neither save can overwrite the other.
 * @param {string} route @returns {string[]} */
export function modelsPathFor(route) {
  return ["accounts", "models", route];
}

/** Normalize a configured row to the config-schema fields. Empty fields are dropped so the entry
 * inherits values from the catalog.
 * @param {object} row
 * @returns {object | undefined} the normalized row, undefined when unusable. */
export function normalizeRow(row) {
  if (typeof row?.id !== "string" || row.id.trim().length === 0) return undefined;
  const out = { id: row.id.trim() };
  if (typeof row.name === "string" && row.name.trim().length > 0) out.name = row.name.trim();
  for (const field of ["contextWindow", "maxTokens"]) {
    const value = Number(row[field]);
    if (Number.isInteger(value) && value > 0) out[field] = value;
  }
  if (Array.isArray(row.input) && row.input.length > 0) {
    const modalities = row.input.filter((m) => m === "text" || m === "image");
    if (modalities.length > 0) out.input = modalities;
  }
  return out;
}

/** Return catalog ids not already listed in `rows`, preserving catalog order.
 * @param {string[] | null | undefined} catalogIds
 * @param {{ id?: string }[] | null | undefined} rows
 * @returns {string[]} */
export function availableModelIds(catalogIds, rows) {
  const taken = new Set((rows ?? []).map((row) => row?.id).filter((id) => typeof id === "string"));
  const out = [];
  for (const id of catalogIds ?? []) {
    if (typeof id !== "string" || id.length === 0 || taken.has(id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/**
 * Move `fromId` before or after `targetId`, matching DSH's `useModelRows`. Returns `rows` unchanged
 * if nothing moves.
 * @param {{ id: string }[]} rows
 * @param {string} fromId
 * @param {string} targetId
 * @param {"before" | "after"} half
 * @returns {{ id: string }[]}
 */
export function moveRow(rows, fromId, targetId, half) {
  const from = rows.findIndex((row) => row.id === fromId);
  const target = rows.findIndex((row) => row.id === targetId);
  if (from < 0 || target < 0) return rows;
  const insertion = target + (half === "after" ? 1 : 0);
  const to = insertion > from ? insertion - 1 : insertion;
  if (to === from) return rows;
  const next = [...rows];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Sort `ids` by the `own` catalog, or `published` without one. Unlisted ids keep their order at the
 * end.
 * @param {string[]} ids
 * @param {{ id: string }[] | undefined} own
 * @param {{ id: string }[] | undefined} published
 * @returns {string[]}
 */
export function orderCatalogIds(ids, own, published) {
  const source = own?.length ? own : (published ?? []);
  const rank = new Map(source.map((model, index) => [model.id, index]));
  return [...ids].sort((a, b) => (rank.get(a) ?? source.length) - (rank.get(b) ?? source.length));
}

/**
 * Insert `row` after its closest earlier neighbor in `order`, or before its closest later one, or
 * at the end.
 * @param {{ id: string }[]} rows
 * @param {{ id: string }} row
 * @param {string[]} order
 * @returns {{ id: string }[]}
 */
export function insertInCatalogOrder(rows, row, order) {
  const at = order.indexOf(row.id);
  const listed = (id) => rows.findIndex((candidate) => candidate.id === id);
  if (at >= 0) {
    for (let index = at - 1; index >= 0; index -= 1) {
      const found = listed(order[index]);
      if (found >= 0) return [...rows.slice(0, found + 1), row, ...rows.slice(found + 1)];
    }
    for (let index = at + 1; index < order.length; index += 1) {
      const found = listed(order[index]);
      if (found >= 0) return [...rows.slice(0, found), row, ...rows.slice(found)];
    }
  }
  return [...rows, row];
}

/**
 * Parse a capacity with an optional K or M suffix (1M = 1000K), like DSH's DeepSeekModelsEditor.
 * The regex stays inline because build-client serializes functions.
 * @param {string} text
 * @returns {number | undefined} undefined when blank, NaN when invalid.
 */
export function parseCapacity(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(trimmed);
  if (match === null) return Number.NaN;
  const suffix = match[2]?.toLowerCase();
  const scaled = Number(match[1]) * (suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1);
  // 2.3 * 1e6 comes out a few ULPs high, so snap to the intended integer.
  const rounded = Math.round(scaled);
  return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled;
}

/** Format a stored count using M/K suffixes when exact, matching {@link parseCapacity}. */
export function formatCapacity(value) {
  if (!Number.isInteger(value) || value <= 0) return String(value);
  if (value % 1_000_000 === 0) return `${String(value / 1_000_000)}M`;
  if (value % 1_000 === 0) return `${String(value / 1_000)}K`;
  return String(value);
}

/** Return capacity field names that `normalizeRow` would drop so the card can reject them. */
export function invalidCapacities(row) {
  return ["contextWindow", "maxTokens"].filter(
    (field) => row[field] !== undefined && !(Number.isInteger(row[field]) && row[field] > 0),
  );
}

/**
 * Settings mutation that saves one account's normalized model list.
 * @param {object[]} rows
 * @param {string} route - the account.
 * @returns {{ op: "set", path: string[], value: object[] }}
 */
export function setModelsOp(rows, route) {
  const normalized = rows.map(normalizeRow).filter(Boolean);
  return { op: "set", path: modelsPathFor(route), value: normalized };
}

/**
 * Settings mutation that restores an account's full available catalog.
 * @param {string} route - the account.
 * @returns {{ op: "unset", path: string[] }}
 */
export function unsetModelsOp(route) {
  return { op: "unset", path: modelsPathFor(route) };
}

/** @param {unknown} value @returns {value is string} */
export function nonEmpty(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * Normalize the host account mirror (lib/accounts.js writes it wholesale) into card rows. Malformed
 * entries, including unknown shapes, are dropped.
 * @param {unknown} raw
 * @returns {{
 *   accounts: {
 *     route: string;
 *     email?: string;
 *     orgName?: string;
 *     plan?: string;
 *     status: string;
 *   }[];
 * }}
 */
export function readMirror(raw) {
  const readRow = (entry) => {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.route !== "string" ||
      entry.route.length === 0
    )
      return undefined;
    return {
      route: entry.route,
      ...(nonEmpty(entry.email) ? { email: entry.email } : {}),
      ...(nonEmpty(entry.orgName) ? { orgName: entry.orgName } : {}),
      ...(nonEmpty(entry.plan) ? { plan: entry.plan } : {}),
      ...(nonEmpty(entry.status) ? { status: entry.status } : {}),
    };
  };
  return {
    accounts: Array.isArray(raw?.accounts) ? raw.accounts.map(readRow).filter(Boolean) : [],
  };
}

/** @param {unknown} raw @returns {Record<string, object[]>} */
export function readModelLists(raw) {
  const lists = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return lists;
  for (const [route, rows] of Object.entries(raw)) if (Array.isArray(rows)) lists[route] = rows;
  return lists;
}

/**
 * Validate and parse a catalog snapshot stored under `Schema.any()`.
 * @param {unknown} raw
 * @returns {
 *   | {
 *       fetchedAt?: number;
 *       version?: number;
 *       models: { id: string; name?: string; input?: string[] }[];
 *     }
 *   | undefined}
 */
export function readCatalogSnapshot(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const models = Array.isArray(raw.models)
    ? raw.models
        .filter(
          (entry) =>
            entry !== null &&
            typeof entry === "object" &&
            typeof entry.id === "string" &&
            entry.id.length > 0,
        )
        .map((entry) => {
          const input = Array.isArray(entry.input)
            ? entry.input.filter((m) => m === "text" || m === "image")
            : [];
          return {
            id: entry.id,
            ...(typeof entry.name === "string" ? { name: entry.name } : {}),
            ...(input.length > 0 ? { input } : {}),
          };
        })
    : [];
  return {
    ...(Number.isFinite(raw.fetchedAt) ? { fetchedAt: raw.fetchedAt } : {}),
    ...(Number.isFinite(raw.version) ? { version: raw.version } : {}),
    models,
  };
}

export function readCatalog(raw) {
  const accounts = {};
  const source = raw?.accounts;
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    for (const [route, snapshot] of Object.entries(source)) {
      const parsed = readCatalogSnapshot(snapshot);
      if (parsed !== undefined) accounts[route] = parsed;
    }
  }
  const published = readCatalogSnapshot(raw?.published);
  return { accounts, ...(published === undefined ? {} : { published }) };
}

export function catalogDisplayName(name) {
  return /^claude\b/i.test(name) ? name : `Claude ${name}`;
}

/**
 * Metadata a model inherits from the account's catalog reading, else from `published`. Never
 * merged, like `availableCatalog` in lib/catalog.js.
 * @param {ReturnType<readCatalog> | undefined} catalog
 * @param {string} route
 * @param {string} id
 * @returns {{ name?: string, input?: string[] }}
 */
export function inheritedModel(catalog, route, id) {
  const own = catalog?.accounts?.[route]?.models;
  const source = own?.length ? own : (catalog?.published?.models ?? []);
  const model = source.find((entry) => entry.id === id);
  return {
    name: model?.name && model.name !== id ? catalogDisplayName(model.name) : undefined,
    input: model?.input,
  };
}

/**
 * Extract account mirror, model lists, usage snapshots, quota marker, and catalog from a settings
 * `describe()` response.
 * @param {{ ns: string, revision?: number, value?: object }[]} descriptors
 * @returns {{
 *   revision: number | undefined;
 *   mirror: ReturnType<readMirror>;
 *   models: Record<string, object[]>;
 *   snapshots: Record<string, unknown>;
 *   lastQuotaFailure: unknown;
 *   catalog: ReturnType<readCatalog>;
 * }}
 */
export function readAccounts(descriptors) {
  const view = descriptors?.find?.((descriptor) => descriptor.ns === SETTINGS_NS);
  const value = view?.value ?? {};
  return {
    revision: view?.revision,
    mirror: readMirror(value.accounts?.mirror),
    models: readModelLists(value.accounts?.models),
    snapshots:
      value.usage?.snapshots !== null &&
      typeof value.usage?.snapshots === "object" &&
      !Array.isArray(value.usage?.snapshots)
        ? value.usage.snapshots
        : {},
    lastQuotaFailure: value.usage?.lastQuotaFailure ?? null,
    catalog: readCatalog(value.catalog),
  };
}

/** Settings path of the one-shot quota marker. lib/index.js writes it and lib/client-app.js reads
 * it.
 * @type {string[]} */
export const QUOTA_MARKER_PATH = ["usage", "lastQuotaFailure"];

/**
 * @param {{ route: string, at: number }} marker
 * @returns {{ op: "set", path: string[], value: { route: string, at: number } }}
 */
export function setQuotaMarkerOp(marker) {
  return { op: "set", path: QUOTA_MARKER_PATH, value: marker };
}

/**
 * @returns {{ op: "unset", path: string[] }}
 */
export function unsetQuotaMarkerOp() {
  return { op: "unset", path: QUOTA_MARKER_PATH };
}

/** A marker older than this is ignored after a reload. The notice applies a tighter age check.
 * @type {number} */
export const QUOTA_MARKER_FRESH_MS = 15 * 60_000;

/** How far in the future a marker timestamp may be, to allow for clock skew or a hostile write.
 * @type {number} */
export const QUOTA_MARKER_SKEW_MS = 5_000;

/**
 * Accept a marker only when it is recent and the account is signed in. Ignore malformed markers,
 * bad timestamps, and unknown or signed-out routes.
 * @param {unknown} raw - the stored marker.
 * @param {{ route: string, email?: string, status?: string }[]} accounts - the mirror rows.
 * @param {number} now - the decision instant.
 * @returns {{ route: string, at: number, email?: string, others: boolean } | undefined}
 */
export function readQuotaMarker(raw, accounts, now) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (typeof raw.route !== "string" || raw.route.length === 0) return undefined;
  if (
    !Number.isFinite(raw.at) ||
    raw.at > now + QUOTA_MARKER_SKEW_MS ||
    now - raw.at > QUOTA_MARKER_FRESH_MS
  )
    return undefined;
  if (!Array.isArray(accounts)) return undefined;
  const row = accounts.find(
    (entry) => entry !== null && typeof entry === "object" && entry.route === raw.route,
  );
  if (row === undefined || row.status !== "signedIn") return undefined;
  const signedIn = accounts.filter((entry) => entry?.status === "signedIn").length;
  return {
    route: raw.route,
    at: raw.at,
    ...(nonEmpty(row.email) ? { email: row.email } : {}),
    others: signedIn > 1,
  };
}

/**
 * Whether two row lists differ after normalization. Used to detect staged changes.
 * @param {object[]} a
 * @param {object[]} b
 * @returns {boolean}
 */
export function rowsDiffer(a, b) {
  const left = JSON.stringify(a?.map(normalizeRow));
  const right = JSON.stringify(b?.map(normalizeRow));
  return left !== right;
}

// ---- the command text contract -----------------------------------------------
//
// These constants are the only place tag lines and the `Key: ` prefix are spelled out.
// lib/commands.js and lib/usage.js emit them, and the parsers build matchers from them. A rename on
// one side makes the card fall back to raw text. Keep these words free of regex metacharacters.

export const USAGE_TAG = "Claude usage";
/** First line of the `/claude-account` result and its card title. */
export const ACCOUNT_TAG = "Claude account";
/** Signed-in account email row, used in the header subtitle. */
export const ACCOUNT_PREFIX = "Account: ";
/** Plan-name row for the header subtitle (lib/usage.js emits it). */
export const PLAN_PREFIX = "Plan: ";
export const AUTH_PREFIX = "Auth: ";
export const ORGANIZATION_PREFIX = "Organization: ";
export const TOKEN_PREFIX = "OAuth token: ";
export const NOTE_PREFIX = "Note: ";
export const OBSERVED_PREFIX = "Observed: ";
/** The usage text's empty-data line (rendered as its panel note). */
export const NO_USAGE_DATA = "No Claude usage data available.";
/** The `Route:` row. The composer indicator keys its per-account cache on it. */
export const ROUTE_PREFIX = "Route: ";

/** Window labels used by both sides. lib/usage.js renders them, the parsers match extra usage, and
 * the indicator groups readings by the 5-hour family. Rename one side and the row or band
 * disappears without an error. */
export const EXTRA_LABEL = "Extra usage";
export const FIVE_HOUR_LABEL = "5-hour";

/** Used by both the failure message and the modal. Avoid words that would change how the error is
 * classified. */
export const OTHER_ACCOUNTS_HINT =
  "Other signed-in accounts have separate allowances. Try selecting a model from one of them.";

/**
 * Match `line` against `prefixes` and store the remainder in `fields`. Returns whether it matched.
 */
export function storePrefixedRow(line, prefixes, fields) {
  for (const [field, prefix] of Object.entries(prefixes)) {
    const match = new RegExp(`^${prefix}(.+)$`).exec(line);
    if (match === null) continue;
    fields[field] = match[1];
    return true;
  }
  return false;
}

/**
 * Parse `/claude-usage` output into card data using the shared prefixes. Returns undefined on
 * unexpected text, and the card shows it raw.
 * @param {string} text
 * @returns {
 *   | {
 *       plan?: string;
 *       account?: string;
 *       route?: string;
 *       windows: { label: string; percent: number; reset?: string }[];
 *       extra?: string;
 *       note?: string;
 *       observed?: string;
 *     }
 *   | undefined}
 */
export function parseUsageText(text) {
  if (typeof text !== "string" || text.split("\n")[0] !== USAGE_TAG) return undefined;
  const observedLine = new RegExp(`^${OBSERVED_PREFIX}(\\S+)$`);
  const fields = {};
  const windows = [];
  for (const line of text.split("\n").slice(1)) {
    if (line === "") continue;
    // Check prefixed rows first, since some of their values look like windows.
    if (
      storePrefixedRow(
        line,
        { plan: PLAN_PREFIX, account: ACCOUNT_PREFIX, route: ROUTE_PREFIX },
        fields,
      )
    )
      continue;
    const windowMatch =
      /^(.+?):\s+\[[^\]]*\] (-?(?:\d+\.?\d*|\.\d+))% used(?: · (resets .*))?$/.exec(line);
    if (windowMatch !== null) {
      windows.push({
        label: windowMatch[1].trim(),
        percent: Number(windowMatch[2]),
        reset: windowMatch[3],
      });
      continue;
    }
    if (storePrefixedRow(line, { extra: `${EXTRA_LABEL}: `, note: NOTE_PREFIX }, fields)) continue;
    if (line === NO_USAGE_DATA) {
      fields.note = line;
      continue;
    }
    const observedMatch = observedLine.exec(line);
    if (observedMatch !== null) {
      fields.observed = observedMatch[1];
      continue;
    }
    return undefined;
  }
  const { plan, account, route, note, observed } = fields;
  const extra = fields.extra?.trim();
  if (plan === undefined && windows.length === 0 && extra === undefined && note === undefined)
    return undefined;
  return { plan, account, route, windows, extra, note, observed };
}

/** Split the meter percentage from the extra-usage details. Without a bar, the whole string is the
 * detail.
 * @param {unknown} extra
 * @returns {{ percent?: number, detail: string } | undefined} */
export function splitExtra(extra) {
  if (typeof extra !== "string" || extra.length === 0) return undefined;
  // Column padding is layout, not content.
  const match = /^\s*\[[^\]]*\]\s+(-?(?:\d+\.?\d*|\.\d+))% used(?:\s*·\s*(.*?))?\s*$/.exec(extra);
  if (match === null) return { detail: extra };
  return { percent: Number(match[1]), detail: match[2] ?? "" };
}

/**
 * Parse `/claude-account` output into card data. Returns undefined on unexpected text, and the card
 * shows it raw.
 * @param {string} text
 * @returns {
 *   | {
 *       auth?: string;
 *       account?: string;
 *       organization?: string;
 *       plan?: string;
 *       route?: string;
 *       tokenExpires?: string;
 *       note?: string;
 *     }
 *   | undefined}
 */
export function parseAccountText(text) {
  if (typeof text !== "string" || text.split("\n")[0] !== ACCOUNT_TAG) return undefined;
  const prefixes = {
    auth: AUTH_PREFIX,
    account: ACCOUNT_PREFIX,
    organization: ORGANIZATION_PREFIX,
    plan: PLAN_PREFIX,
    route: ROUTE_PREFIX,
    tokenExpires: TOKEN_PREFIX,
    note: NOTE_PREFIX,
  };
  const fields = {};
  for (const line of text.split("\n").slice(1)) {
    if (line !== "" && !storePrefixedRow(line, prefixes, fields)) return undefined;
  }
  const { auth, account, organization, plan, route, tokenExpires, note } = fields;
  if (auth === undefined && note === undefined) return undefined;
  return { auth, account, organization, plan, route, tokenExpires, note };
}

/** Normalize host-published `usage.snapshots` (from lib/usage.js) into the indicator's cache shape.
 * Returns undefined when absent or unusable. Unpublished sections read as `{}`, so a finite
 * `observedAt` is the test. An explicit null reads as absent.
 * @param {unknown} usage - the stored snapshot value from a describe view.
 * @returns {
 *   | {
 *       observedAt: number;
 *       plan?: string;
 *       windows: { label: string; percent: number; resetsAt?: number }[];
 *       extra?: string;
 *     }
 *   | undefined} */
export function normalizeUsageView(usage) {
  if (usage === null || typeof usage !== "object" || !Number.isFinite(usage.observedAt))
    return undefined;
  if (!Array.isArray(usage.windows)) return undefined;
  const windows = usage.windows
    .filter(
      (window) =>
        window !== null &&
        typeof window === "object" &&
        typeof window.label === "string" &&
        Number.isFinite(window.percent),
    )
    .map((window) => {
      const out = { label: window.label, percent: window.percent };
      if (Number.isFinite(window.resetsAt)) out.resetsAt = window.resetsAt;
      return out;
    });
  return {
    observedAt: usage.observedAt,
    plan: typeof usage.plan === "string" && usage.plan.length > 0 ? usage.plan : undefined,
    windows,
    extra: typeof usage.extra === "string" && usage.extra.length > 0 ? usage.extra : undefined,
  };
}

/** Countdown format shared with `formatReset` in lib/usage.js and the indicator's
 * {@link resetDetail} (examples: "2d 3h", "3h 19m", "45m"). The host imports this function, and
 * the browser bundle inlines its source. */
export function countdownDuration(remainingMs) {
  const minutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor(minutes / 60) % 24;
  const mins = minutes % 60;
  if (days) return `${days}d${hours ? ` ${hours}h` : ""}`;
  if (hours) return `${hours}h${mins ? ` ${mins}m` : ""}`;
  return `${minutes}m`;
}

/** Strip the wall-clock part of a cached reset stamp: "resets in 3h 19m · at 11:10 AM" becomes
 * "resets in 3h 19m". Used by {@link resetDetail} and the usage rows. The browser bundle inlines
 * it.
 * @param {unknown} stamp
 * @returns {string} */
export function withoutClock(stamp) {
  return typeof stamp === "string" ? stamp.split(" · at ")[0] : "";
}

/**
 * Countdown for a cached window ("resets in 3h 19m", "resets now", or ""). Uses epoch `resetsAt` if
 * present, else counts the stored string from `observedAt` so it still ticks between fetches.
 * @param {
 *   | { label?: string; percent?: number; resetsAt?: number; reset?: string }
 *   | null
 *   | undefined} window
 * @param {number | undefined} observedAt
 * @param {number} now
 * @returns {string}
 */
export function resetDetail(window, observedAt, now) {
  if (window === null || typeof window !== "object") return "";
  if (Number.isFinite(window.resetsAt)) {
    return window.resetsAt <= now
      ? "resets now"
      : `resets in ${countdownDuration(window.resetsAt - now)}`;
  }
  const relative = withoutClock(window.reset);
  if (relative === "" || relative === "resets now") return relative;
  const match = /^resets in ((\d+)d)? ?((\d+)h)? ?((\d+)m)?$/.exec(relative);
  if (
    match === null ||
    (match[2] === undefined && match[4] === undefined && match[6] === undefined)
  )
    return relative;
  if (!Number.isFinite(observedAt)) return relative;
  const minutes = (Number(match[2] ?? 0) * 24 + Number(match[4] ?? 0)) * 60 + Number(match[6] ?? 0);
  const target = observedAt + minutes * 60_000;
  return target <= now ? "resets now" : `resets in ${countdownDuration(target - now)}`;
}

/**
 * Popover placement, where `"end"` opens left and `"start"` opens right. Picks `"end"` if it fits
 * or that side has at least as much room.
 * @param {{
 *   anchorLeft: number;
 *   anchorRight: number;
 *   width: number;
 *   viewportWidth: number;
 *   margin?: number;
 * }} geometry
 * @returns {"end" | "start"}
 */
export function popoverAlign({ anchorLeft, anchorRight, width, viewportWidth, margin = 12 }) {
  const leftRoom = anchorRight - margin;
  const rightRoom = viewportWidth - margin - anchorLeft;
  return leftRoom >= width || rightRoom <= leftRoom ? "end" : "start";
}
