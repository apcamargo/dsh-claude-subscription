/**
 * Normalizes Claude model data from two sources.
 *
 * The account catalog comes from Claude Code's model selector. Each account
 * reads `GET /api/model_selector/cc` with the grant's OAuth bearer. It lists
 * selectable models with capacities and an effort ladder. The public
 * `/v1/models` list has only ids and display names.
 *
 * The published catalog is the anonymous, versioned document Claude Code ships
 * for third-party clients. It is the fallback when the account catalog is
 * unavailable or there is no OAuth grant, and it lists every first-party model,
 * including ones this account cannot use.
 *
 * Both normalize to the same entry shape. `lib/catalog.js` adds wire defaults
 * and turns entries into harness metadata.
 *
 * @module @apcamargo/dsh-claude-subscription/catalog-source
 */

import { claudeCodeVersion } from "./fingerprint.js";

/** Claude Code's account model selector (`cc`). */
export const SERVED_CATALOG_URL = "https://api.anthropic.com/api/model_selector/cc";
/** Anonymous catalog Claude Code publishes for third-party clients. */
export const PUBLISHED_CATALOG_URL = "https://downloads.claude.ai/model-catalog/v1/catalog.json";

/** How long a successful reading stays fresh before a background refresh. */
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
/** Retry delays after failed refreshes. The first entry applies to the first retry. */
export const CATALOG_RETRY_MS = [5 * 60 * 1000, 30 * 60 * 1000];

/** Maximum number of models kept from one reading. */
const MAX_CATALOG_MODELS = 100;

const MAX_NAME = 80;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MODEL_ID = /^[a-z][a-z0-9._-]{0,79}$/;
/** Harness effort levels in escalation order. Keep in sync with lib/catalog.js. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Model rows from a served or published envelope. */
function modelRows(document) {
  const served = document?.model_selector_config?.[0]?.models ?? document?.config?.[0]?.models;
  if (Array.isArray(served)) return served;
  const published = document?.surfaces?.cc?.model_selector_config?.[0]?.models;
  if (Array.isArray(published)) return published;
  throw new Error("Claude returned a malformed model catalog");
}

function inputOf(row) {
  if (isPlainObject(row?.capabilities) && row.capabilities.mm_images === false) return ["text"];
  return ["text", "image"];
}

function effortsOf(row) {
  const raw = row?.runtime?.effort_levels;
  if (!Array.isArray(raw)) return undefined;
  const levels = [...new Set(raw.filter((level) => EFFORT_LEVELS.includes(level)))];
  return levels.length > 0 ? levels : undefined;
}

/**
 * Normalize a catalog document into the shared entry shape.
 *
 * For published documents, drop rows whose `offered_on` list omits `first_party`.
 * That list includes ids available only on Bedrock or Vertex, which a
 * subscription route cannot serve. Served rows have no `offered_on` and come
 * from this account's own list.
 *
 * @param {unknown} document - parsed served response or published document.
 * @param {{ source: "served" | "published" }} options
 * @returns {{ models: object[], version?: number, expiresAt?: string }} the normalized models and
 *   the document facts that came with them.
 */
export function parseCatalogDocument(document, { source }) {
  if (!isPlainObject(document)) throw new Error("Claude returned a malformed model catalog");
  const rows = modelRows(document);
  const seen = new Set();
  const models = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const id = nonEmpty(row.id);
    if (id === undefined || !MODEL_ID.test(id) || seen.has(id)) continue;
    if (row.section === "deprecated") continue;
    if (
      source === "published" &&
      Array.isArray(row.offered_on) &&
      !row.offered_on.includes("first_party")
    )
      continue;
    seen.add(id);
    const runtime = isPlainObject(row.runtime) ? row.runtime : {};
    const effortLevels = effortsOf(row);
    const defaultEffort = nonEmpty(runtime.default_effort);
    const family = nonEmpty(runtime.family);
    models.push({
      id,
      name: (nonEmpty(row.name) ?? nonEmpty(row.short_name) ?? id).slice(0, MAX_NAME),
      contextWindow:
        positiveInteger(runtime.max_input_tokens) ?? positiveInteger(runtime.max_context_window),
      maxTokens: positiveInteger(runtime.max_output_tokens),
      input: inputOf(row),
      ...(effortLevels === undefined ? {} : { effortLevels }),
      ...(defaultEffort === undefined || !EFFORT_LEVELS.includes(defaultEffort)
        ? {}
        : { defaultEffort }),
      ...(family === undefined ? {} : { family }),
      ...(nonEmpty(row.section) === undefined ? {} : { section: row.section }),
      ...(nonEmpty(row.min_claude_code_version) === undefined
        ? {}
        : { minVersion: row.min_claude_code_version }),
    });
    if (models.length >= MAX_CATALOG_MODELS) break;
  }
  if (models.length === 0)
    throw new Error("Claude returned an empty or incompatible model catalog");
  return {
    models,
    ...(Number.isSafeInteger(document.version) ? { version: document.version } : {}),
    ...(nonEmpty(document.expires_at) === undefined ? {} : { expiresAt: document.expires_at }),
  };
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/** Read a response body as JSON, enforcing the byte cap. */
async function readJson(response) {
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error("Claude returned a model catalog that is too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Claude returned a model catalog that is not JSON");
  }
}

