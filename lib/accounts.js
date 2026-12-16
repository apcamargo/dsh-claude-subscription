/**
 * Builds the picker's route list and the Models-page card mirror from credential
 * records in lib/credentials.js and live plugin config. The functions are pure.
 *
 * A route exists only while its credential record does (grant, API key, or
 * unreadable record). A session or default model naming a removed route fails
 * with `NO_ADAPTER` until the user picks another.
 *
 * @module @apcamargo/dsh-claude-subscription/accounts
 */

const UNKNOWN_PLAN_TITLE = "Claude subscription";

/**
 * Picker heading for one account. Use the plan ("Claude Ultra") when known,
 * otherwise a neutral label. Don't guess.
 * @param {string | undefined} plan
 * @returns {string}
 */
export function providerTitle(plan) {
  return typeof plan === "string" && plan.length > 0 ? `Claude ${plan}` : UNKNOWN_PLAN_TITLE;
}

/** Picker heading for API-key accounts, whose requests bill as API credits. */
const API_KEY_NAME = "Claude (API key)";

/** Longest picker label that fits the menu. */
const MAX_LABEL = 32;

/**
 * Read a config field. schemastery `.volatile()` fields expose `.get()`. Tests
 * and non-volatile configs pass the value directly.
 * @param {unknown} field
 * @returns {unknown}
 */
export function liveValue(field) {
  return typeof field?.get === "function" ? field.get() : field;
}

/**
 * Editable model list for one route (`accounts.models.<route>`).
 * @param {object} config - the live plugin config.
 * @param {string} route
 * @returns {object[] | undefined}
 */
export function modelsOfRoute(config, route) {
  const models = liveValue(config?.accounts)?.models;
  return Array.isArray(models?.[route]) ? models[route] : undefined;
}

/**
 * Cached account catalog for one route (`catalog.accounts.<route>`).
 * @param {object} config - the live plugin config.
 * @param {string} route
 * @returns {{ fetchedAt?: number, etag?: string | null, models?: object[] } | undefined}
 */
export function catalogOfRoute(config, route) {
  const snapshot = liveValue(config?.catalog)?.accounts?.[route];
  return snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? snapshot
    : undefined;
}

/** Shared published catalog (`catalog.published`). */
export function publishedCatalogOf(config) {
  const snapshot = liveValue(config?.catalog)?.published;
  return snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? snapshot
    : undefined;
}

function truncate(value) {
  return value.length > MAX_LABEL ? `${value.slice(0, MAX_LABEL - 1)}…` : value;
}

function shortRoute(route) {
  return route.slice(-6);
}

/**
 * One registered route's state.
 * @typedef {object} RouteEntry
 * @property {string} route
 * @property {"account"} kind
 * @property {string} name - heading for the account's picker group.
 * @property {string} [email]
 * @property {string} [orgName]
 * @property {string} [plan]
 * @property {"signedIn" | "needsReauth" | "apiKey"} [status]
 * @property {number} [addedAt]
 * @property {number} others - number of other stored accounts.
 */

/**
 * Build the route table with picker headings. Sort by sign-in time, then route
 * id, for stable listings.
 * @param {object} input
 * @param {import("./credentials.js").AccountEntry[]} input.accounts - the stored records.
 * @returns {RouteEntry[]}
 */
export function buildRouteTable({ accounts }) {
  const entries = [];
  const several = accounts.length > 1;
  const grants = accounts.filter((account) => account.kind === "grant");
  const emailCount = new Map();
  for (const account of grants) {
    const email = account.email?.toLowerCase();
    if (email !== undefined) emailCount.set(email, (emailCount.get(email) ?? 0) + 1);
  }

  for (const account of accounts) {
    const email = account.email;
    const orgName = account.orgName;
    const plan = account.plan;
    let name;
    let status;
    if (account.kind === "api-key") {
      name = API_KEY_NAME;
      status = "apiKey";
    } else {
      // When accounts share an email (a personal plan and a Team seat, for
      // example), add the organization name. If it is missing, use the end of
      // the route id.
      const shared = email !== undefined && (emailCount.get(email.toLowerCase()) ?? 0) > 1;
      const label = email ?? `account ${shortRoute(account.route)}`;
      const suffix = shared ? `, ${orgName ?? shortRoute(account.route)}` : "";
      name =
        several || shared
          ? `${providerTitle(plan)} (${truncate(label)}${suffix})`
          : providerTitle(plan);
      status = account.needsReauth ? "needsReauth" : "signedIn";
    }
    entries.push({
      route: account.route,
      kind: "account",
      name,
      email,
      orgName,
      plan,
      status,
      addedAt: account.addedAt,
      others: accounts.length - 1,
    });
  }

  return entries.sort(
    (a, b) =>
      (a.addedAt ?? 0) - (b.addedAt ?? 0) || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0),
  );
}

/**
 * Browser-card mirror (`accounts.mirror`). Each change rewrites the whole
 * value, and explicit nulls clear old keys in the settings merge. User edits
 * never reach this mirror.
 * @param {RouteEntry[]} table
 * @returns {{ accounts: object[] }}
 */
export function buildMirror(table) {
  const row = (entry) => ({
    route: entry.route,
    email: entry.email ?? null,
    orgName: entry.orgName ?? null,
    plan: entry.plan ?? null,
  });
  return {
    accounts: table
      .filter((entry) => entry.kind === "account")
      .map((entry) => ({ ...row(entry), status: entry.status, addedAt: entry.addedAt ?? null })),
  };
}

/**
 * Deep JSON equality that ignores object key order. Gates host settings writes.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function jsonEqual(a, b) {
  const canon = (value) =>
    Array.isArray(value)
      ? value.map(canon)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, canon(value[key])]),
          )
        : value;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}
