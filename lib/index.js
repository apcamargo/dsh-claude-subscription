/**
 * DSH plugin for an Anthropic provider authenticated with Claude subscriptions
 * through OAuth. Each signed-in account gets `claude-subscription-<hash>/<model>`,
 * and the selected model's route picks the serving account. There is no
 * active-account setting or route without an account. The wire matches Claude
 * Code and Cowork fingerprints byte for byte so Anthropic accepts the credential
 * (see lib/fingerprint.js). The built-in `anthropic` route is untouched.
 *
 * @module @apcamargo/dsh-claude-subscription
 */

import Schema from "@deepseek-ai/schemastery";
import {
  buildMirror,
  buildRouteTable,
  catalogOfRoute,
  jsonEqual,
  liveValue,
  publishedCatalogOf,
} from "./accounts.js";
import { createAdapter, DEFAULT_BASE_URL } from "./adapter.js";
import { DEFAULT_INPUT, availableCatalog, discoveryModels } from "./catalog.js";
import { createGrantManager, isAccountRoute, jsonImage, routeOf } from "./credentials.js";
import {
  CATALOG_PREFIX,
  CATALOG_REFRESH_SUFFIX,
  SETTINGS_NS,
  setQuotaMarkerOp,
} from "./client-models.js";
import { registerCommands } from "./commands.js";
import { login as runLogin, refreshGrant } from "./oauth.js";
import { fetchPlanName } from "./plan.js";
import { createModelCatalog } from "./model-catalog.js";
import { createUsageEngine } from "./usage.js";

const name = "claude-subscription";

/** Adapter registry, credentials, authorization seam, commands, and questions.
 * The seam serves the login flow and `/claude-login` and gates the mount. */
const inject = ["llm", "credentials", "authorization", "commands", "userQuestions"];

const modelEntry = Schema.object({
  id: Schema.string()
    .required()
    .description("Model id sent on the wire, e.g. claude-opus-5-5."),
  name: Schema.string().description(
    "Display name in the picker. Defaults to the catalog name, or the id.",
  ),
  contextWindow: Schema.number()
    .step(1)
    .min(1)
    .description("Context window in tokens. Defaults to catalog capacity."),
  maxTokens: Schema.number()
    .step(1)
    .min(1)
    .description("Output-token ceiling. Defaults to catalog capacity."),
  input: Schema.array(Schema.union(["text", "image"])).description(
    `Request input modalities. Defaults to ${DEFAULT_INPUT.join(" + ")}.`,
  ),
});

/** Plugin configuration. @typedef {object} Config */

