/**
 * Credential storage and refresh for Claude subscription accounts.
 *
 * Each signed-in account has a `grant` keyed `claude-subscription/<route>`. The
 * route id is the credential id, `claude-subscription-<12 hex>`, from a hash of
 * the account identity. Plain `api-key` records use the non-subscription path.
 *
 * Refresh runs under the store lock and replaces a record only if its version
 * still matches. A per-record single-flight guard shares one request among
 * concurrent streams.
 *
 * @module @apcamargo/dsh-claude-subscription/credentials
 */

import nodeCrypto from "node:crypto";
import { credentialKey, credentialKeyId, credentialKeyScope } from "@deepseek-ai/dsh-credentials";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { ACCOUNT_ROUTE_PREFIX, isAccountRoute } from "./client-models.js";
import {
  ACCOUNT_TOKEN_INVALID_CODE,
  signInExpiredMessage,
} from "./auth-errors.js";

const SCOPE = "claude-subscription";

// lib/client-models.js owns the route prefix and pattern because the browser
// bundle cannot import this module. The host imports only the predicate here.
export { isAccountRoute };

/** Scratch record for login. The authorization seam needs one flow on one key
 * with a commit observed there before the account route exists. Account lists
 * skip it. */
const STAGING_KEY = credentialKey(SCOPE, "login-staging");

/** Refresh tokens this close to expiry even while they still work. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

/**
 * The only OAuth error proving a refresh credential cannot be used. HTTP status
 * alone also covers client, request, and policy errors a new sign-in cannot fix.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRefreshCredentialRefusal(error) {
  return error?.oauthError === "invalid_grant";
}

/**
 * @typedef {object} GrantPayload
 * @property {string} access - the OAuth access token (`sk-ant-oat...`).
 * @property {string} refresh
 * @property {number} expires - epoch ms, already skew-adjusted.
 * @property {string} [accountId]
 * @property {string} [email]
 * @property {string} [orgId]
 * @property {string} [orgName]
 * @property {string} [plan] - plan display name ("Pro", "Max", "Ultra"), best effort.
 * @property {number} [addedAt] - epoch ms of first sign-in. Orders accounts.
 * @property {string} [generation] - opaque local credential-material revision.
 * @property {number} [reauthRequiredAt] - epoch ms when the refresh credential was proved invalid.
 */

/**
 * @typedef {object} AccountIdentity
 * @property {string} [accountId]
 * @property {string} [orgId]
 * @property {string} [email] - lowercased.
 */

/**
 * @typedef {object} AccountEntry
 * @property {string} route
 * @property {string} key
 * @property {"grant" | "api-key" | "invalid"} kind
 * @property {boolean} oauth
 * @property {string} [email]
 * @property {string} [orgName]
 * @property {string} [plan]
 * @property {string} [orgId]
 * @property {string} [accountId]
 * @property {number} [addedAt]
 * @property {number} [expires]
 * @property {boolean} [expired]
 * @property {boolean} needsReauth
 * @property {AccountIdentity} identity
 */

/** Return the credential key for one account route. @param {string} route */
export function keyOf(route) {
  if (typeof route !== "string" || route.length === 0) throw new Error("a route id is required");
  return credentialKey(SCOPE, route);
}

/** Return the account route in a credential key, or `undefined` for another scope,
 * the staging record, or a hand-added id.
 * @param {string} key @returns {string | undefined} */
export function routeOf(key) {
  if (typeof key !== "string" || credentialKeyScope(key) !== SCOPE) return undefined;
  const id = credentialKeyId(key);
  return isAccountRoute(id) ? id : undefined;
}

/**
 * Convert a stored record into the credential used for a request.
 * @param {object | undefined} record
 * @returns {{ oauth: boolean, apiKey?: string, grant?: GrantPayload } | undefined}
 */
