/**
 * `LlmAdapter` for one Claude subscription route. Every operation reads live
 * credential, catalog, and config state, so edits apply to the next request
 * without a restart. lib/index.js registers one instance per account route.
 *
 * @module @apcamargo/dsh-claude-subscription/adapter
 */

import {
  INVALID_CREDENTIAL_CODE,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  attributionHeaders,
  errorChain,
} from "@deepseek-ai/dsh-llm";
import { normalizeApiKey } from "@deepseek-ai/dsh-credentials";
import { longEdgeDimensions, requestImageDimensions } from "@deepseek-ai/dsh-attachment";
import { catalogOfRoute, modelsOfRoute, providerTitle, publishedCatalogOf } from "./accounts.js";
import { missingSignInMessage, signInRejectedMessage } from "./auth-errors.js";
import { availableCatalog, resolveCatalog, specForRequest, toHarnessModel } from "./catalog.js";
import { OTHER_ACCOUNTS_HINT } from "./client-models.js";
import { keyOf } from "./credentials.js";
import { anthropicToChunks, classifyError, parseRetryAfterMs } from "./stream.js";
import {
  assertSupportedHistory,
  buildAnthropicRequest,
  isOAuthToken,
  splitSystemPrompt,
} from "./wire.js";

export const DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * Accept a supplied credential or reject it as unusable. Trim surrounding
 * whitespace from keys supplied by the credentials seam, `.env`, or a shell
 * export. Any other problem fails before `fetch`. The key never enters the
 * message, and `ref` names the value to fix.
 * @param {string} raw - the credential exactly as supplied.
 * @param {string} pkg - the refusing package name, prefixed to the diagnostic.
 * @param {string} ref - the credential reference the value resolved through.
 * @returns {string} the trimmed, usable key.
 */
function assertUsableApiKey(raw, pkg, ref) {
  const checked = normalizeApiKey(raw);
  if (checked.ok) return checked.value;
  throw new LlmError(
    checked.reason === "empty"
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  );
}

/**
 * Request-image budget shared by request assembly and `imageRequestTarget`, so
 * harness image budgeting, offload decisions, and token estimates match the
 * `resolveRequestImages` projection.
 */
const IMAGE_REQUEST_BUDGET = Object.freeze({
  maxPixels: 4194304,
  maxImageBytes: 1048576,
  maxLongEdge: 3000,
});

/**
 * Return the request-image target for a normalized attachment, matching the
 * dimensions and byte cap `resolveRequestImages` serializes with.
 * @param {{ width: number, height: number }} image - a normalized image reference.
 * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }}
 */