export const Config = Schema.object({
  // Separate host and user fields so writes cannot overwrite each other. `mirror`
  // is host-derived display state, `models` belongs to the user. Both persist in
  // the profile patch and are parsed at mount, where an error is fatal. A rejected
  // volatile update is only logged. The changing mirror uses `Schema.any()`, and
  // `models` reuses the typed rows the card normalizes.
  accounts: Schema.object({
    mirror: Schema.any(),
    models: Schema.dict(Schema.array(modelEntry)),
  })
    .volatile()
    .description(
      "Per-account state. The plugin maintains the display mirror, and `models` holds each account's editable model list.",
    ),
  // Per-account usage snapshots from lib/usage.js live in a volatile section. The
  // field uses `Schema.any()` because persisted patches are parsed at mount, where
  // an error is fatal. A stricter schema could stop the plugin loading. The host
  // maintains snapshots and the client checks their shape.
  usage: Schema.object({
    snapshots: Schema.any(),
    // Account and time of the last quota failure. The browser reads and clears it
    // when it shows the modal. Keep it in the schema so settings does not drop it.
    lastQuotaFailure: Schema.any(),
  })
    .volatile()
    .description(
      "Latest usage snapshots for the composer indicator, keyed by account route. The plugin maintains them, so avoid hand editing.",
    ),
  // Catalog readings, one per account route plus a shared published fallback. They
  // stay out of `accounts` so writers cannot overwrite each other. This uses
  // `Schema.any()` for the same mount-parse reason as `usage`.
  catalog: Schema.object({
    published: Schema.any(),
    accounts: Schema.any(),
  })
    .volatile()
    .description(
      "Cached Claude model catalogs by route: the shared published reading and each account's selector reading. The plugin maintains them, so avoid hand editing.",
    ),
  catalogRefresh: Schema.boolean()
    .default(true)
    .description(
      "Fetch the account and published model catalogs, cached for 24 h. Disable this to stop network reads. Cached readings remain usable.",
    ),
  debug: Schema.boolean()
    .default(false)
    .description(
      "Log resolved request facts (never credentials) and credential refreshes.",
    ),
  extraBetas: Schema.array(Schema.string())
    .default([])
    .description(
      "Extra `anthropic-beta` values appended to each request's beta header. They extend the OAuth Cowork profile or the empty API-key base. Use only for experiments with live credentials.",
    ),
  cacheTtl: Schema.union(["auto", "5m", "1h"])
    .default("auto")
    .description(
      'Prompt-cache lifetime. "auto" uses 1h on OAuth subscriptions and 5m on API keys. A 1h write costs more, so use "5m" for dense sessions or an account drawing on extra usage.',
    ),
  systemPromptUpdates: Schema.boolean()
    .default(true)
    .description(
      "Append a changed system prompt as an update to preserve the cached conversation prefix. Otherwise the prompt is rewritten at the head. On a subscription, the update becomes a `<system-reminder>` user turn on every model. On an API key, it becomes a mid-conversation system message where supported. Disable this if a gateway rejects the appended update. Requires a restart.",
    ),
  openBrowser: Schema.boolean()
    .default(true)
    .description(
      "Try to open the authorize URL in the default browser during /claude-login. The URL is shown either way.",
    ),
  baseUrl: Schema.string().description(
    `Override the API base URL. Defaults to ${DEFAULT_BASE_URL}. Use only for tests and gateways. The default endpoint accepts the subscription credential.`,
  ),
});

/** Settings namespace. Profile-patch mounts use the loader entry id, and other
 * mounts use this fallback. The browser card pins `SETTINGS_NS` in
 * lib/client-models.js, since the host has no channel to it. Keep both in sync. */
const FALLBACK_SETTINGS_NS = "claude-subscription";

/**
 * @param {object} ctx - host context carrying the injected services.
 * @param {Config} config
 */