/**
 * Fetch this account's model selector.
 *
 * A 304 means the cached reading is current. Any non-2xx throws an error
 * carrying `status` so the engine can back off or fall back. A 403 usually
 * means the endpoint rejected the credential's scope, not that the user must
 * sign in again.
 *
 * @param {{ apiKey: string }} credential - the grant's OAuth access token.
 * @param {{ fetchImpl?: typeof fetch, signal?: AbortSignal, etag?: string }} [options]
 * @returns {Promise<{ status: "ok", models: object[], etag?: string } | { status: "not-modified" }>}
 */
export async function fetchServedCatalog(credential, { fetchImpl, signal, etag } = {}) {
  const headers = {
    Authorization: `Bearer ${credential.apiKey}`,
    "anthropic-beta": "oauth-2025-04-20",
    "anthropic-version": "2023-06-01",
    "User-Agent": `claude-code/${claudeCodeVersion}`,
    "anthropic-client-platform": "cli",
    "anthropic-client-version": claudeCodeVersion,
    Accept: "application/json",
  };
  if (etag !== undefined) headers["If-None-Match"] = etag;
  const response = await (fetchImpl ?? fetch)(SERVED_CATALOG_URL, {
    method: "GET",
    headers,
    redirect: "error",
    signal: requestSignal(signal),
  });
  if (response.status === 304) return { status: "not-modified" };
  if (!response.ok) {
    throw Object.assign(new Error(`Claude model selector failed (HTTP ${response.status})`), {
      status: response.status,
    });
  }
  const document = await readJson(response);
  const parsed = parseCatalogDocument(document, { source: "served" });
  return {
    status: "ok",
    models: parsed.models,
    ...(nonEmpty(response.headers.get("etag")) === undefined
      ? {}
      : { etag: response.headers.get("etag") }),
  };
}

/**
 * Fetch the anonymous published catalog.
 *
 * Trust the pinned HTTPS URL and shape checks, not the sibling signature. The
 * catalog and sidecar publish separately, so fetching them moments apart can
 * pull different publishes, and the host has no signing mechanism to reuse. We
 * record `expires_at` without enforcing it.
 *
 * @param {{ fetchImpl?: typeof fetch, signal?: AbortSignal, etag?: string }} [options]
 * @returns {Promise<{ status: "ok", models: object[], version?: number, expiresAt?: string, etag?: string } | { status: "not-modified" }>}
 */
export async function fetchPublishedCatalog({ fetchImpl, signal, etag } = {}) {
  const headers = { Accept: "application/json" };
  if (etag !== undefined) headers["If-None-Match"] = etag;
  const response = await (fetchImpl ?? fetch)(PUBLISHED_CATALOG_URL, {
    method: "GET",
    headers,
    redirect: "error",
    signal: requestSignal(signal),
  });
  if (response.status === 304) return { status: "not-modified" };
  if (!response.ok) {
    throw Object.assign(new Error(`Claude published catalog failed (HTTP ${response.status})`), {
      status: response.status,
    });
  }
  const document = await readJson(response);
  if (document?.schema_version !== 1)
    throw new Error("Claude published catalog has an unsupported schema version");
  const parsed = parseCatalogDocument(document, { source: "published" });
  return {
    status: "ok",
    models: parsed.models,
    ...(parsed.version === undefined ? {} : { version: parsed.version }),
    ...(parsed.expiresAt === undefined ? {} : { expiresAt: parsed.expiresAt }),
    ...(nonEmpty(response.headers.get("etag")) === undefined
      ? {}
      : { etag: response.headers.get("etag") }),
  };
}