function imageRequestTargetOf(image) {
  const byPixels = requestImageDimensions(
    image.width,
    image.height,
    IMAGE_REQUEST_BUDGET.maxPixels,
  );
  // A 1000x4000 image fits the pixel budget but exceeds Anthropic's 3000px
  // per-side limit for requests with more than 20 images.
  const { width, height } = longEdgeDimensions(
    byPixels.width,
    byPixels.height,
    IMAGE_REQUEST_BUDGET.maxLongEdge,
  );
  return {
    width,
    height,
    maxImageBytes: IMAGE_REQUEST_BUDGET.maxImageBytes,
    imageTargetBytes: IMAGE_REQUEST_BUDGET.maxImageBytes,
  };
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {LlmError}
 */
function llmFailure(message, code) {
  return new LlmError(`claude-subscription: ${message}`, code);
}

/**
 * Whether a credential selects the OAuth subscription request path. A grant can
 * hold a raw API key, so token shape decides, not record kind. `prepareCall` and
 * `stream` share this predicate so harness and wire agree on the path.
 * @param {{ oauth?: boolean, apiKey?: string } | undefined} credential
 * @returns {boolean}
 */
function credentialIsOAuth(credential) {
  return (
    credential?.oauth === true &&
    typeof credential.apiKey === "string" &&
    // `assertUsableApiKey` trims before the wire sees the key, so the predicate
    // must trim too or a padded token could make `prepareCall` and `stream`
    // disagree.
    isOAuthToken(credential.apiKey.trim())
  );
}

/**
 * Count non-empty mid-conversation system messages for diagnostics. The wire
 * applies the same rule when deciding whether to emit an update.
 * @param {object[]} messages
 * @returns {number}
 */
function systemUpdateCount(messages) {
  let count = 0;
  for (const message of messages) {
    if (message.role !== "system") continue;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
    if (text.trim().length > 0) count += 1;
  }
  return count;
}

/**
 * Create an adapter for one account route. The closure binds the route, so no
 * operation infers an account from `options.provider`. Replay state is per adapter
 * instance, so thinking signatures never cross accounts.
 * @param {object} deps
 * @param {string} deps.route - the provider route and credential id.
 * @param {object} deps.grants - the grant manager (lib/credentials.js).
 * @param {{ accounts?: { models?: Record<string, object[]> }, extraBetas?: string[], debug?: boolean }} deps.config
 *   the live plugin config. Volatile sections are read through their reference on
 *   every call, so Models page edits reach the next request.
 * @param {(message: string, ...rest: unknown[]) => void} deps.debug
 * @param {object} deps.ctx - host context. `ctx.get("attachments")` resolves request images.
 * @param {() => import("./accounts.js").RouteEntry | undefined} [deps.entry] - the route's live
 *   state. A route without state reads as an ordinary account.
 * @param {() => void} [deps.onQuotaExhausted] - called when an OAuth request exhausts
 *   quota to store the marker and refresh usage.
 * @returns {object} the adapter.
 */
export function createAdapter({ route, grants, config, debug, ctx, entry = () => undefined, onQuotaExhausted }) {
  /** Read the route's live state, with defaults before anything describes the route. */
  function state() {
    return (
      entry() ?? {
        route,
        kind: "account",
        name: providerTitle(undefined),
        status: "signedIn",
        others: 0,
      }
    );
  }

  /**
   * Return the route's available catalog: account reading, then published reading,
   * or an empty list. Never use the saved list, so the add picker stays useful.
   */
  function available() {
    return availableCatalog(
      catalogOfRoute(config, route)?.models,
      publishedCatalogOf(config)?.models,
    );
  }

  function catalog() {
    return resolveCatalog(modelsOfRoute(config, route), available());
  }

  /** Return one servable spec by id from the saved list, then the route's reading. */
  function specOf(model) {
    return specForRequest(available(), modelsOfRoute(config, route), model);
  }

  /**
   * Tie a failure to the serving account and, when allowance is exhausted, point to
   * the others. Avoid numbers and quota words `classifyError` matches, so
   * re-classification cannot change the code. Guidance comes from
   * `OTHER_ACCOUNTS_HINT`. No automatic failover: a silent switch changes billing.
   * @param {string} code - the failure's LlmError code.
   */
  function accountHint(code) {
    const current = state();
    if (current.kind !== "account" || current.email === undefined) return "";
    if ((code === "RATE_LIMIT" || code === QUOTA_EXCEEDED_CODE) && current.others > 0) {
      return ` This request used the Claude account ${current.email}. ${OTHER_ACCOUNTS_HINT}`;
    }
    return "";
  }

  /** Resolve this account's credential, throwing the missing-sign-in error when no
   * record exists. */
  async function credentialOrFail(signal) {
    const credential = await grants.resolve({ route, signal });
    if (credential === undefined)
      throw new LlmError(missingSignInMessage(state().email), "MISSING_CREDENTIAL");
    return credential;
  }

  /**
   * Report quota exhaustion only for OAuth, never masking the original error. API
   * keys have no allowance window.
   * @param {string} code - the failure's LlmError code.
   * @param {boolean} oauth - whether the request ran on the OAuth path.
   */
  function noteQuotaExhaustion(code, oauth) {
    if (!oauth || code !== QUOTA_EXCEEDED_CODE) return;
    try {
      onQuotaExhausted?.();
    } catch {
      // The original failure matters more than the report.
    }
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: state().name };
    },

    /**
     * Use the harness defaults. There is no retry layer here, matching upstream's
     * `maxRetries: 0`. The harness retries by RATE_LIMIT or QUOTA classification.
     */
    providerRetryPolicy() {
      return undefined;
    },

    /** No provider-side image pricing. Consumers use their neutral estimate. */
    imageRequestPricing() {
      return undefined;
    },

    /**
     * Describe what this route sends for one image, overriding the default to
     * downscale the normalized source. The runtime passes the target to image-budget
     * consumers and calls this without a guard.
     */
    imageRequestTarget(_provider, _model, image) {
      return imageRequestTargetOf(image);
    },

    /** Every registered route lists its catalog. A removed account's route is
     * unregistered. */
    listModels(provider) {
      return catalog().map((model) => {
        const info = toHarnessModel(provider, model);
        return {
          provider,
          id: info.id,
          name: info.name,
          inputModalities: [...info.inputModalities],
        };
      });
    },

    resolveModel(provider, model) {
      const spec = specOf(model);
      if (spec === undefined) {
        throw new LlmError(`claude-subscription has no model "${model}"`, "UNKNOWN_MODEL");
      }
      const info = toHarnessModel(provider, spec);
    // `systemPromptUpdates: false` removes the catalog capability. `prepareCall`
    // still declares the wider OAuth capability.
      if (config.systemPromptUpdates === false) delete info.systemPromptUpdate;
      return info;
    },

    async prepareCall(provider, model, signal) {
      // Resolve the credential first: a route without one reports the missing
      // sign-in, whichever model was selected.
      const credential = await credentialOrFail(signal);
      const spec = specOf(model);
      if (spec === undefined) {
        throw new LlmError(`claude-subscription has no model "${model}"`, "UNKNOWN_MODEL");
      }
      const info = this.resolveModel(provider, model);
      // In-history delivery depends on the built request. OAuth appends the prompt
      // as a `<system-reminder>` user turn on every model, so every OAuth model
      // declares the mode. API-key updates use a system message with no catalog
      // capability. The agent loop reads this prepared call, not `resolveModel`.
      if (
        config.systemPromptUpdates !== false &&
        (credentialIsOAuth(credential) || spec.systemPromptUpdate === "in-history")
      ) {
        info.systemPromptUpdate = "in-history";
      }
      return {
        model: info,
        stream: (options) => this.stream(options),
      };
    },

    async *stream(options) {
      const spec = specOf(options.model);
      if (spec === undefined) {
        throw new LlmError(`claude-subscription has no model "${options.model}"`, "UNKNOWN_MODEL");
      }
      assertSupportedHistory(options.messages);
      const split = splitSystemPrompt(options);

      const credential = await credentialOrFail(options.signal);
      const apiKey = assertUsableApiKey(credential.apiKey, "claude-subscription", keyOf(route));
      // A stored API-key record takes precedence over shape guessing. The OAuth
      // marker decides the request path and the in-history capability `prepareCall`
      // declares.
      const oauth = credentialIsOAuth(credential);
      const systemUpdates = systemUpdateCount(split.messages);

      const images = await resolveRequestImages(ctx, options.messages, options.signal);
      const makeRequest = (key) =>
        buildAnthropicRequest({
          model: spec,
          systemPrompt: split.systemPrompt,
          messages: split.messages,
          tools: options.tools,
          images,
          oauth,
          apiKey: key,
          reasoning: options.reasoningEffort,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          stop: options.stop,
          baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
          extraBetas: config.extraBetas ?? [],
          cacheTtl: config.cacheTtl,
        });

      const send = async (request) => {
        const headers = { ...request.headers };
        // DSH attribution applies to API keys only. OAuth keeps the pinned Cowork
        // user agent that identifies the credential (README, "Attribution divergence").
        if (!oauth) {
          for (const [name, value] of Object.entries(attributionHeaders())) {
            headers[name] = value;
          }
        }
        try {
          return await fetch(request.url, {
            method: "POST",
            headers,
            body: request.body,
            signal: options.signal,
          });
        } catch (error) {
          if (options.signal?.aborted) {
            throw new LlmError("claude-subscription request aborted by caller", "ABORTED", {
              cause: error,
            });
          }
          throw llmFailure(`request to ${request.url} failed: ${String(error)}`, "TRANSPORT");
        }
      };

      let currentKey = apiKey;
      let request = makeRequest(currentKey);
      debug(
        `POST ${request.url} model=${spec.id} oauth=${oauth} maxTokens=${request.maxTokens} betas=${request.betas}`,
      );
      let response = await send(request);
      let refreshedOnce = false;
      let rejectedText;

      // A 401 may mean the access token was revoked before it expired. Try one
      // forced refresh before any response content exists. Do not persist a sign-in
      // warning: only the token endpoint can prove that.
      if (oauth && response.status === 401) {
        rejectedText = await response.text().catch(() => "");
        try {
          const fresh = await grants.refreshRejected({
            route,
            rejectedAccess: currentKey,
            signal: options.signal,
          });
          if (fresh?.oauth && fresh.apiKey !== currentKey) {
            currentKey = fresh.apiKey;
            request = makeRequest(currentKey);
            response = await send(request);
            refreshedOnce = true;
            rejectedText = undefined;
          }
        } catch (error) {
          if (error instanceof LlmError) throw error;
          // A transient refresh failure leaves the original rejection to report. It
          // does not prove that the sign-in needs replacing.
        }
      }

      if (!response.ok || !response.body) {
        const text = rejectedText ?? (await response.text().catch(() => ""));
        // Classify the provider response before adding account or consent hints.
        // Retry-After tells the executor when to retry and separates a spent allowance
        // from a brief throttle.
        const consentHint = /third-party apps now draw|draw from your extra usage/i.test(text)
          ? " The credential's consent looks stale: run /claude-login and sign in again."
          : "";
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const code = classifyError(response.status, text, { retryAfterMs });
        noteQuotaExhaustion(code, oauth);
        const rejectedAfterFreshCredential =
          oauth && response.status === 401 && refreshedOnce && code === "AUTH";
        throw new LlmError(
          rejectedAfterFreshCredential
            ? signInRejectedMessage(state().email)
            : `Anthropic API error ${response.status}: ${text}${consentHint}${accountHint(code)}`,
          code,
          {
            status: response.status,
            ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}),
          },
        );
      }

      // The runtime turns a generator throw into a terminal failure chunk. Convert
      // stream-level Anthropic errors to keep their codes, and classify connection
      // failures such as undici's "terminated" on reset so they do not escape as
      // UNKNOWN. Strip the `_` tool prefix this wire path adds.
      try {
        for await (const chunk of anthropicToChunks(
          response.body,
          (code, message) => new LlmError(`claude-subscription: ${message}`, code),
          { stripToolPrefix: oauth },
        )) {
          if (chunk.type === "usage") {
            const usage = chunk.usage;
            const read = usage.cacheReadTokens ?? 0;
            const write = usage.cacheWriteTokens ?? 0;
            // Anthropic's `input_tokens` is the uncached remainder. The denominator is
            // the full billed prompt.
            const total = read + write + usage.inputTokens;
            const hit = total > 0 ? ((read / total) * 100).toFixed(1) : "0.0";
            debug(
              `usage input=${usage.inputTokens} cacheRead=${read} cacheWrite=${write} output=${usage.outputTokens} cacheHit=${hit}% systemUpdates=${systemUpdates}`,
            );
            // Each in-history prompt change keeps a full prompt version in history,
            // reread on every request until compaction clears it. Log the growth.
            if (systemUpdates >= 3) {
              debug(
                `prompt cache: ${systemUpdates} retained system-prompt versions in history; each is re-read on every request until compaction clears it`,
              );
            }
          }
          yield chunk;
        }
      } catch (error) {
        if (error instanceof LlmError) {
          // Treat in-band failures like HTTP failures and keep the code. None
          // currently maps to QUOTA.
          noteQuotaExhaustion(error.code, oauth);
          throw error;
        }
        if (options.signal?.aborted) {
          throw new LlmError("claude-subscription stream aborted by caller", "ABORTED", {
            cause: error,
          });
        }
        const streamCode = classifyError(undefined, String(error));
        noteQuotaExhaustion(streamCode, oauth);
        throw new LlmError(
          `claude-subscription: stream failed: ${errorChain(error)}`,
          streamCode,
          { cause: error },
        );
      }
    },
  };
}

/**
 * Read every image referenced by the request through the durable attachments
 * service. Prepare each attachment id once, so one version serves repeated
 * occurrences.
 * @param {object} ctx - host context.
 * @param {object[]} messages
 * @param {AbortSignal} [signal]
 * @returns {Promise<Map<string, { data: string, mediaType: string }>>}
 */
async function resolveRequestImages(ctx, messages, signal) {
  const refs = new Map();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "image" && block.offloaded !== true) {
        refs.set(block.attachment.attachmentId, block.attachment);
      }
    }
  }
  if (refs.size === 0) return new Map();

  const attachments = ctx.get("attachments");
  if (attachments === undefined) {
    throw new LlmError(
      "claude-subscription image input requires the durable attachment service",
      "UNSUPPORTED_CONTENT",
    );
  }
  const versions = new Map();
  for (const ref of refs.values()) {
    const target = imageRequestTargetOf(ref);
    const prepared = await attachments.readImageRequest(ref, target, signal);
    versions.set(ref.attachmentId, {
      data: Buffer.from(prepared.data).toString("base64"),
      mediaType: prepared.mediaType,
    });
  }
  return versions;
}