export function readStoredCredential(record) {
  if (record === undefined) return undefined;
  if (record.kind === "api-key") {
    const key = record.key ?? record.env?.key;
    return typeof key === "string" && key.length > 0 ? { oauth: false, apiKey: key } : undefined;
  }
  if (record.kind === "grant" && typeof record.payload === "object" && record.payload !== null) {
    const grant = record.payload;
    if (typeof grant.access !== "string" || grant.access.length === 0) return undefined;
    return { oauth: true, grant };
  }
  return undefined;
}

/** Whether a grant needs a refresh before use. @param {GrantPayload} grant @returns {boolean} */
function needsRefresh(grant) {
  return (
    typeof grant.refresh !== "string" ||
    grant.refresh.length === 0 ||
    grant.expires - Date.now() < EXPIRY_SKEW_MS
  );
}

/**
 * Return the grant's credential-material revision. New grants have an explicit
 * generation, and legacy records use a stable fingerprint.
 * @param {GrantPayload} grant
 * @returns {string}
 */
function credentialVersion(grant) {
  return typeof grant?.generation === "string" && grant.generation.length > 0
    ? `g:${grant.generation}`
    : `m:${JSON.stringify([grant?.access, grant?.refresh, grant?.expires])}`;
}

/** @param {GrantPayload} grant */
function hasReauthMarker(grant) {
  return Number.isFinite(grant?.reauthRequiredAt);
}

/**
 * Give fresh material a new revision, or a stale refusal could overwrite this
 * successful grant.
 * @param {GrantPayload} grant
 * @returns {GrantPayload}
 */
function withFreshGeneration(grant) {
  return { ...grant, generation: nodeCrypto.randomUUID() };
}

/** Build the error shown when a credential needs a new sign-in. */
function signInRequired(email) {
  return new LlmError(signInExpiredMessage(email), ACCOUNT_TOKEN_INVALID_CODE);
}

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Build a comparable identity from a grant or bare object. Email is lowercased
 * because it is the fallback key without an account id.
 * @param {{ accountId?: unknown, orgId?: unknown, email?: unknown } | undefined} source
 * @returns {AccountIdentity}
 */
export function identityOf(source) {
  const email = text(source?.email);
  return {
    accountId: text(source?.accountId),
    orgId: text(source?.orgId),
    email: email?.toLowerCase(),
  };
}

/** Whether two identities name the same account. Compare account ids when both
 * have one, otherwise emails. A personal plan and a Team seat can share both but
 * belong to different login-recorded orgs, so different orgs mean different accounts.
 * If either org id is missing, the person fields decide.
 * @param {AccountIdentity} a
 * @param {AccountIdentity} b
 * @returns {boolean}
 */
export function sameAccount(a, b) {
  if (a.accountId && b.accountId) {
    if (a.accountId !== b.accountId) return false;
  } else if (!a.email || !b.email || a.email !== b.email) {
    return false;
  }
  return !a.orgId || !b.orgId || a.orgId === b.orgId;
}

/**
 * Strict check for replacing a saved account. Reconnect uses it, never email. Both
 * account and organization ids must be present and equal.
 */
function sameSeat(a, b) {
  return (
    typeof a?.accountId === "string" &&
    a.accountId.length > 0 &&
    a.accountId === b?.accountId &&
    typeof a.orgId === "string" &&
    a.orgId.length > 0 &&
    a.orgId === b?.orgId
  );
}

/** Build a deterministic route from the first 12 hex digits of the identity's
 * SHA-256 hash. The fixed width has no collision handling, so persisted
 * `provider/model` sessions keep stable routes.
 * @param {AccountIdentity} identity - must carry an account id or an email.
 * @returns {string}
 */
export function hashRoute(identity) {
  const basis = identity.accountId ? `id:${identity.accountId}` : `email:${identity.email}`;
  const digest = nodeCrypto
    .createHash("sha256")
    .update(`${basis}|${identity.orgId ?? ""}`)
    .digest("hex");
  return `${ACCOUNT_ROUTE_PREFIX}-${digest.slice(0, 12)}`;
}

