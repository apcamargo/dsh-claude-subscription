/**
 * Fetch and format Claude usage (`/api/oauth/usage` and `/api/oauth/profile`) and run the composer
 * indicator's background refresh engine. `formatUsage` never throws on malformed payloads.
 *
 * @module @apcamargo/dsh-claude-subscription/usage
 */

import { coworkUserAgent } from "./fingerprint.js";
import { EXTRA_LABEL, FIVE_HOUR_LABEL, PLAN_PREFIX, countdownDuration } from "./client-models.js";
import { isOAuthToken } from "./wire.js";
import { PROFILE_URL, planOf, words } from "./plan.js";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** The OAuth API beta gates the usage/profile endpoints (see lib/oauth.js). */
const USAGE_BETA = "oauth-2025-04-20";
const TIMEOUT_MS = 10_000;

/**
 * Headers the plan endpoints expect.
 * @param {string} apiKey - the stored OAuth access token.
 * @returns {Record<string, string>}
 */
export function usageHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "anthropic-beta": USAGE_BETA,
    "User-Agent": coworkUserAgent,
    Accept: "application/json",
  };
}

/** Combine the caller's signal with this module's 10s timeout. */
function requestSignal(signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return the label for a flat usage key, or `undefined` when the key is not a usage window. */
function usageLabel(key) {
  if (key === "five_hour") return FIVE_HOUR_LABEL;
  if (key === "seven_day") return "Weekly";
  if (key === "iguana_necktie") return "Weekly (Fable only)";
  if (key.startsWith("seven_day_")) return `Weekly (${words(key.slice("seven_day_".length))} only)`;
  return undefined;
}

/** Build a 20-cell bar clamped to 0 and 100. The reported percent is not clamped. */
function formatPercent(percent) {
  const width = 20;
  const filled = Math.round((Math.max(0, Math.min(100, percent)) / 100) * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  return `[${bar}] ${Math.round(percent * 10) / 10}% used`;
}

/**
 * Return a suffix such as " · resets in 2d 3h", or an empty string when the timestamp is absent or
 * unparseable.
 */
function formatReset(resetsAt, now) {
  if (typeof resetsAt !== "string" || !resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return "";
  if (at <= now) return " · resets now";
  return ` · resets in ${countdownDuration(at - now)}`;
}

/** Rank labels: 5-hour, Weekly, scoped weeklies, other windows, Extra usage. */
function rowRank(label) {
  if (label === FIVE_HOUR_LABEL || label.startsWith(`${FIVE_HOUR_LABEL} (`)) return 0;
  if (label === "Weekly") return 1;
  if (label.startsWith("Weekly (")) return 2;
  if (label === EXTRA_LABEL) return 4;
  return 3;
}

/**
 * Fetch the plan-usage payload. The command wrapper reports plain `Error` messages verbatim.
 * @param {Record<string, string>} headers - from {@link usageHeaders}.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] - injectable for tests.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function fetchUsage(headers, { fetchImpl, signal } = {}) {
  let response;
  try {
    response = await (fetchImpl ?? fetch)(USAGE_URL, { headers, signal: requestSignal(signal) });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new Error(
      timedOut
        ? "Anthropic usage request timed out."
        : "Could not reach Anthropic usage API. Check your connection.",
    );
  }
  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403 ? " Try /claude-login again." : "";
    // Attach the HTTP status so the engine can tell a refused token, which needs a fresh sign-in,
    // from an outage.
    throw Object.assign(
      new Error(`Anthropic usage request failed (HTTP ${response.status}).${hint}`),
      { status: response.status },
    );
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Could not parse Anthropic usage response.");
  }
  if (!isPlainObject(data)) throw new Error("Invalid Anthropic usage response.");
  return data;
}

/**
 * Fetch the plan name. Failures produce an unavailable line because the plan is cosmetic and must
 * not hide usage.
 * @param {Record<string, string>} headers
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] - injectable for tests.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<string>}
 */
export async function fetchPlan(headers, { fetchImpl, signal } = {}) {
  try {
    const response = await (fetchImpl ?? fetch)(PROFILE_URL, {
      headers,
      signal: requestSignal(signal),
    });
    if (!response.ok) return `${PLAN_PREFIX}unavailable (HTTP ${response.status})`;
    const name = planOf(await response.json());
    return `${PLAN_PREFIX}${name ?? "unavailable (no plan details returned)"}`;
  } catch {
    // Profile failures must not hide usage. Never expose profile payloads.
    return `${PLAN_PREFIX}unavailable (could not fetch profile)`;
  }
}

/**
 * Return quota windows in display order from a usage payload. `limits[]` comes first so flat keys
 * deduplicate against it, and the first value for a label wins. Keep the wire's ISO `resets_at`
 * verbatim. {@link formatUsage} and {@link usageSnapshot} share this function.
 * @param {unknown} usage - the parsed `/api/oauth/usage` payload.
 * @returns {{ label: string, percent: number, resetsAt: string | undefined }[]}
 */
export function collectWindows(usage) {
  const collected = [];
  const addWindow = (label, percent, resetsAt) => {
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      collected.some((window) => window.label === label)
    )
      return;
    collected.push({
      label,
      percent,
      resetsAt: typeof resetsAt === "string" && resetsAt ? resetsAt : undefined,
    });
  };

  if (Array.isArray(usage.limits)) {
    for (const entry of usage.limits) {
      if (!isPlainObject(entry)) continue;
      const kind = typeof entry.kind === "string" ? entry.kind : "";
      const group = typeof entry.group === "string" ? entry.group : "";
      const name = entry.scope?.model?.display_name;
      const model = typeof name === "string" ? name : "";
      const surface = typeof entry.scope?.surface === "string" ? entry.scope.surface : "";
      const scopes = [];
      if (model) scopes.push(`${model} only`);
      else if (kind === "weekly_scoped") scopes.push("model only");
      if (surface) scopes.push(words(surface));
      const scope = scopes.join(" · ");
      let base = words(kind || group || "quota");
      if (kind === "session") base = FIVE_HOUR_LABEL;
      else if (group === "weekly" || kind.startsWith("weekly")) base = "Weekly";
      const value = entry.percent ?? entry.utilization;
      // A scoped weekly with no value reads as unused, not missing.
      const percent = value == null && model && kind === "weekly_scoped" ? 0 : value;
      addWindow(scope ? `${base} (${scope})` : base, percent, entry.resets_at);
    }
  }

  for (const [key, value] of Object.entries(usage)) {
    const label = usageLabel(key);
    if (!label || !isPlainObject(value)) continue;
    addWindow(label, value.utilization, value.resets_at);
  }

  return collected.sort((a, b) => rowRank(a.label) - rowRank(b.label));
}

/**
 * Summarize the extra-usage pool. Returns `undefined` if there's no pool, or it's disabled with
 * nothing spent.
 * @param {unknown} extra
 * @returns {string | undefined}
 */
export function formatExtra(extra) {
  if (!extra) return undefined;
  const spent =
    typeof extra.used_credits === "number" && Number.isFinite(extra.used_credits)
      ? extra.used_credits
      : 0;
  if (extra.is_enabled === false && spent === 0) return undefined;
  let status = "status unknown";
  if (extra.is_enabled === true) status = "enabled";
  if (extra.is_enabled === false) status = "disabled";
  const details = [];
  if (typeof extra.utilization === "number" && Number.isFinite(extra.utilization)) {
    details.push(formatPercent(extra.utilization));
  }
  details.push(status);
  const currency = typeof extra.currency === "string" ? extra.currency.trim() : "";
  const places =
    typeof extra.decimal_places === "number" &&
    Number.isInteger(extra.decimal_places) &&
    extra.decimal_places >= 0 &&
    extra.decimal_places <= 4
      ? extra.decimal_places
      : 2;
  const money = (minor) => `${(minor / 10 ** places).toFixed(places)} ${currency || "USD"}`;
  if (typeof extra.used_credits === "number" && Number.isFinite(extra.used_credits)) {
    details.push(`spent ${money(extra.used_credits)}`);
  }
  if (typeof extra.monthly_limit === "number" && Number.isFinite(extra.monthly_limit)) {
    // Use "monthly cap" for the wire field `monthly_limit`. This ceiling covers the extra-usage
    // credit pool, separate from plan-quota windows.
    details.push(`monthly cap ${money(extra.monthly_limit)}`);
  }
  return details.join(" · ");
}

/**
 * Render usage as aligned, rank-ordered plain-text lines.
 * @param {unknown} usage - the parsed `/api/oauth/usage` payload.
 * @returns {string[]}
 */
export function formatUsage(usage) {
  if (!isPlainObject(usage)) return [];
  const now = Date.now();
  const rows = collectWindows(usage).map(({ label, percent, resetsAt }) => [
    label,
    `${formatPercent(percent)}${formatReset(resetsAt, now)}`,
  ]);
  const extraValue = formatExtra(usage.extra_usage);
  // The extra-usage line wins over a window with the same label.
  const finalRows =
    extraValue === undefined
      ? rows
      : [...rows.filter(([label]) => label !== EXTRA_LABEL), [EXTRA_LABEL, extraValue]];
  finalRows.sort(([a], [b]) => rowRank(a) - rowRank(b));
  const labelWidth = Math.max(0, ...finalRows.map(([label]) => label.length));
  return finalRows.map(
    ([label, value]) => `${label}:${" ".repeat(labelWidth - label.length + 1)}${value}`,
  );
}

/**
 * Return the settings path for an account's plugin-maintained usage snapshot. The host maintains it
 * because the browser has no OAuth token, as in lib/accounts.js. The engine writes per-route
 * snapshots, and the composer reads the selected model's account through `settings.describe`.
 * @param {string} route
 * @returns {string[]}
 */
export function usagePath(route) {
  return ["usage", "snapshots", route];
}

/**
 * Turn a usage payload and profile into the composer snapshot. Use explicit nulls because a
 * settings merge keeps omitted keys, so omitting `plan` or `extra` would leave an old value. The
 * client treats null as absent. `resetsAt` becomes epoch milliseconds when the ISO timestamp
 * parses.
 * @param {unknown} usage - the parsed `/api/oauth/usage` payload.
 * @param {unknown} profile - the parsed `/api/oauth/profile` payload.
 * @param {number} now - the fetch's observation time (epoch ms).
 * @returns {
 *   | {
 *       observedAt: number;
 *       plan: string | null;
 *       windows: { label: string; percent: number; resetsAt?: number }[];
 *       extra: string | null;
 *     }
 *   | undefined}
 */
export function usageSnapshot(usage, profile, now) {
  if (!isPlainObject(usage)) return undefined;
  const plan = planOf(profile);
  return {
    observedAt: now,
    plan: typeof plan === "string" ? plan : null,
    windows: collectWindows(usage).map(({ label, percent, resetsAt }) => {
      const at = typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN;
      const window = { label, percent };
      if (Number.isFinite(at)) window.resetsAt = at;
      return window;
    }),
    extra: formatExtra(usage.extra_usage) ?? null,
  };
}

/**
 * Settings op that updates an account's usage snapshot, or `undefined` if nothing but `observedAt`
 * differs.
 * @param {
 *   | { observedAt: number; plan: string | null; windows: unknown[]; extra: string | null }
 *   | undefined} next
 * @param {unknown} current
 * @param {string} route
 * @returns {{ op: "set", path: string[], value: object } | undefined}
 */
export function usageOp(next, current, route) {
  if (typeof route !== "string" || route.length === 0)
    throw new Error("usageOp needs an account route");
  const stored = current !== null && typeof current === "object";
  const same =
    stored &&
    JSON.stringify([next?.plan ?? null, next?.windows ?? [], next?.extra ?? null]) ===
      JSON.stringify([current.plan ?? null, current.windows ?? [], current.extra ?? null]);
  if (same) return undefined;
  return { op: "set", path: usagePath(route), value: next };
}

/**
 * Fetch the profile payload for the snapshot's plan name, or `undefined` on failure. The snapshot
 * needs the payload, so this isn't `fetchPlan`, which returns error strings for the command. A
 * failure only drops the plan line.
 * @param {Record<string, string>} headers
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] - injectable for tests.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<unknown>}
 */
async function fetchProfilePayload(headers, { fetchImpl, signal } = {}) {
  try {
    const response = await (fetchImpl ?? fetch)(PROFILE_URL, {
      headers,
      signal: requestSignal(signal),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Background refresh for the composer indicator. Fetches each requested route at most once per
 * `minIntervalMs`, writes changed snapshots to the volatile `usage` settings section, and retries
 * temporary publish failures with backoff.
 * @param {object} deps
 * @param {object} deps.grants
 * @param {(message: string) => void} [deps.debug]
 * @param {object} [deps.settings]
 * @param {string} [deps.settingsNs]
 * @param {AbortSignal} [deps.signal]
 * @param {<T>(work: Promise<T>) => Promise<T>} [deps.track]
 * @param {number} [deps.minIntervalMs]
 * @param {number} [deps.retryBaseMs]
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {{
 *   requestRefresh: (route?: string, options?: { immediate?: boolean }) => void;
 *   clear: (route: string) => Promise<void>;
 *   dispose: () => void;
 * }}
 */
export function createUsageEngine({
  grants,
  debug = () => {},
  settings,
  settingsNs,
  signal,
  track = (work) => work,
  minIntervalMs = 30_000,
  retryBaseMs = 1_000,
  fetchImpl,
} = {}) {
  const cooldownMs = Math.max(0, minIntervalMs);
  const retryMs = Math.max(0, retryBaseMs);
  const PUBLISH_RETRY_MAX = 5;
  /**
   * @type {Map<
   *   string,
   *   {
   *     fetching: boolean;
   *     timer: ReturnType<typeof setTimeout> | null;
   *     lastFinishedAt: number;
   *     emptied: boolean;
   *     generation: number;
   *   }
   * >}
   */
  const routes = new Map();
  const stateOf = (route) => {
    let state = routes.get(route);
    if (state === undefined) {
      state = { fetching: false, timer: null, lastFinishedAt: 0, emptied: false, generation: 0 };
      routes.set(route, state);
    }
    return state;
  };

  /** Snapshot published when the route has no plan quota to show. */
  const emptySnapshot = (now) => ({ observedAt: now, plan: null, windows: [], extra: null });

  /** Read one route's stored snapshot from the host-synchronous `describe` result. */
  const storedSnapshot = (route) =>
    settings.describe().find((row) => row.ns === settingsNs)?.value?.usage?.snapshots?.[route];

  /**
   * Apply one operation, retrying while the settings service refuses post-mount writes. Never
   * rejects. Once retries run out, log the failure and stop: timer-spawned attempts have no caller
   * to catch a rejection.
   * @param {() => object | undefined} makeOp - evaluated per attempt against the then-stored value.
   * @param {number} [attempt]
   */
  const apply = (makeOp, attempt = 0) => {
    if (settings === undefined || !settingsNs) return Promise.resolve();
    return (async () => {
      try {
        const op = makeOp();
        if (op !== undefined) await settings.mutate(settingsNs, [op]);
      } catch (error) {
        if (attempt + 1 < PUBLISH_RETRY_MAX && signal?.aborted !== true) {
          const retry = setTimeout(() => apply(makeOp, attempt + 1), retryMs * (attempt + 1));
          retry.unref?.();
          return;
        }
        debug(`the usage snapshot could not be published: ${error?.message ?? String(error)}`);
      }
    })();
  };

  /**
   * Publish one snapshot unless the route moved on. `clear` advances the generation after account
   * removal or logout, and the lifecycle can abort the signal. The check runs on every retry, so a
   * clear during the mount-window retry chain prevents a stale publish.
   * @param {string} route
   * @param {object} snapshot
   * @param {number} generation - the route generation this snapshot was fetched under.
   */
  const publish = (route, snapshot, generation) =>
    apply(() =>
      signal?.aborted === true || stateOf(route).generation !== generation
        ? undefined
        : usageOp(snapshot, storedSnapshot(route), route),
    );

  async function refreshOnce(route) {
    const state = stateOf(route);
    // Capture the generation for this fetch. A `clear` after logout or account removal advances it,
    // so nothing from this run lands later.
    const generation = state.generation;
    const credential = await grants.resolve({ route, signal });
    if (state.generation !== generation) return;
    if (credential === undefined || !credential.oauth || !isOAuthToken(credential.apiKey)) {
      // No stored credential or an API key has no plan quota. Publish an empty snapshot once to
      // hide the indicator and remove stale data. The change gate skips an already-empty document.
      const hadEmpty = state.emptied;
      state.emptied = true;
      if (!hadEmpty) await publish(route, emptySnapshot(Date.now()), generation);
      return;
    }
    state.emptied = false;
    const headers = usageHeaders(credential.apiKey);
    let profile;
    let usage;
    try {
      [profile, usage] = await Promise.all([
        fetchProfilePayload(headers, { signal, fetchImpl }),
        fetchUsage(headers, { signal, fetchImpl }),
      ]);
    } catch (error) {
      // A rejected token gets one forced refresh. A successful API call proves nothing about the
      // refresh credential and never clears a stored warning. The next trigger uses the
      // replacement.
      if (error?.status === 401)
        await grants
          .refreshRejected?.({ route, rejectedAccess: credential.apiKey, signal })
          .catch(() => {});
      throw error;
    }
    const snapshot = usageSnapshot(usage, profile, Date.now());
    if (snapshot === undefined) throw new Error("Could not parse the Anthropic usage response.");
    // The route may be removed while fetches run, so never write for a removed account. `publish`
    // repeats the check on every retry.
    if (state.generation !== generation) return;
    // Keep the stored plan current because the picker heading reads it.
    if (typeof snapshot.plan === "string")
      await grants.setPlan?.(route, snapshot.plan).catch(() => {});
    await publish(route, snapshot, generation);
  }

  function run(route) {
    const state = stateOf(route);
    state.fetching = true;
    const work = refreshOnce(route)
      .catch((error) => {
        if (signal?.aborted) return;
        // A failed fetch publishes nothing. The last snapshot survives and the next trigger
        // retries.
        debug(`usage refresh failed for ${route}: ${error?.message ?? String(error)}`);
      })
      .finally(() => {
        state.fetching = false;
        state.lastFinishedAt = Date.now();
      });
    track(work);
  }

  return {
    /** Schedule one coalesced fetch for an account. Callers can trigger this at any rate. */
    requestRefresh(route, { immediate = false } = {}) {
      if (typeof route !== "string" || route.length === 0)
        throw new Error("requestRefresh needs an account route");
      const state = stateOf(route);
      if (state.fetching) return;
      if (state.timer !== null) {
        if (!immediate) return;
        // A model selection overrides the cooldown wait.
        clearTimeout(state.timer);
        state.timer = null;
      }
      const wait = immediate ? 0 : Math.max(0, cooldownMs - (Date.now() - state.lastFinishedAt));
      state.timer = setTimeout(() => {
        state.timer = null;
        run(route);
      }, wait);
      state.timer.unref?.();
    },
    /**
     * Forget a removed account's snapshot and pending refreshes. The generation bump stops
     * in-flight runs from republishing.
     */
    clear(route) {
      const state = stateOf(route);
      state.generation += 1;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.emptied = true;
      return apply(() =>
        storedSnapshot(route) === undefined ? undefined : { op: "unset", path: usagePath(route) },
      );
    },
    dispose() {
      for (const state of routes.values()) {
        if (state.timer !== null) {
          clearTimeout(state.timer);
          state.timer = null;
        }
      }
    },
  };
}
