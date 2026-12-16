/**
 * Model-catalog engine for the host. It keeps one reading per signed-in account
 * and one shared reading of the anonymous published catalog.
 *
 * Like lib/usage.js, it has route-scoped state, a TTL, single-flight fetches,
 * last-known-good readings, and serialized publishes through the injected
 * settings writer. Errors never escape, and it never blocks a model request.
 * Failed refreshes keep the last reading, while an account with no reading
 * falls back to the published catalog.
 *
 * @module @apcamargo/dsh-claude-subscription/model-catalog
 */

import {
  CATALOG_RETRY_MS,
  CATALOG_TTL_MS,
  fetchPublishedCatalog,
  fetchServedCatalog,
} from "./catalog-source.js";
import { catalogOfRoute, publishedCatalogOf } from "./accounts.js";
import { claudeCodeVersion } from "./fingerprint.js";

/** Return whether dotted `version` is numerically newer than `base`. */
function isNewerVersion(version, base) {
  const left = String(version)
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  const right = String(base)
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = Number.isFinite(left[index]) ? left[index] : 0;
    const b = Number.isFinite(right[index]) ? right[index] : 0;
    if (a !== b) return a > b;
  }
  return false;
}

/**
 * @param {object} deps
 * @param {object} deps.config - the live plugin config (volatile reads).
 * @param {object} deps.grants - the grant manager.
 * @param {(path: string[], value: unknown) => Promise<void>} deps.publish - one change-gated settings write.
 * @param {(path: string[]) => Promise<void>} deps.unset - one settings unset.
 * @param {(route: string) => boolean} deps.isLive - whether the route is live.
 * @param {(message: string) => void} deps.debug
 * @param {AbortSignal} [deps.signal]
 * @param {(work: Promise<unknown>) => Promise<unknown>} [deps.track]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {() => number} [deps.now]
 */