function apply(ctx, config) {
  const debug = (message) => {
    if (config.debug) ctx.logger.info(`claude-subscription: ${message}`);
  };

  /** The login command reads the adoption recorded here because the seam's
   * `begin()` returns only a status. One login runs at a time, and a second
   * `begin()` on the staging key is refused. */
  const loginState = { last: undefined };

  const grants = createGrantManager({
    ctx,
    debug,
    refresh: (grant) => refreshGrant(grant),
    onReauthChange: () => syncAccounts({ reconcile: true }),
  });

  /** Live `accounts`: use the settings projection when available, otherwise the
   * volatile config reference with its mount-time value. Either can lag a write, so
   * consumers read again for each operation. */
  let settings;
  const accountsValue = () => {
    try {
      const row = settings?.describe().find((candidate) => candidate.ns === settingsNs);
      if (row?.value?.accounts !== null && typeof row?.value?.accounts === "object")
        return row.value.accounts;
    } catch {
      // Not projected yet or no service: use the config reference.
    }
    try {
      return liveValue(config.accounts) ?? {};
    } catch {
      return {}; // unreadable volatile reference reads as empty
    }
  };

  /** Registered routes, one adapter each. Read `entry` live because a heading change
   * needs only `replace`.
   * @type {Map<string, { state: { entry: object | undefined }, handle: Function, name: string | undefined }>}
   */
  const routeState = new Map();

  /** Store the quota marker for the failed account and refresh usage. Never
   * replace the request's original error. */
  const onQuotaExhausted = (route) => {
    try {
      usageEngine?.requestRefresh(route, { immediate: true });
    } catch {
      // The refresh is cosmetic. The modal also reads the last stored snapshot.
    }
    if (settings === undefined) return;
    const work = (async () => {
      await settings.mutate(settingsNs, [setQuotaMarkerOp({ route, at: Date.now() })]);
    })().catch((error) =>
      debug(`the quota marker could not be written: ${error?.message ?? String(error)}`),
    );
    track(work);
  };

  // A route exists only while its account record does. Nothing registers at mount.
  const registerRoute = (route) => {
    const state = { entry: undefined };
    const adapter = createAdapter({
      route,
      grants,
      config,
      debug,
      ctx,
      entry: () => state.entry,
      onQuotaExhausted: () => onQuotaExhausted(route),
    });
    const handle = ctx.llm.registerAdapter([route], adapter);
    routeState.set(route, { state, handle, name: undefined });
    return routeState.get(route);
  };
  /** Remove one registered route for account sync or logout. Missing or
   * already-disposed routes are a no-op. @param {string} route */
  const dropRoute = (route) => {
    const registered = routeState.get(route);
    if (registered === undefined) return;
    try {
      registered.handle();
    } catch {
      // A disposed registration is already gone.
    }
    routeState.delete(route);
  };

  const planLookups = new Set();

  /** Refresh each grant account's plan once per mount in the background, keeping
   * token refresh off this cosmetic endpoint. The commit's
   * `credentials/record-updated` event re-syncs headings, and the usage engine also
   * updates the plan. Never block or fail a sync. */
  function syncPlans(accounts) {
    for (const account of accounts) {
      if (account.kind !== "grant" || account.needsReauth || planLookups.has(account.route))
        continue;
      planLookups.add(account.route);
      const work = (async () => {
        const credential = await grants.resolve({ route: account.route, signal: lifetime.signal });
        if (credential === undefined || !credential.oauth) return;
        const plan = await fetchPlanName(credential.apiKey, { signal: lifetime.signal });
        if (plan !== undefined) await grants.setPlan(account.route, plan);
      })().catch((error) =>
        debug(`plan lookup failed for ${account.route}: ${error?.message ?? String(error)}`),
      );
      track(work);
    }
  }

  /** Refresh each live account's catalog reading plus the published one. TTL gating
   * makes a burst cost one fetch, and an idle process makes no traffic. */
  function syncCatalogs(accounts) {
    if (config.catalogRefresh === false) return;
    catalogEngine?.requestPublished();
    for (const account of accounts) {
      if (account.kind !== "grant" || account.needsReauth) continue;
      catalogEngine?.requestRefresh(account.route);
    }
  }

  let syncChain = Promise.resolve();
  /** Reconcile registered routes with stored accounts and mirror them for the
   * browser card. Chained calls keep overlapping events to a few cheap `listRecords`
   * reads. Registrations never wait for settings writes. Without settings, only the
   * card display is lost. */
  function syncAccounts({ reconcile = false } = {}) {
    const run = syncChain.then(async () => {
      // A missing store must not turn an empty read into "all accounts removed".
      // Only a successful read with a store is authoritative.
      if (!grants.hasStore()) {
        debug("account sync skipped: the credentials service is unavailable");
        return;
      }
      const accounts = await grants.listAccounts();
      const table = buildRouteTable({ accounts });
      for (const entry of table) {
        try {
          const registered = routeState.get(entry.route) ?? registerRoute(entry.route);
          // Set `entry` before `replace` again because `replace` reads the heading.
          registered.state.entry = entry;
          if (registered.name !== entry.name) {
            // `providerInfo` is read only at registration, so call `replace` again to
            // publish a new heading.
            registered.handle.replace([entry.route]);
          }
          registered.name = entry.name;
        } catch (error) {
          // One route's failure must not strand other routes or later writes.
          ctx.logger.warn(
            `claude-subscription: route ${entry.route} could not be registered or renamed`,
          );
          ctx.logger.warn(error);
        }
      }
      // The table comes from credentials, so a missing route belongs to a gone
      // account. Dispose it now. A session naming it fails with `NO_ADAPTER` until
      // the user picks another model.
      for (const route of [...routeState.keys()]) {
        if (table.some((entry) => entry.route === route)) continue;
        dropRoute(route);
      }
      writeMirror(table);
      reconcileAccountState(table);
      if (!reconcile) {
        syncPlans(accounts);
        syncCatalogs(accounts);
      }
    });
    syncChain = run.then(
      () => {},
      (error) => {
        ctx.logger.warn("claude-subscription: the account routes could not be synchronized");
        ctx.logger.warn(error);
      },
    );
    return syncChain;
  }

  /** Settings writer shared by the mirror and field cleanup. Serialize writes, skip
   * unchanged values, and retry until the post-mount entry projects. The first write
   * is refused with "Plugin entry … is no longer configurable" until the fiber
   * activates moments later. Retries replay the failed value, but each scheduled
   * write bumps the section generation so newer writes win. */
  const MIRROR_RETRY_MAX = 5;
  let writeChain = Promise.resolve();
  /** @type {Map<string, number>} one generation per settings path. */
  const writeGenerations = new Map();
  const attemptWrite = (id, generation, path, next, attempt) => {
    const run = writeChain.then(async () => {
      try {
        if (attempt > 0 && (writeGenerations.get(id) ?? 0) !== generation) return;
        await settings.mutate(settingsNs, [{ op: "set", path, value: next }]);
      } catch (error) {
        if (attempt + 1 < MIRROR_RETRY_MAX) {
          const timer = setTimeout(
            () => attemptWrite(id, generation, path, next, attempt + 1),
            1000 * (attempt + 1),
          );
          timer.unref?.();
          return;
        }
        ctx.logger.warn(
          `claude-subscription: the ${path[0]} mirror could not be updated: ${error?.message ?? String(error)}`,
        );
      }
    });
    writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  const writeSection = (path, next, read) => {
    if (settings === undefined) return Promise.resolve();
    const id = path.join("/");
    const generation = (writeGenerations.get(id) ?? 0) + 1;
    writeGenerations.set(id, generation);
    if (jsonEqual(next, read())) return Promise.resolve();
    return attemptWrite(id, generation, path, next, 0);
  };

  const writeMirror = (table) => {
    writeSection(["accounts", "mirror"], buildMirror(table), () => accountsValue().mirror);
  };

  /** Write one catalog field through the same serialized, change-gated writer. */
  const writeCatalog = (path, value) =>
    writeSection(path, value, () => {
      let current = { catalog: catalogView() };
      for (const key of path) current = current?.[key];
      return current;
    });

  /** Remove a settings path when present through the serialized, retrying writer. An
   * unprojected entry is not absent: `describe()` hides it during the mount window
   * while writes fail, so retry until visible. Stop only when the projected entry
   * lacks the path, so a normal mount does not bump the document revision. */
  const unsetSection = (path, attempt = 0) => {
    if (settings === undefined) return Promise.resolve();
    const run = writeChain.then(async () => {
      try {
        const descriptor = settings.describe().find((row) => row.ns === settingsNs);
        let present = descriptor?.value;
        for (const key of path) present = present?.[key];
        if (descriptor !== undefined && present === undefined) return;
        await settings.mutate(settingsNs, [{ op: "unset", path }]);
      } catch (error) {
        if (attempt + 1 < MIRROR_RETRY_MAX) {
          const timer = setTimeout(() => unsetSection(path, attempt + 1), 1000 * (attempt + 1));
          timer.unref?.();
          return;
        }
        debug(
          `the ${path.join(".")} field could not be removed: ${error?.message ?? String(error)}`,
        );
      }
    });
    writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  /** Remove a logged-out account's `accounts.models.<route>` list. Best effort, and
   * `unsetSection` retries it. Route disposal does not wait. */
  const removeAccount = (route) => {
    catalogEngine?.clear(route);
    unsetSection(["accounts", "models", route]);
  };

  // The usage and catalog engines are created in the settings child below.
  // Commands reach usage through `loginState.usage`.
  let usageEngine;
  let catalogEngine;

  const settingsNs = ctx.fiber?.entry?.options?.id ?? FALLBACK_SETTINGS_NS;
  // The browser card pins `SETTINGS_NS` in lib/client-models.js, with no
  // host-to-card channel. If they drift, the card edits a document this plugin
  // never reads.
  if (settingsNs !== SETTINGS_NS) {
    ctx.logger.warn(
      `claude-subscription: the settings namespace "${settingsNs}" does not match the browser card's "${SETTINGS_NS}". Models-page edits will not reach this plugin.`,
    );
  }

  /** Read stored usage snapshots from the settings projection or config reference. */
  const usageSnapshots = () => {
    let value;
    try {
      const row = settings?.describe().find((candidate) => candidate.ns === settingsNs);
      value = row?.value?.usage?.snapshots;
    } catch {}
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      try {
        value = liveValue(config.usage)?.snapshots;
      } catch {
        value = undefined;
      }
    }
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  /** Read catalog readings from the settings projection or config reference. */
  const catalogView = () => {
    let value;
    try {
      const row = settings?.describe().find((candidate) => candidate.ns === settingsNs);
      value = row?.value?.catalog;
    } catch {}
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      try {
        value = liveValue(config.catalog);
      } catch {
        value = undefined;
      }
    }
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  /** Drop state for routes without a live account: usage snapshot, catalog reading,
   * saved model list. External deletion or a re-login with a new identity hash can
   * remove routes without `/claude-logout`, and the keys would otherwise accumulate.
   * @param {{ route: string }[]} table */
  const reconcileAccountState = (table) => {
    const live = new Set(table.map((entry) => entry.route));
    for (const route of Object.keys(usageSnapshots())) {
      if (!live.has(route)) usageEngine?.clear(route);
    }
    for (const route of Object.keys(catalogView().accounts ?? {})) {
      if (!live.has(route)) catalogEngine?.clear(route);
    }
    for (const route of Object.keys(accountsValue().models ?? {})) {
      if (!live.has(route)) unsetSection(["accounts", "models", route]);
    }
  };

  /** Run the orphan sweep once settings projects this entry. During the mount
   * window, `describe()` sees nothing, so the mount-time pass ran blind. Retries use
   * the writers' backoff. @param {number} [attempt] */
  const sweepOrphansWhenVisible = (attempt = 0) => {
    if (settings === undefined) return;
    let visible = false;
    try {
      visible = settings.describe().some((row) => row.ns === settingsNs);
    } catch {
      visible = false;
    }
    if (visible) {
      // Reconcile now. Do not re-sync or rewrite the mirror: an equal later write
      // would cancel the retry for a refused mirror write.
      const table = [...routeState.entries()]
        .filter(([, registered]) => registered.state.entry !== undefined)
        .map(([route, registered]) => ({ ...registered.state.entry, route }));
      reconcileAccountState(table);
      return;
    }
    if (attempt + 1 >= MIRROR_RETRY_MAX) return;
    const timer = setTimeout(() => sweepOrphansWhenVisible(attempt + 1), 1000 * (attempt + 1));
    timer.unref?.();
  };

  // Hoist the lifecycle above the settings child so the usage engine shares it. Its
  // fetches are tracked and aborted with the fiber.
  const lifetime = new AbortController();
  const inFlight = new Set();
  const track = (work) => {
    inFlight.add(work);
    const settle = () => inFlight.delete(work);
    work.then(settle, settle);
    return work;
  };

  // The browser card in the `settings.models.footer` slot is the only editing UI.
  // The Models page editor stubs third-party namespaces, so the plugin is absent
  // from the configurable-provider directory and its dead-end Edit button makes the
  // plugin look broken.
  //
  // The same discovery callback serves as the composer indicator's refresh ping.
  // The browser cannot fetch usage because the OAuth token never crosses the wire.
  // This read-only RPC exposes only bare model fields, never credential data. The
  // indicator sends `ping:<route>`. The Models page's own call refreshes nothing:
  // the engine fetches in the background, and its failures must never cause
  // "Fetch models" to fail.
  /** Return the models one route may offer: its catalog reading, then the published
   * reading, or nothing. Never include the saved list. */
  function availableFor(route) {
    return availableCatalog(
      catalogOfRoute(config, route)?.models,
      publishedCatalogOf(config)?.models,
    );
  }

  /** Return the Models page's adoption list: every live route's availability. */
  function catalogUnion() {
    const specs = new Map();
    for (const [route, registered] of routeState) {
      if (registered.state.entry?.kind !== "account") continue;
      for (const spec of availableFor(route)) if (!specs.has(spec.id)) specs.set(spec.id, spec);
    }
    if (specs.size === 0) {
      for (const spec of availableCatalog(undefined, publishedCatalogOf(config)?.models)) {
        if (!specs.has(spec.id)) specs.set(spec.id, spec);
      }
    }
    return [...specs.values()];
  }

  function requestCatalog(route, immediate = false) {
    if (config.catalogRefresh === false) return;
    catalogEngine?.requestRefresh(route, { immediate });
  }

  ctx.llm.registerModelDiscovery(settingsNs, (request) => {
    const provider = typeof request?.provider === "string" ? request.provider : undefined;
    if (provider?.startsWith("ping:")) {
      // `ping:<route>#select` marks a model selection, so refresh now.
      const [route, mark] = provider.slice("ping:".length).split("#");
      if (isAccountRoute(route)) {
        try {
          // A stale ping can arrive after logout. Only a live account route may fetch,
          // and any other route clears the removed snapshot.
          const entry = routeState.get(route)?.state.entry;
          if (entry?.kind === "account") {
            usageEngine?.requestRefresh(route, { immediate: mark === "select" });
            // The same cadence keeps the catalog fresh without a timer.
            if (config.catalogRefresh !== false) catalogEngine?.requestRefresh(route);
          } else {
            usageEngine?.clear(route);
          }
        } catch (error) {
          debug(`usage refresh could not be scheduled: ${error?.message ?? String(error)}`);
        }
      }
    }
    if (provider?.startsWith(CATALOG_PREFIX)) {
      // The card asks for one account's catalog, and `#refresh` asks the host to
      // fetch it again. The reply is the current list, so a slow fetch never blocks
      // the RPC. Results arrive through `document-updated`.
      const [route, mark] = provider.slice(CATALOG_PREFIX.length).split("#");
      const entry = isAccountRoute(route) ? routeState.get(route)?.state.entry : undefined;
      if (entry?.kind === "account") {
        requestCatalog(route, mark === CATALOG_REFRESH_SUFFIX);
        return discoveryModels(availableFor(route));
      }
      if (config.catalogRefresh !== false)
        catalogEngine?.requestPublished({ immediate: mark === CATALOG_REFRESH_SUFFIX });
      return discoveryModels(availableCatalog(undefined, publishedCatalogOf(config)?.models));
    }
    // A page-level call is TTL-gated so the 160 KB published document is not re-read
    // every time a card opens. The card's explicit Refresh uses
    // `catalog:<route>#refresh`. The call also reconciles the displayed account
    // state with the credential store, since another process may have recorded a
    // proved refusal. It never refreshes credentials or schedules fetches.
    if (!provider || provider === settingsNs) void syncAccounts({ reconcile: true });
    if (config.catalogRefresh !== false) catalogEngine?.requestPublished();
    return discoveryModels(catalogUnion());
  });

  // Any committed record change (sign-in, sign-out, model-request refresh, external
  // deletion) re-syncs routes and starts that account's usage refresh. The staging
  // record belongs to the login flow, since touching it races the seam's commit
  // confirmation.
  ctx.on("credentials/record-updated", (key) => {
    if (key === grants.stagingKey) return;
    const route = routeOf(key);
    if (route === undefined) return;
    const sync = syncAccounts();
    sync.then(
      () => {
        // A live account refreshes its indicator and catalog. Removed routes must
        // not recreate either.
        const entry = routeState.get(route)?.state.entry;
        if (entry?.kind === "account") {
          usageEngine?.requestRefresh(route);
          if (config.catalogRefresh !== false)
            catalogEngine?.requestRefresh(route, { immediate: true });
        } else {
          usageEngine?.clear(route);
          catalogEngine?.clear(route);
        }
      },
      () => {},
    );
  });

  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
    settings = child.settings;
    usageEngine = createUsageEngine({
      grants,
      debug,
      settings: child.settings,
      settingsNs,
      signal: lifetime.signal,
      track,
    });
    loginState.usage = usageEngine;
    catalogEngine = createModelCatalog({
      config,
      grants,
      publish: writeCatalog,
      unset: unsetSection,
      isLive: (route) => routeState.get(route)?.state.entry?.kind === "account",
      debug,
      signal: lifetime.signal,
      track,
    });
    // Clear the legacy single-account usage field so stale values stop rendering.
    // The retrying writer outlives the mount window.
    unsetSection(["usage", "snapshot"]);
    sweepOrphansWhenVisible();
    // `syncAccounts` also writes the first mirror. This catches the section up once
    // the service sees the entry.
    syncAccounts();
  });

  // Register one login flow on the staging key at mount. The real route depends on
  // the identity learned during OAuth, and the seam confirms the commit observed on
  // the flow's own key.
  //
  // `run` signs in, commits the grant to staging for the seam, then stores the
  // account on its real route. Keep staging until the post-attempt
  // `describeRecord` check passes. The login command deletes it in a `finally`.
  ctx.authorization.registerFlow({
    key: grants.stagingKey,
    label: "Claude subscription",
    methods: [{ id: "oauth", label: "Sign in with Claude" }],
    async run(session) {
      const grant = await runLogin({
        session,
        openBrowser: config.openBrowser !== false,
      });
      // The store's strict validator rejects explicit undefined members. Identity
      // capture leaves them undefined when the response omits a field, and adopt
      // normalizes the same way.
      await session.commit({ kind: "grant", payload: jsonImage(grant) });
      // The seam requires the flow record to exist when the attempt settles, so adopt
      // after commit inside `run`.
      const expected = loginState.targetRequest?.target;
      if (session.signal?.aborted) throw new Error("login cancelled");
      const adoption = await grants.adopt(grant, expected === undefined ? {} : { expected });
      loginState.last = { ...adoption, at: Date.now() };
    },
  });

  ctx.effect(function* () {
    yield async () => {
      lifetime.abort();
      usageEngine?.dispose();
      catalogEngine?.dispose();
      await Promise.allSettled([...inFlight]);
    };
    registerCommands(
      ctx,
      {
        ctx,
        grants,
        ask: (request) => ctx.userQuestions.ask(request),
        login: loginState,
        syncAccounts,
        dropRoute,
        removeAccount,
        isAccountRoute,
      },
      { signal: lifetime.signal, track },
    );
  }, "claude-subscription lifecycle");

  syncAccounts();
}

export { apply, inject, name };
