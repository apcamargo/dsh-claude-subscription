/**
 * The Claude model catalog in harness form.
 *
 * A route uses its account selector reading when one exists, otherwise the
 * published catalog, and offers no models until a reading is stored.
 * `lib/catalog-source.js` fetches and normalizes sources. This module converts
 * entries to harness metadata, applies wire defaults, and resolves saved lists.
 *
 * @module @apcamargo/dsh-claude-subscription/catalog
 */

/**
 * @typedef {object} ModelSpec
 * @property {string} id
 * @property {string} name
 * @property {number} contextWindow
 * @property {number} maxTokens
 * @property {string[]} [input] - input modalities, defaulting to text and image.
 * @property {string} [defaultEffort] - default effort when the caller sets none. It must be declared. The harness uses `high` when declared, otherwise the highest declared level.
 * @property {Record<string, string | null>} [thinkingLevelMap] - maps each harness level to an Anthropic effort level. A null value hides that level.
 * @property {Record<string, unknown>} [compat]
 * @property {"in-history"} [systemPromptUpdate] - the model reads the latest `system` message at any
 *   position as the effective prompt, so a mid-conversation system message works on API-key requests.
 *   Catalog data omits this flag. OAuth sets it for every model, and lib/wire.js turns an appended
 *   prompt into a `<system-reminder>` user turn.
 */
/**
 * A model entry configured on the Models page. Only `id` is required. Missing
 * fields fall back to the route's catalog reading or neutral defaults.
 * @typedef {object} ConfiguredModel
 * @property {string} id
 * @property {string} [name]
 * @property {number} [contextWindow]
 * @property {number} [maxTokens]
 * @property {string[]} [input]
 */
/**
 * @typedef {object} HarnessModel
 * @property {string} provider
 * @property {string} id
 * @property {string} name
 * @property {string[]} inputModalities
 * @property {{ contextWindow: number }} context
 * @property {number} defaultMaxTokens
 * @property {{ efforts: { id: string, name: string }[], defaultEffort?: string }} [reasoning]
 * @property {"in-history"} [systemPromptUpdate] - accepts mid-conversation system messages. See ModelSpec.
 */

/** All harness thinking levels in escalation order. */
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Context window fallback for a configured model whose reading gives no value. */
export const DEFAULT_CONTEXT_WINDOW = 262144;

/** Output token limit fallback for a configured model whose reading gives no value. */
export const DEFAULT_MAX_TOKENS = 32768;

/** Input modalities assumed when a configured model declares none. */
export const DEFAULT_INPUT = ["text", "image"];

/** Every level hidden. Used for adaptive models that advertise no effort ladder. */
const NO_LEVELS = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
  max: null,
};

/**
 * Return supported thinking levels in escalation order. An explicit `null` hides
 * a level. `xhigh` and `max` appear only when mapped. Other levels, including
 * `off`, stay visible unless hidden.
 * @param {ModelSpec} model
 * @returns {string[]}
 */
export function supportedLevels(model) {
  if (model.reasoning === false) return ["off"];
  return LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** Parse family generation from an id: `claude-opus-5-5` gives `[5, 5]`. Ids outside the pattern give undefined. */
function generationOf(id) {
  const match = /^claude-(?:[a-z]+)-(\d+)(?:-(\d+))?/.exec(id);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0)];
}

/**
 * Wire settings for one model id.
 *
 * These describe a request's shape, not model capabilities, so catalogs omit
 * them. They follow the family generation, giving new models the right flags
 * without a plugin release. Models from generation 5 onward (Fable, Opus 5,
 * the 5.5 family) force adaptive thinking and reject caller-supplied temperature
 * and disabled thinking. Every documented 4.5+ model accepts strict tools.
 *
 * `hideOff` follows the same rule, so these models never offer `off`.
 * @param {string} id
 * @returns {{ compat: Record<string, unknown>, hideOff: boolean }}
 */
export function behaviorFor(id) {
  const generation = generationOf(id);
  const adaptive = generation !== undefined && generation[0] >= 5;
  return {
    compat: adaptive
      ? { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true }
      : { supportsStrictTools: true },
    hideOff: adaptive,
  };
}

function thinkingMapFor(levels, hideOff) {
  const offered = new Set(levels);
  const map = {};
  if (hideOff) map.off = null;
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
    map[level] = offered.has(level) ? level : null;
  }
  return map;
}