/** Pick the route for a newly signed-in account. Pure.
 *
 * A matching account refreshes in place. Others get an identity-hash route when
 * they have an account id or email, otherwise a random route. A removed account
 * has no route and gets a new one on sign-in.
 * @param {object} input
 * @param {AccountIdentity} input.identity - the new grant's identity.
 * @param {{ route: string, identity: AccountIdentity }[]} input.accounts - the stored records.
 * @returns {{ route: string, outcome: "refreshed" | "created" }}
 */
export function allocateRoute({ identity, accounts }) {
  const existing = accounts.find((account) => sameAccount(account.identity, identity));
  if (existing !== undefined) return { route: existing.route, outcome: "refreshed" };

  if (identity.accountId === undefined && identity.email === undefined) {
    return {
      route: `${ACCOUNT_ROUTE_PREFIX}-${nodeCrypto.randomBytes(6).toString("hex")}`,
      outcome: "created",
    };
  }
  return { route: hashRoute(identity), outcome: "created" };
}

/**
 * Create the grant manager.
 * @param {object} deps
 * @param {object} deps.ctx - host context. `ctx.get("credentials")` resolves the store.
 * @param {(message: string) => void} [deps.debug]
 * @param {(grant: GrantPayload) => Promise<GrantPayload>} deps.refresh - runs the network refresh.
 * @param {(route: string, needsReauth: boolean) => void} [deps.onReauthChange] - runs when an account starts
 *   or stops needing sign-in, so the host can update its cards.
 * @returns {object} manager with `listAccounts`, `describe`, `resolve`,
 *   `deleteCredential`, `adopt`, ….
 */