export function createModelCatalog({
  config,
  grants,
  publish,
  unset,
  isLive,
  debug,
  signal,
  track = (work) => work,
  fetchImpl,
  now = Date.now,
}) {
  const routes = new Map();
  const published = {
    timer: null,
    fetching: false,
    attempt: 0,
    nextAt: 0,
    checkedAt: 0,
    generation: 0,
  };
  let disposed = false;

  const stateOf = (route) => {
    let state = routes.get(route);
    if (state === undefined) {
      state = { timer: null, fetching: false, attempt: 0, nextAt: 0, checkedAt: 0, generation: 0 };
      routes.set(route, state);
    }
    return state;
  };

  const fresh = (snapshot, state) =>
    Number.isFinite(snapshot?.fetchedAt) &&
    now() - Math.max(snapshot.fetchedAt, state.checkedAt) < CATALOG_TTL_MS;

  const retryDelay = (attempt) => CATALOG_RETRY_MS[Math.min(attempt, CATALOG_RETRY_MS.length - 1)];

  const schedule = (state, work, delay = 0) => {
    if (state.timer !== null) return;
    const expected = state.generation;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (disposed || state.generation !== expected) return;
      void track(work());
    }, delay);
    state.timer.unref?.();
  };

  async function refreshRoute(route) {
    const state = stateOf(route);
    if (state.fetching || disposed || !isLive(route)) return;
    state.fetching = true;
    const generation = state.generation;
    try {
      const credential = await grants.resolve({ route, signal });
      if (generation !== state.generation || disposed) return;
      if (credential === undefined || !credential.oauth) return;
      const previous = catalogOfRoute(config, route);
      const answer = await fetchServedCatalog(credential, {
        fetchImpl,
        signal,
        etag: typeof previous?.etag === "string" ? previous.etag : undefined,
      });
      if (generation !== state.generation || disposed || !isLive(route)) return;
      state.attempt = 0;
      state.nextAt = 0;
      state.checkedAt = now();
      if (answer.status === "not-modified") return;
      const newer = answer.models.filter(
        (model) =>
          typeof model.minVersion === "string" &&
          isNewerVersion(model.minVersion, claudeCodeVersion),
      );
      if (newer.length > 0) {
        // This is advisory. Hiding these models could drop one the account
        // already uses. The minimum Claude Code version comes from the Claude
        // Code build, not a plugin contract.
        debug(
          `${newer.length} model(s) in ${route}'s catalog ask for claude-code > ${claudeCodeVersion}: ${newer
            .map((model) => model.id)
            .join(", ")}`,
        );
      }
      await publish(["catalog", "accounts", route], {
        fetchedAt: now(),
        etag: answer.etag ?? null,
        models: answer.models,
      });
    } catch (error) {
      if (generation !== state.generation || disposed) return;
      state.attempt += 1;
      state.nextAt = now() + retryDelay(state.attempt - 1);
      debug(`model catalog refresh failed for ${route}: ${error?.message ?? String(error)}`);
    } finally {
      if (generation === state.generation) state.fetching = false;
    }
  }

  async function refreshPublished() {
    if (published.fetching || disposed) return;
    if (fresh(publishedCatalogOf(config), published)) return;
    if (published.nextAt > now()) return;
    published.fetching = true;
    const generation = published.generation;
    try {
      const previous = publishedCatalogOf(config);
      const answer = await fetchPublishedCatalog({
        fetchImpl,
        signal,
        etag: typeof previous?.etag === "string" ? previous.etag : undefined,
      });
      if (generation !== published.generation || disposed) return;
      published.attempt = 0;
      published.nextAt = 0;
      published.checkedAt = now();
      if (answer.status === "not-modified") return;
      await publish(["catalog", "published"], {
        fetchedAt: now(),
        version: answer.version ?? null,
        expiresAt: answer.expiresAt ?? null,
        etag: answer.etag ?? null,
        models: answer.models,
      });
    } catch (error) {
      if (generation !== published.generation || disposed) return;
      published.attempt += 1;
      published.nextAt = now() + retryDelay(published.attempt - 1);
      debug(`published model catalog refresh failed: ${error?.message ?? String(error)}`);
    } finally {
      if (generation === published.generation) published.fetching = false;
    }
  }

  return {
    /**
     * Queue an account refresh. Unless `immediate` is set, the TTL and backoff
     * gate it. Runs are single-flight, and a zero-delay timer lets bursts share
     * one fetch.
     */
    requestRefresh(route, { immediate = false } = {}) {
      if (disposed || typeof route !== "string" || route.length === 0) return;
      const state = stateOf(route);
      if (state.fetching) return;
      if (!immediate && fresh(catalogOfRoute(config, route), state)) return;
      if (!immediate && state.nextAt > now()) return;
      if (immediate) state.nextAt = 0;
      schedule(state, () => refreshRoute(route));
    },
    requestPublished({ immediate = false } = {}) {
      if (disposed) return;
      if (!immediate && fresh(publishedCatalogOf(config), published)) return;
      if (!immediate && published.nextAt > now()) return;
      if (immediate) published.nextAt = 0;
      schedule(published, () => refreshPublished());
    },
    /**
     * Clear an account's reading after removal. Advancing the generation
     * invalidates queued and in-flight runs, so they cannot republish the route.
     */
    clear(route) {
      const state = stateOf(route);
      state.generation += 1;
      state.fetching = false;
      state.nextAt = 0;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      return unset(["catalog", "accounts", route]).finally(() => {
        if (routes.get(route) === state) routes.delete(route);
      });
    },
    dispose() {
      disposed = true;
      published.generation += 1;
      if (published.timer !== null) {
        clearTimeout(published.timer);
        published.timer = null;
      }
      for (const state of routes.values()) {
        state.generation += 1;
        if (state.timer !== null) {
          clearTimeout(state.timer);
          state.timer = null;
        }
      }
    },
  };
}