/** Picker name that follows the plugin's `Claude <family>` style. */
function displayName(name) {
  return /^claude\b/i.test(name) ? name : `Claude ${name}`;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Turn a fetched catalog entry into a spec the route can serve.
 *
 * Capacities and the effort ladder come from the catalog. Wire behavior comes
 * from {@link behaviorFor}. Without a ladder, families predating adaptive
 * thinking get budget-based levels, while adaptive families get none. Don't
 * infer an effort level the model may reject.
 * @param {object} entry - one normalized entry (lib/catalog-source.js).
 * @returns {ModelSpec}
 */
export function entryToSpec(entry) {
  const behavior = behaviorFor(entry.id);
  const levels =
    Array.isArray(entry.effortLevels) && entry.effortLevels.length > 0
      ? entry.effortLevels
      : undefined;
  let thinkingLevelMap;
  let defaultEffort;
  if (levels !== undefined) {
    thinkingLevelMap = thinkingMapFor(levels, behavior.hideOff);
    defaultEffort = entry.defaultEffort;
  } else if (behavior.compat.forceAdaptiveThinking === true) {
    thinkingLevelMap = NO_LEVELS;
  } else {
    thinkingLevelMap = undefined;
  }
  return {
    id: entry.id,
    name: displayName(entry.name ?? entry.id),
    contextWindow: positiveInteger(entry.contextWindow) ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: positiveInteger(entry.maxTokens) ?? DEFAULT_MAX_TOKENS,
    input:
      Array.isArray(entry.input) && entry.input.length > 0 ? [...entry.input] : [...DEFAULT_INPUT],
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    compat: behavior.compat,
  };
}

/**
 * Models a route may offer: the account reading when it has entries, otherwise
 * the published catalog, or an empty list if neither has models. Sources are
 * never merged. {@link resolveCatalog} handles saved lists.
 * @param {object[] | undefined} served - `catalog.accounts.<route>.models`.
 * @param {object[] | undefined} published - `catalog.published.models`.
 * @returns {ModelSpec[]}
 */
export function availableCatalog(served, published) {
  const source =
    Array.isArray(served) && served.length > 0
      ? served
      : Array.isArray(published) && published.length > 0
        ? published
        : [];
  const specs = [];
  const seen = new Set();
  for (const entry of source) {
    if (typeof entry?.id !== "string" || seen.has(entry.id)) continue;
    seen.add(entry.id);
    specs.push(entryToSpec(entry));
  }
  return specs;
}

/**
 * The catalog used for a route: a saved list when present, otherwise the
 * available catalog.
 *
 * A configured entry inherits capacities, the thinking ladder, behavior flags,
 * and default effort when it omits them, so `[{ id: "claude-opus-5-5" }]` is a
 * complete entry. An id missing from the reading gets neutral defaults. The
 * user asked for that model, and the request layer can still send it.
 * @param {ConfiguredModel[] | undefined} entries - the live `accounts.models.<route>` value.
 * @param {ModelSpec[]} [available] - {@link availableCatalog}'s result.
 * @returns {ModelSpec[]}
 */
export function resolveCatalog(entries, available = []) {
  if (!Array.isArray(entries) || entries.length === 0) return available;
  const inheritedIndex = new Map(available.map((model) => [model.id, model]));
  return entries.flatMap((entry) => {
    if (typeof entry?.id !== "string" || entry.id.length === 0) return [];
    const inherited = inheritedIndex.get(entry.id);
    const capacity = (configured, fallback) =>
      Number.isInteger(configured) && configured > 0 ? configured : fallback;
    /** @type {ModelSpec} */
    return [
      {
        id: entry.id,
        name:
          typeof entry.name === "string" && entry.name.length > 0
            ? entry.name
            : (inherited?.name ?? entry.id),
        contextWindow: capacity(
          entry.contextWindow,
          inherited?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        ),
        maxTokens: capacity(entry.maxTokens, inherited?.maxTokens ?? DEFAULT_MAX_TOKENS),
        input:
          Array.isArray(entry.input) && entry.input.length > 0
            ? [...entry.input]
            : (inherited?.input ?? [...DEFAULT_INPUT]),
        ...(inherited?.thinkingLevelMap === undefined
          ? {}
          : { thinkingLevelMap: inherited.thinkingLevelMap }),
        ...(inherited?.compat === undefined ? {} : { compat: inherited.compat }),
        ...(inherited?.defaultEffort === undefined
          ? {}
          : { defaultEffort: inherited.defaultEffort }),
      },
    ];
  });
}

/**
 * Look up the spec for a requested model. A saved list takes precedence over the
 * catalog reading. An id in neither is not served, so the harness reports
 * `UNKNOWN_MODEL` until a catalog reading is available.
 * @param {ModelSpec[]} available
 * @param {ConfiguredModel[] | undefined} entries
 * @param {string} id
 * @returns {ModelSpec | undefined}
 */
export function specForRequest(available, entries, id) {
  return resolveCatalog(entries, available).find((model) => model.id === id);
}

/**
 * Harness metadata for one catalog entry.
 *
 * `defaultMaxTokens` is the OAuth clamp, not the real ceiling. The harness
 * applies it when the caller gives no cap, the usual subscription case, and the
 * wire layer applies it again. Explicit per-call caps are honored.
 *
 * `defaultEffort` must be declared. The harness uses it when the caller sets no
 * preference and rejects undeclared levels.
 * @param {string} provider - the provider route id.
 * @param {ModelSpec} model
 * @returns {HarnessModel}
 */
export function toHarnessModel(provider, model) {
  const levels = supportedLevels(model);
  const reasoning = levels.map((level) => ({
    id: level,
    name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
  }));
  const effortIds = reasoning.map((effort) => effort.id);
  return {
    provider,
    id: model.id,
    name: model.name,
    inputModalities: [...(model.input ?? DEFAULT_INPUT)],
    context: { contextWindow: model.contextWindow },
    defaultMaxTokens: Math.min(model.maxTokens, 64000),
    ...(model.systemPromptUpdate === undefined
      ? {}
      : { systemPromptUpdate: model.systemPromptUpdate }),
    ...(reasoning.length > 0
      ? {
          reasoning: {
            efforts: reasoning,
            // Thinking is on by default, as in Claude Code. "off" reaches the
            // wire as an omitted thinking block. A declared catalog default
            // effort takes precedence.
            defaultEffort: effortIds.includes(model.defaultEffort ?? "")
              ? model.defaultEffort
              : effortIds.includes("high")
                ? "high"
                : effortIds.at(-1),
          },
        }
      : {}),
  };
}

/**
 * Discovery payload for the Models page's "Fetch models" action and the browser
 * card's add picker. It uses the models the route offers, not the saved list,
 * which may be empty.
 * @param {ModelSpec[]} [models]
 * @returns {{ id: string, name: string, contextWindow: number, maxTokens: number, inputModalities: string[] }[]}
 */
export function discoveryModels(models = []) {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    inputModalities: [...(model.input ?? DEFAULT_INPUT)],
  }));
}