export function createGrantManager({ ctx, debug = () => {}, refresh, onReauthChange = () => {} }) {
  /** @type {Map<string, Promise<{ oauth: boolean, apiKey: string } | undefined>>} one in-flight refresh per record */
  const refreshing = new Map();
  /** One forced-refresh promise per route. */
  const forcing = new Map();
  /** Queues credential-changing work per route, forced or ordinary. */
  const refreshQueues = new Map();
  /** Last observed sign-in status for synchronous callers. The stored marker wins. */
  const authKnown = new Map();
  /** Local warning when the durable marker could not be written. */
  const volatileReauth = new Map();
  /** Adoptions run one at a time because allocation reads the record set before extending it. */
  let adoptChain = Promise.resolve();

  const store = () => ctx.get("credentials");

  /** Remember observed status for synchronous callers and notify the host. */
  function noteReauth(route, needs) {
    if (authKnown.get(route) === needs) return;
    authKnown.set(route, needs);
    try {
      onReauthChange(route, needs);
    } catch (error) {
      debug(`reauth listener failed: ${error?.message ?? String(error)}`);
    }
  }

  /** Read sign-in status from the stored grant, falling back to the local warning
   * for the same credential version if the durable marker could not be written. */
  function authFromRecord(route, grant) {
    const fallback = volatileReauth.get(route) === credentialVersion(grant);
    if (!fallback) volatileReauth.delete(route);
    const needs = hasReauthMarker(grant) || fallback;
    noteReauth(route, needs);
    return needs;
  }

  /** Queue work that replaces credential material for one route. */
  function serializedRefresh(route, task) {
    const previous = refreshQueues.get(route);
    const run = previous === undefined ? task() : previous.catch(() => {}).then(task);
    const tail = run.catch(() => {}).finally(() => {
      if (refreshQueues.get(route) === tail) refreshQueues.delete(route);
    });
    refreshQueues.set(route, tail);
    return run;
  }

  /** @returns {Promise<object | undefined>} the raw stored record. */
  async function readRecord(route) {
    return store()?.readRecord(keyOf(route));
  }

  /** Return every account in sign-in order (`addedAt`, then route). Unreadable
   * records stay listed as `invalid` and need a fresh sign-in.
   * @returns {Promise<AccountEntry[]>} */
  async function listAccounts() {
    const credentials = store();
    if (credentials === undefined) return [];
    const entries = [];
    for (const { key } of await credentials.listRecords()) {
      const route = routeOf(key);
      if (route === undefined) continue;
      const resolved = readStoredCredential(await credentials.readRecord(key));
      if (resolved === undefined) {
        noteReauth(route, true);
        entries.push({
          route,
          key,
          kind: "invalid",
          oauth: false,
          needsReauth: true,
          identity: {},
        });
      } else if (!resolved.oauth) {
        volatileReauth.delete(route);
        noteReauth(route, false);
        entries.push({
          route,
          key,
          kind: "api-key",
          oauth: false,
          needsReauth: false,
          identity: {},
        });
      } else {
        const grant = resolved.grant;
        const needsReauth = authFromRecord(route, grant);
        entries.push({
          route,
          key,
          kind: "grant",
          oauth: true,
          email: text(grant.email),
          orgName: text(grant.orgName),
          plan: text(grant.plan),
          orgId: text(grant.orgId),
          accountId: text(grant.accountId),
          addedAt: Number.isFinite(grant.addedAt) ? grant.addedAt : undefined,
          expires: grant.expires,
          expired: needsRefresh(grant),
          needsReauth,
          identity: identityOf(grant),
        });
      }
    }
    return entries.sort(
      (a, b) =>
        (a.addedAt ?? 0) - (b.addedAt ?? 0) || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0),
    );
  }

  async function describe(route) {
    const record = await readRecord(route);
    const resolved = readStoredCredential(record);
    if (resolved === undefined) return { configured: false, route };
    if (!resolved.oauth) return { configured: true, oauth: false, route };
    const grant = resolved.grant;
    const needsReauth = authFromRecord(route, grant);
    return {
      configured: true,
      oauth: true,
      route,
      email: grant.email,
      orgName: grant.orgName,
      plan: text(grant.plan),
      orgId: grant.orgId,
      accountId: grant.accountId,
      expires: grant.expires,
      expired: needsRefresh(grant),
      needsReauth,
    };
  }

  /**
   * Mark an observed grant's refresh credential as refused. The store's exclusive
   * mutation makes the comparison atomic, so a concurrent rotation, sign-in,
   * API-key switch, or logout wins.
   * @param {string} route
   * @param {GrantPayload} observedGrant
   * @returns {Promise<{ marked: boolean, changed: boolean, persisted: boolean }>}
   */
  async function markAuthRequired(route, observedGrant) {
    const version = credentialVersion(observedGrant);
    const credentials = store();
    if (credentials === undefined) {
      volatileReauth.set(route, version);
      noteReauth(route, true);
      return { marked: true, changed: false, persisted: false };
    }
    try {
      await credentials.modifyRecord(keyOf(route), (current) => {
        const resolved = readStoredCredential(current);
        if (resolved === undefined || !resolved.oauth) return undefined;
        if (credentialVersion(resolved.grant) !== version) return undefined;
        if (hasReauthMarker(resolved.grant)) return undefined;
        return {
          kind: "grant",
          payload: jsonImage({ ...resolved.grant, reauthRequiredAt: Date.now() }),
        };
      });
      const current = readStoredCredential(await readRecord(route));
      if (current?.oauth && credentialVersion(current.grant) === version) {
        volatileReauth.delete(route);
        noteReauth(route, true);
        return { marked: true, changed: false, persisted: hasReauthMarker(current.grant) };
      }
      if (current?.oauth) {
        // Another writer replaced the grant during the refusal.
        authFromRecord(route, current.grant);
        return { marked: false, changed: true, persisted: true };
      }
      volatileReauth.delete(route);
      noteReauth(route, false);
      return { marked: false, changed: true, persisted: true };
    } catch (error) {
      debug(`reauth marker could not be written for ${route}: ${error?.message ?? String(error)}`);
      volatileReauth.set(route, version);
      noteReauth(route, true);
      return { marked: true, changed: false, persisted: false };
    }
  }

  /** Turn a proved token refusal into a retry or an actionable error. */
  async function refusedRefresh(route, grant, error, attempt) {
    const outcome = await markAuthRequired(route, grant);
    debug(
      `grant refresh refused for ${grant.email ?? route}: ${error?.message ?? String(error)}`,
    );
    if (outcome.changed && attempt === 0) return "retry";
    throw new LlmError(signInExpiredMessage(grant.email), ACCOUNT_TOKEN_INVALID_CODE, {
      cause: error,
      status: error?.status,
    });
  }

  /** Replace a grant and serve whichever credential the store holds afterward. */
  async function commitRefresh(route, record, next) {
    const stored = await commit(withFreshGeneration(next), record, route);
    const usable = readStoredCredential(stored);
    if (usable !== undefined) {
      if (usable.oauth) {
        volatileReauth.delete(route);
        authFromRecord(route, usable.grant);
      } else {
        noteReauth(route, false);
      }
      debug("grant refreshed");
      return usable.oauth
        ? { oauth: true, apiKey: usable.grant.access }
        : { oauth: false, apiKey: usable.apiKey };
    }
    // The record changed mid-refresh (for example, logout), so the write was
    // declined. Serve the fresh token without reviving the record.
    debug("grant refreshed; the stored record moved on, serving the fresh token without committing");
    noteReauth(route, false);
    return { oauth: true, apiKey: next.access };
  }

  /** Resolve a request credential for one account, refreshing a stale grant first.
   * Intentionally not async: callers need the real single-flight promise for the
   * orphan guard. An async wrapper would return a new promise and leave the inner
   * rejection unobserved.
   * @param {object} [options]
   * @param {string} options.route - the account's route.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ oauth: boolean, apiKey: string } | undefined>}
   */
  function resolve({ route, signal } = {}) {
    try {
      signal?.throwIfAborted();
    } catch (error) {
      return Promise.reject(error);
    }
    const key = keyOf(route);
    const inFlight = refreshing.get(key);
    if (inFlight !== undefined) return inFlight;
    const work = serializedRefresh(route, async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const record = await readRecord(route);
        const resolved = readStoredCredential(record);
        if (resolved === undefined) return undefined;
        if (!resolved.oauth) return { oauth: false, apiKey: resolved.apiKey };
        const grant = resolved.grant;
        if (authFromRecord(route, grant)) throw signInRequired(grant.email);
        if (!needsRefresh(grant)) return { oauth: true, apiKey: grant.access };
        let next;
        try {
          next = await refresh(grant);
        } catch (error) {
          if (!isRefreshCredentialRefusal(error)) throw error;
          if ((await refusedRefresh(route, grant, error, attempt)) === "retry") continue;
        }
        return commitRefresh(route, record, next);
      }
      return undefined;
    }).finally(() => {
      refreshing.delete(key);
    });
    refreshing.set(key, work);
    // Keep a dropped reference from becoming an unhandled rejection. Awaiters
    // still receive the error through `work`.
    work.catch(() => {});
    return work;
  }

  /**
   * After an API request rejects a token, force one refresh unless another writer
   * already replaced the material. Do not join an ordinary resolve: it could return
   * the same token.
   * @param {{ route: string, rejectedAccess: string, signal?: AbortSignal }} options
   */
  function refreshRejected({ route, rejectedAccess, signal } = {}) {
    try {
      signal?.throwIfAborted();
    } catch (error) {
      return Promise.reject(error);
    }
    const existing = forcing.get(route);
    if (existing !== undefined) return existing;
    const work = serializedRefresh(route, async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const record = await readRecord(route);
        const resolved = readStoredCredential(record);
        if (resolved === undefined) return undefined;
        if (!resolved.oauth) return { oauth: false, apiKey: resolved.apiKey };
        const grant = resolved.grant;
        if (authFromRecord(route, grant)) throw signInRequired(grant.email);
        if (grant.access !== rejectedAccess && !needsRefresh(grant))
          return { oauth: true, apiKey: grant.access };
        let next;
        try {
          next = await refresh(grant);
        } catch (error) {
          if (!isRefreshCredentialRefusal(error)) throw error;
          if ((await refusedRefresh(route, grant, error, attempt)) === "retry") continue;
        }
        return commitRefresh(route, record, next);
      }
      return undefined;
    }).finally(() => forcing.delete(route));
    forcing.set(route, work);
    work.catch(() => {});
    return work;
  }

  /** Store a grant or API key as an account credential. Read the current record,
   * replace it only when safe, and let a concurrent rotation or logout win.
   * @param {GrantPayload | { key: string }} value
   * @param {object | undefined} [observed] - the raw record used for the decision.
   *   The write fails if the stored record no longer matches.
   * @param {string} route - the account.
   * @returns {Promise<object | undefined>} stored record after the write, or the
   *   current record when declined.
   */
  async function commit(value, observed, route) {
    let record;
    if ("key" in value) record = { kind: "api-key", key: value.key };
    else {
      const previous = observed?.kind === "grant" ? observed.payload : undefined;
      const materialChanged =
        previous === undefined ||
        previous.access !== value.access ||
        previous.refresh !== value.refresh ||
        previous.expires !== value.expires;
      const generation =
        !materialChanged &&
        typeof value.generation === "string" &&
        value.generation === previous?.generation
          ? value.generation
          : typeof value.generation === "string" &&
              value.generation !== previous?.generation
            ? value.generation
            : nodeCrypto.randomUUID();
      record = { kind: "grant", payload: jsonImage({ ...value, generation }) };
    }
    return writableStore().modifyRecord(keyOf(route), (current) =>
      isSafeToReplace(current, observed) ? record : undefined,
    );
  }

  /** Whether the observed record may replace the stored one. A cross-process store
   * re-parses records from disk, so compare values, not object identity.
   * @param {object | undefined} current - what the store holds now.
   * @param {object | undefined} observed - what this decision was based on.
   * @returns {boolean}
   */
  function isSafeToReplace(current, observed) {
    if (observed === undefined) return current === undefined;
    if (current === undefined) return false; // A concurrent delete (logout) wins.
    if (current.kind !== observed.kind) return false;
    if (current.kind === "grant")
      return (
        readStoredCredential(current)?.oauth === true &&
        readStoredCredential(observed)?.oauth === true &&
        credentialVersion(current.payload) === credentialVersion(observed.payload)
      );
    return true;
  }

  /** Delete an account's stored credential. An absent record is a no-op. Failures
   * propagate, so a failed logout cannot look like success. */
  async function deleteCredential(route) {
    const credentials = store();
    if (credentials === undefined) return;
    await credentials.deleteRecord(keyOf(route));
    volatileReauth.delete(route);
    noteReauth(route, false);
  }

  /** Save a plan. Skip an unchanged plan, and decline the write if the record
   * changed, as with a refresh commit.
   * @param {string} route
   * @param {string} plan
   * @returns {Promise<boolean>} whether the record changed.
   */
  async function setPlan(route, plan) {
    if (typeof plan !== "string" || plan.length === 0) return false;
    const record = await readRecord(route);
    const resolved = readStoredCredential(record);
    if (resolved === undefined || !resolved.oauth || resolved.grant.plan === plan) return false;
    const stored = await commit({ ...resolved.grant, plan }, record, route);
    return readStoredCredential(stored)?.grant?.plan === plan;
  }

  /** Capture the exact record that a targeted reconnect may replace. */
  async function reconnectTarget(route) {
    const resolved = readStoredCredential(await readRecord(route));
    if (resolved === undefined || !resolved.oauth) {
      throw Object.assign(new Error("The account to reconnect no longer exists."), {
        code: "ACCOUNT_TARGET_MISSING",
      });
    }
    const identity = identityOf(resolved.grant);
    if (!identity.accountId || !identity.orgId) {
      throw Object.assign(
        new Error("This account does not have captured account and organization identifiers."),
        { code: "ACCOUNT_IDENTITY_UNPROVEN" },
      );
    }
    return { route, identity, generation: credentialVersion(resolved.grant) };
  }

  /** Store a sign-in on the route {@link allocateRoute} chooses. A targeted
   * reconnect replaces only its captured record. It cannot create an account or
   * match by email, and fails if another writer changed the record during OAuth.
   * @param {GrantPayload} grant
   * @param {{ expected?: { route: string, identity: AccountIdentity, generation: string } }} [options]
   * @returns {Promise<{ route: string, outcome: "refreshed" | "created", identity: AccountIdentity, previous?: AccountEntry }>}
   */
  function adopt(grant, { expected } = {}) {
    const run = adoptChain.then(async () => {
      const identity = identityOf(grant);
      let accounts = [];
      let route;
      let outcome;
      let previous;
      if (expected !== undefined) {
        if (!sameSeat(identity, expected.identity)) {
          throw Object.assign(
            new Error("The browser authorized a different Claude account or organization."),
            { code: "ACCOUNT_TARGET_MISMATCH" },
          );
        }
        accounts = await listAccounts();
        previous = accounts.find((account) => account.route === expected.route);
        if (previous === undefined || previous.kind !== "grant") {
          throw Object.assign(new Error("The account to reconnect no longer exists."), {
            code: "ACCOUNT_TARGET_MISSING",
          });
        }
        route = expected.route;
        outcome = "refreshed";
      } else {
        accounts = await listAccounts();
        ({ route, outcome } = allocateRoute({ identity, accounts }));
        previous = accounts.find((account) => account.route === route);
      }
      // Re-sign-in keeps the account's list position. Only a new account gets a new stamp.
      const addedAt =
        previous !== undefined
          ? previous.addedAt
          : Number.isFinite(grant.addedAt)
            ? grant.addedAt
            : Date.now();
      const payload = jsonImage({
        ...withFreshGeneration(grant),
        addedAt,
        plan: grant.plan ?? previous?.plan,
        reauthRequiredAt: undefined,
      });
      let accepted = false;
      if (expected !== undefined) {
        const stored = await writableStore().modifyRecord(keyOf(route), (current) => {
          const resolved = readStoredCredential(current);
          if (resolved === undefined || !resolved.oauth) return undefined;
          if (credentialVersion(resolved.grant) !== expected.generation) return undefined;
          if (!sameSeat(identityOf(resolved.grant), expected.identity)) return undefined;
          if (!sameSeat(identity, identityOf(resolved.grant))) return undefined;
          accepted = true;
          return { kind: "grant", payload };
        });
        if (!accepted) {
          throw Object.assign(
            new Error("The saved Claude account changed while signing in; nothing was replaced."),
            { code: "ACCOUNT_TARGET_CHANGED" },
          );
        }
        void stored;
      } else {
        await writableStore().modifyRecord(keyOf(route), () => ({ kind: "grant", payload }));
      }
      volatileReauth.delete(route);
      noteReauth(route, false);
      return { route, outcome, identity, previous };
    });
    adoptChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Return the credential service, or throw an error naming what is missing. */
  function writableStore() {
    const credentials = store();
    if (credentials === undefined) {
      throw new Error(
        "claude-subscription: this composition mounts no credentials service, so there is nowhere to store the sign-in credential; mount one (dsh-credentials-local) to sign in",
      );
    }
    return credentials;
  }

  return {
    stagingKey: STAGING_KEY,
    hasStore: () => store() !== undefined,
    listAccounts,
    describe,
    resolve,
    refreshRejected,
    deleteCredential,
    reconnectTarget,
    adopt,
    setPlan,
    /** Delete the login staging record. A no-op when absent. */
    async deleteStaging() {
      await store()?.deleteRecord(STAGING_KEY);
    },
  };
}

/** Return a JSON image of a grant payload, dropping explicit undefined members as
 * JSON.stringify does for the store's strict validator.
 * @param {GrantPayload} value
 * @returns {GrantPayload}
 */
export function jsonImage(value) {
  if (Array.isArray(value))
    return value.map((entry) => (entry === undefined ? null : jsonImage(entry)));
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const image = {};
    for (const [key, member] of Object.entries(value))
      if (member !== undefined) image[key] = jsonImage(member);
    return image;
  }
  return value;
}
