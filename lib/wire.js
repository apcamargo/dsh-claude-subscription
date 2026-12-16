/**
 * Convert harness request history into an Anthropic Messages request.
 *
 * OAuth shape, measured on a live subscription credential: `max_tokens` clamps
 * to 64k, the user agent is Cowork's `claude-cli/2.1.322 (external,
 * claude-desktop)`, and the system identity block is Cowork's. `system[0]`
 * carries the billing header and `cch` attestation. Tools get the `_` prefix,
 * not Read/Write/Bash names. Requests carry the full X-Stainless-* header set,
 * x-client-request-id, and keep-alive. The harness prompt moves to a leading
 * `<system-reminder>` user turn, `metadata.user_id` is cloaked, and mid-session
 * prompt changes append in history to preserve the cached prefix.
 *
 * The API-key path keeps the plain shape: the prompt stays in `system`, the full
 * `max_tokens` ceiling applies, and tools have no prefix.
 *
 * User turns stay block arrays so the tail `cache_control` can attach. A request
 * has at most four breakpoints.
 *
 * @module @apcamargo/dsh-claude-subscription/wire
 */

import { LlmError } from "@deepseek-ai/dsh-llm";
import {
  CLAUDE_CODE_MAX_OUTPUT_TOKENS,
  applyClaudeToolPrefix,
  buildBetaHeader,
  buildCoworkBetas,
  claudeCodeSystemInstruction,
  coworkHeaders,
  coworkUserAgent,
  createClaudeBillingHeader,
  generateClaudeCloakingUserId,
  patchCch,
  stripClaudeToolPrefix,
} from "./fingerprint.js";

const ANTHROPIC_VERSION = "2023-06-01";

/** Provider request headers. Model headers may add keys, but overriding these
 * breaks the Cowork fingerprint. */
const ENFORCED_HEADER_KEYS = new Set(
  [
    ...Object.keys(coworkHeaders),
    "Accept",
    "Accept-Encoding",
    "Connection",
    "Content-Type",
    "anthropic-version",
    "anthropic-dangerous-direct-browser-access",
    "anthropic-beta",
    "User-Agent",
    "x-app",
    "Authorization",
    "X-Api-Key",
    "x-client-request-id",
  ].map((k) => k.toLowerCase()),
);

/** @param {string} apiKey @returns {boolean} */
export function isOAuthToken(apiKey) {
  return apiKey.includes("sk-ant-oat");
}

/** Replace lone surrogate units and keep valid pairs. Strict server parsers reject
 * JSON.stringify's `\udXXX` escapes, and `toWellFormed` leaves valid text alone. */
function sanitizeSurrogates(text) {
  return text.toWellFormed();
}

/** Tool ids from other providers must match `^[a-zA-Z0-9_-]+$`. A deterministic
 * replacement preserves the call/result match. */
function sanitizeToolId(id) {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "_";
}

function normalizeImageMediaType(mimeType) {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized === "image/jpg") return "image/jpeg";
  if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(normalized)) {
    return normalized;
  }
  return "image/png";
}

/** First non-empty text of a harness user message, for the billing fingerprint. */
function firstUserText(messages) {
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of message.content) {
      if (block.type === "text" && block.text) return block.text;
    }
  }
  return "";
}

/** Remove the request prompt from history. `options.system` wins, otherwise a
 * leading `system` message supplies it.
 * @param {{ system?: string, messages: object[] }} options
 * @returns {{ systemPrompt: string | undefined, messages: object[] }}
 */
export function splitSystemPrompt(options) {
  if (options.system !== undefined) {
    const [first, ...rest] = options.messages;
    return {
      systemPrompt: options.system,
      messages: first?.role === "system" ? rest : options.messages,
    };
  }
  const [first, ...rest] = options.messages;
  if (first?.role !== "system") return { systemPrompt: undefined, messages: options.messages };
  const text =
    typeof first.content === "string"
      ? first.content
      : first.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("");
  return { systemPrompt: text.length > 0 ? text : undefined, messages: rest };
}

/** Reject history this provider cannot represent. @param {object[]} messages */
export function assertSupportedHistory(messages) {
  for (const message of messages) {
    if (message.role === "developer") {
      throw new TypeError("claude-subscription: developer messages are not supported yet");
    }
    if (
      message.content.some(
        (block) => block.type === "tool-addition" || block.type === "tool-removal",
      )
    ) {
      throw new TypeError("claude-subscription: tool-change blocks require developer role");
    }
    if (
      message.role !== "user" &&
      message.role !== "tool" &&
      message.content.some((block) => block.type === "image")
    ) {
      throw new TypeError(
        `claude-subscription: cannot represent an image in an in-history ${message.role} message`,
      );
    }
  }
}

/** Read this adapter's replay envelope. Return `undefined` for another adapter,
 * another version, or malformed state.
 * @param {unknown} raw - `assistant.source.replayState`.
 * @returns {{ response: object, blocks: object[] } | undefined}
 */
export function readReplayState(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const envelope = raw;
  if (envelope["kind"] !== "claude-subscription" || envelope["version"] !== 1) return undefined;
  const response = envelope["response"];
  const blocks = envelope["blocks"];
  if (typeof response !== "object" || response === null || !Array.isArray(blocks)) return undefined;
  return { response, blocks };
}

/** Build durable replay state for a completed turn. Provider metadata, including
 * thinking signature and redacted flag, aligns by index with content blocks.
 * @param {object[]} content - the finished harness content blocks.
 * @param {{ stopReason: string, responseId?: string, responseModel?: string }} response
 * @returns {object}
 */
export function toReplayState(content, response) {
  return {
    kind: "claude-subscription",
    version: 1,
    response: {
      stopReason: response.stopReason,
      ...(response.responseId === undefined ? {} : { responseId: response.responseId }),
      ...(response.responseModel === undefined ? {} : { responseModel: response.responseModel }),
    },
    blocks: content.map((block) => {
      switch (block.type) {
        case "text":
          return { type: "text" };
        case "reasoning":
          return {
            type: "reasoning",
            ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
            ...(block.redacted === true ? { redacted: true } : {}),
          };
        case "tool-call":
          return { type: "tool-call" };
        default:
          return { type: "unknown" };
      }
    }),
  };
}

/** Convert harness user or tool-result content to Anthropic content. Text-only
 * content is a string, and content with an image is blocks. Images come from
 * prepared request images resolved through the attachments service. Tool results
 * stay strings so text-only results remain byte-identical across turns.
 * @param {object[]} blocks - harness user content blocks.
 * @param {Map<string, { data: string, mediaType: string }>} images - by attachmentId.
 * @returns {string | object[]}
 */
function userContent(blocks, images) {
  const content = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text.length > 0)
        content.push({ type: "text", text: sanitizeSurrogates(block.text) });
    } else if (block.type === "image") {
      const version = images?.get(block.attachment?.attachmentId);
      if (version === undefined) continue;
      const attachmentName = block.attachment?.name
        ? `"${sanitizeSurrogates(block.attachment.name)}" `
        : "";
      content.push({ type: "text", text: `Image ${attachmentName}(attached).` });
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: normalizeImageMediaType(version.mediaType),
          data: version.data,
        },
      });
    }
  }
  if (content.length === 0) return "";
  if (content.every((block) => block.type === "text")) {
    return content.map((block) => block.text).join("\n");
  }
  if (!content.some((block) => block.type === "text")) {
    content.unshift({ type: "text", text: "(see attached image)" });
  }
  return content;
}

/** Convert a harness user message to Anthropic `content`. Text-only turns still
 * use block arrays so a tail cache breakpoint can live on a block and history stays
 * stable.
 * @param {object[]} blocks
 * @param {Map<string, { data: string, mediaType: string }>} images
 * @returns {string | object[]}
 */
function userMessageContent(blocks, images) {
  // A whitespace-only message is not a turn and must not become an invalid
  // cacheable block.
  if (!blocks.some((block) => block.type !== "text" || block.text.trim().length > 0)) return "";
  const content = userContent(blocks, images);
  if (content === "") return "";
  if (typeof content === "string") {
    return content.trim() ? [{ type: "text", text: content }] : "";
  }
  const kept = content.filter((block) => block.type !== "text" || block.text.trim().length > 0);
  return kept.length > 0 ? kept : "";
}

/** Anthropic's maximum explicit prompt-cache breakpoints per request. */
const MAX_CACHE_BREAKPOINTS = 4;

/** Build a fresh ephemeral cache-control object. Omit the 5m TTL, the API
 * default. */
function cacheControl(ttl) {
  return { type: "ephemeral", ...(ttl === "1h" ? { ttl: "1h" } : {}) };
}

/** Choose the request TTL. Explicit config wins, otherwise OAuth uses 1h and API
 * keys 5m. */
function cacheTtlFor(configTtl, oauth) {
  if (configTtl === "5m" || configTtl === "1h") return configTtl;
  return oauth ? "1h" : "5m";
}

function isCacheableBlock(block) {
  if (block === null || typeof block !== "object") return false;
  switch (block.type) {
    case "text":
      return typeof block.text === "string" && block.text.trim().length > 0;
    case "image":
    case "document":
    case "tool_use":
    case "tool_result":
      return true;
    default:
      return false;
  }
}

/** Add a breakpoint to one block without overwriting an existing one. */
function markCacheable(block, ttl) {
  if (!isCacheableBlock(block) || block.cache_control !== undefined) return;
  block.cache_control = cacheControl(ttl);
}

/** Cache the last cacheable conversation block, skipping thinking and empty blocks. */
function markTail(params, ttl) {
  const last = params.at(-1);
  if (last === undefined || !Array.isArray(last.content)) return;
  for (let index = last.content.length - 1; index >= 0; index--) {
    if (!isCacheableBlock(last.content[index])) continue;
    markCacheable(last.content[index], ttl);
    return;
  }
}

function countCacheBreakpoints(body) {
  const count = (blocks) => blocks.filter((block) => block.cache_control !== undefined).length;
  let total = count(body.system ?? []) + count(body.tools ?? []);
  for (const message of body.messages ?? []) {
    if (Array.isArray(message.content)) total += count(message.content);
  }
  return total;
}

/** Extract text from a mid-conversation system message. A non-text block fails
 * rather than dropping content silently.
 * @param {string | object[]} content
 * @returns {string}
 */
function systemText(content) {
  if (typeof content === "string") return content;
  const texts = [];
  for (const block of content) {
    if (block.type !== "text") {
      throw new LlmError(
        `claude-subscription: a system prompt update cannot carry a block of type ${block.type}`,
        "UNSUPPORTED_CONTENT",
      );
    }
    texts.push(block.text);
  }
  return texts.join("");
}

/**
 * Convert harness history to Anthropic `messages`. Consecutive tool results
 * share one user turn.
 *
 * A later non-empty `system` message becomes an in-history prompt update when a
 * route declares `systemPromptUpdate:"in-history"`. OAuth emits a
 * `<system-reminder>` user turn there. A subscription `system` block bills extra
 * usage, and the API merges neighboring user turns, so every model accepts this
 * form. An API key emits a `system` content message after a user turn and before
 * an assistant or at the end. Since changes usually arrive between an assistant
 * and the next user turn, hold one until just before the next assistant. Position
 * and prefix stay identical on later requests.
 * @param {object[]} messages - harness messages (no leading system message).
 * @param {object} options
 * @param {boolean} options.isOAuth
 * @param {Map<string, { data: string, mediaType: string }>} options.images
 * @param {"5m" | "1h"} options.ttl
 * @param {boolean} options.inHistory - the prepared route declares in-history updates.
 * @param {string} options.modelId - for the rejection message.
 * @returns {object[]}
 */
function convertMessages(messages, { isOAuth, images, ttl, inHistory, modelId }) {
  const params = [];
  const nameFor = (name) =>
    isOAuth
      ? // Idempotent for stored sessions with an already-prefixed name. Strip and
        // re-prefix to match the declared wire name.
        applyClaudeToolPrefix(stripClaudeToolPrefix(name))
      : name;

  // API-key updates waiting for a position Anthropic accepts.
  const pendingSystems = [];
  const flushSystems = () => {
    if (pendingSystems.length === 0) return;
    if (params.at(-1)?.role !== "user") return;
    params.push({ role: "system", content: [{ type: "text", text: pendingSystems.join("\n\n") }] });
    pendingSystems.length = 0;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];

    if (message.role === "system") {
      const text = systemText(message.content);
      if (text.trim().length === 0) continue;
      if (!inHistory) {
        // The harness appends a second system node only when the route declares
        // in-history. Dropping it would lose instructions.
        throw new LlmError(
          `claude-subscription: a mid-conversation system message on ${modelId} requires an in-history prompt route, which this request does not declare`,
          "UNSUPPORTED_CONTENT",
        );
      }
      if (isOAuth) {
        params.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `<system-reminder>\n${sanitizeSurrogates(text)}\n</system-reminder>`,
            },
          ],
        });
      } else {
        pendingSystems.push(sanitizeSurrogates(text));
      }
    } else if (message.role === "user") {
      const content =
        typeof message.content === "string"
          ? message.content.trim()
            ? [{ type: "text", text: sanitizeSurrogates(message.content) }]
            : ""
          : userMessageContent(message.content, images);
      if (content.length > 0) params.push({ role: "user", content });
    } else if (message.role === "assistant") {
      const state = readReplayState(message.source?.replayState);
      const blocks = [];
      message.content.forEach((block, index) => {
        if (block.type === "text" && block.text.trim()) {
          const textBlock = { type: "text", text: sanitizeSurrogates(block.text) };
          // The synthetic relocation ack already has a cache marker. Preserve it.
          if (block.cache_control !== undefined) textBlock.cache_control = block.cache_control;
          blocks.push(textBlock);
        } else if (block.type === "reasoning" && block.text.trim()) {
          // Only replay a signature this adapter minted. Another provider's
          // signature would cause a 400, so treat it as absent.
          const replay = state?.blocks[index];
          const signature =
            state !== undefined && replay?.type === "reasoning"
              ? replay.thinkingSignature
              : undefined;
          if (signature) {
            blocks.push({
              type: "thinking",
              thinking: sanitizeSurrogates(block.text),
              signature,
            });
          } else {
            const textBlock = { type: "text", text: sanitizeSurrogates(block.text) };
            if (block.cache_control !== undefined) textBlock.cache_control = block.cache_control;
            blocks.push(textBlock);
          }
        } else if (block.type === "tool-call") {
          let input = {};
          try {
            const parsed = JSON.parse(block.arguments);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
              input = parsed;
          } catch {
            // A malformed tool input from the model becomes an empty input.
          }
          blocks.push({
            type: "tool_use",
            id: sanitizeToolId(block.id),
            name: nameFor(block.name),
            input,
          });
        }
      });
      if (blocks.length > 0) {
        // A pending update goes after a user turn and before the assistant turn, so
        // flush only when an assistant is emitted.
        flushSystems();
        params.push({ role: "assistant", content: blocks });
      }
    } else if (message.role === "tool") {
      const toolResults = [
        {
          type: "tool_result",
          tool_use_id: sanitizeToolId(message.toolCallId),
          content: userContent(message.content, images) || "(no output)",
          is_error: message.isError ?? false,
        },
      ];
      // Anthropic requires consecutive tool results to share one user turn.
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        const next = messages[j];
        toolResults.push({
          type: "tool_result",
          tool_use_id: sanitizeToolId(next.toolCallId),
          content: userContent(next.content, images) || "(no output)",
          is_error: next.isError ?? false,
        });
        j++;
      }
      i = j - 1;
      params.push({ role: "user", content: toolResults });
    }
  }

  flushSystems();
  if (pendingSystems.length > 0) {
    // History ends with a system update and no assistant turn yet (a continuation
    // step). Place it after a user turn, since it must follow one. A later request
    // emits it after the next user turn. This costs a partial cache read, never a
    // failure.
    const text = pendingSystems.join("\n\n");
    let lastUser = -1;
    for (let index = params.length - 1; index >= 0; index--) {
      if (params[index].role === "user") {
        lastUser = index;
        break;
      }
    }
    if (lastUser === -1) {
      throw new LlmError(
        `claude-subscription: a mid-conversation system message on ${modelId} has no preceding user or tool-result turn`,
        "UNSUPPORTED_CONTENT",
      );
    }
    params.splice(lastUser + 1, 0, { role: "system", content: [{ type: "text", text }] });
    pendingSystems.length = 0;
  }

  // Existing markers, including the static ack, stay.
  markTail(params, ttl);

  return params;
}

/**
 * @param {object[]} tools
 * @param {boolean} isOAuth
 * @param {"5m" | "1h"} ttl
 * @returns {object[]}
 */
function convertTools(tools, isOAuth, ttl) {
  return tools.map((tool, idx) => {
    const schema = tool.parameters ?? {};
    const entry = {
      name: isOAuth ? applyClaudeToolPrefix(tool.name) : tool.name,
      description: tool.description,
      input_schema: {
        type: "object",
        properties: schema.properties ?? {},
        required: schema.required ?? [],
      },
    };
    // Cache the tool block, which is stable across a session.
    if (idx === tools.length - 1) entry.cache_control = cacheControl(ttl);
    return entry;
  });
}

/** Build the system blocks in Cowork order for OAuth: index 0 is the billing
 * header, whose `cch` placeholder is patched on the wire, and index 1 the Claude
 * Agent SDK identity block. OAuth carries no harness prompt here.
 * @param {string | undefined} systemPrompt
 * @param {object[]} messages
 * @param {boolean} isOAuth
 * @param {"5m" | "1h"} ttl
 * @returns {object[] | undefined}
 */
function buildSystemBlocks(systemPrompt, messages, isOAuth, ttl) {
  const userPrompt = systemPrompt ? sanitizeSurrogates(systemPrompt) : undefined;

  if (!isOAuth) {
    if (!userPrompt) return undefined;
    return [
      userPrompt.trim()
        ? { type: "text", text: userPrompt, cache_control: cacheControl(ttl) }
        : { type: "text", text: userPrompt },
    ];
  }

  const blocks = [
    { type: "text", text: createClaudeBillingHeader(firstUserText(messages)) },
    { type: "text", text: claudeCodeSystemInstruction, cache_control: cacheControl(ttl) },
  ];
  return blocks;
}

/**
 * Move the harness prompt from `system` to a leading `<system-reminder>` user turn
 * for OAuth. A subscription credential with the Cowork fingerprint expects a
 * Claude Code-style prompt. A harness prompt in `system` does not draw on plan
 * allowance. It bills extra usage and returns 400 "You're out of extra usage". A
 * user turn preserves the prompt verbatim. API keys keep it in `system`.
 * @param {string | undefined} systemPrompt
 * @param {object[]} messages
 * @param {"5m" | "1h"} ttl
 * @returns {object[]}
 */
function relocateSystemPrompt(systemPrompt, messages, ttl) {
  const prompt = systemPrompt ? sanitizeSurrogates(systemPrompt) : "";
  if (!prompt.trim()) return messages;

  // The synthetic ack keeps user and assistant turns alternating and stops the
  // model replying to the instructions. Its breakpoint caches the static tools,
  // system prompt, and prompt prefix across sessions as the tail moves.
  return [
    {
      role: "user",
      content: [{ type: "text", text: `<system-reminder>\n${prompt}\n</system-reminder>` }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Understood.", cache_control: cacheControl(ttl) }],
    },
    ...messages,
  ];
}

/** Map a harness thinking level to Anthropic's effort value for adaptive models. */
function mapThinkingLevelToEffort(model, level) {
  const mapped = model.thinkingLevelMap?.[level];
  if (typeof mapped === "string") return mapped;
  switch (level) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    default:
      return "high";
  }
}

const THINKING_BUDGETS = {
  minimal: 1024,
  low: 4096,
  medium: 10240,
  high: 20480,
  xhigh: 32768,
  max: 49152,
};

/** Anthropic's documented minimum for `budget_tokens`. It is also the output reserve. */
const MIN_THINKING_BUDGET = 1024;

/**
 * Build the complete wire request.
 * @param {object} input
 * @param {object} input.model - catalog ModelSpec.
 * @param {string | undefined} input.systemPrompt - request-level system prompt.
 * @param {object[]} input.messages - harness messages, leading system removed.
 * @param {object[] | undefined} input.tools
 * @param {Map<string, { data: string, mediaType: string }>} input.images - prepared request images by attachmentId.
 * @param {boolean} input.oauth - the credential is a subscription OAuth token.
 * @param {string} input.apiKey - resolved access token or API key.
 * @param {string | undefined} input.reasoning - harness reasoning effort level.
 * @param {number | undefined} input.maxTokens - caller output cap.
 * @param {number | undefined} input.temperature
 * @param {string[]} [input.stop] - harness stop strings, mapped to Anthropic's `stop_sequences`.
 * @param {string} [input.baseUrl]
 * @param {string[]} [input.extraBetas]
 * @param {"auto" | "5m" | "1h"} [input.cacheTtl] - prompt-cache TTL. "auto" is 1h on OAuth, 5m on API keys.
 * @param {Record<string, string>} [input.modelHeaders]
 * @returns {{ url: string, headers: Record<string, string>, body: Uint8Array, betas: string, maxTokens: number }}
 */
export function buildAnthropicRequest(input) {
  const {
    model,
    systemPrompt,
    messages,
    tools,
    images = new Map(),
    oauth,
    apiKey,
    reasoning,
    maxTokens: callerMaxTokens,
    temperature,
    stop,
    baseUrl = "https://api.anthropic.com",
    extraBetas = [],
    cacheTtl,
    modelHeaders,
  } = input;

  const hasTools = !!tools?.length;
  const thinkingRequested =
    reasoning !== undefined && reasoning !== "off" && model.reasoning !== false;
  const ttl = cacheTtlFor(cacheTtl, oauth);

  // ---- headers ----
  // Always use the agent beta profile, even without tools. The pinned utility
  // branch of `buildCoworkBetas` is unreachable here because it would drop the
  // effort beta adaptive thinking needs. By config contract, `extraBetas` applies
  // to both credential paths.
  const betaHeader = buildBetaHeader(
    oauth ? buildCoworkBetas(true, thinkingRequested) : [],
    extraBetas,
  );

  // The pinned Cowork user agent identifies the subscription credential. The
  // harness attribution user agent breaks that class. API keys use it. This
  // divergence is documented.
  const headers = oauth
    ? {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": coworkUserAgent,
        ...coworkHeaders,
        ...(betaHeader ? { "anthropic-beta": betaHeader } : {}),
        "anthropic-dangerous-direct-browser-access": "true",
        "anthropic-version": ANTHROPIC_VERSION,
        Authorization: `Bearer ${apiKey}`,
        "x-app": "cli",
        "x-client-request-id": crypto.randomUUID(),
        Connection: "keep-alive",
        "Accept-Encoding": "gzip, deflate, br",
      }
    : {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-dangerous-direct-browser-access": "true",
        ...(betaHeader ? { "anthropic-beta": betaHeader } : {}),
        "X-Api-Key": apiKey,
      };

  for (const [k, v] of Object.entries(modelHeaders ?? {})) {
    if (ENFORCED_HEADER_KEYS.has(k.toLowerCase())) continue;
    headers[k] = v;
  }

  // ---- max_tokens: OAuth caps at 64k, the regular API does not ----
  const modelMaxTokens = model.maxTokens ?? CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  const ceiling = oauth ? Math.min(CLAUDE_CODE_MAX_OUTPUT_TOKENS, modelMaxTokens) : modelMaxTokens;
  const maxTokens = Math.min(ceiling, callerMaxTokens ?? modelMaxTokens);

  const outboundMessages = oauth ? relocateSystemPrompt(systemPrompt, messages, ttl) : messages;

  // A route declaring appended prompt updates in `prepareCall` places changes after
  // cached history. OAuth always accepts this form because it serializes as a user
  // turn, so cross-provider history never throws.
  const inHistory = oauth || model.systemPromptUpdate === "in-history";

  const body = {
    model: model.id,
    messages: convertMessages(outboundMessages, {
      isOAuth: oauth,
      images,
      ttl,
      inHistory,
      modelId: model.id,
    }),
  };

  const systemBlocks = buildSystemBlocks(systemPrompt, messages, oauth, ttl);
  if (systemBlocks) body.system = systemBlocks;
  if (hasTools) body.tools = convertTools(tools, oauth, ttl);

  if (oauth) {
    body.metadata = { user_id: generateClaudeCloakingUserId() };
  }

  body.max_tokens = maxTokens;

  if (thinkingRequested && model.compat?.forceAdaptiveThinking === true) {
    // Adaptive models use an effort level, not a token budget.
    // `display:"summarized"` makes newer models include text with their thinking blocks.
    body.thinking = { type: "adaptive", display: "summarized" };
    body.output_config = { effort: mapThinkingLevelToEffort(model, reasoning) };
  } else if (thinkingRequested) {
    if (maxTokens <= MIN_THINKING_BUDGET) {
      // Anthropic requires 1024 <= budget_tokens < max_tokens. A smaller cap leaves
      // no room for thinking, so fail before sending a request that would get a 400.
      throw new LlmError(
        `claude-subscription: maxTokens ${maxTokens} leaves no room for thinking on ${model.id} (Anthropic requires ${MIN_THINKING_BUDGET} <= budget_tokens < max_tokens); raise the output cap above ${MIN_THINKING_BUDGET} or set reasoning to "off"`,
        "INVALID_REQUEST",
      );
    }
    const budget = THINKING_BUDGETS[reasoning] ?? 10240;
    body.thinking = {
      type: "enabled",
      budget_tokens: Math.max(
        MIN_THINKING_BUDGET,
        Math.min(budget, maxTokens - MIN_THINKING_BUDGET),
      ),
    };
  }

  if (
    temperature !== undefined &&
    !thinkingRequested &&
    model.compat?.supportsTemperature !== false
  ) {
    body.temperature = temperature;
  }
  if (stop?.length) body.stop_sequences = [...stop];

  body.stream = true;

  const breakpoints = countCacheBreakpoints(body);
  if (breakpoints > MAX_CACHE_BREAKPOINTS) {
    throw new LlmError(
      `claude-subscription: request carries ${breakpoints} prompt-cache breakpoints; Anthropic allows at most ${MAX_CACHE_BREAKPOINTS}`,
      "INVALID_REQUEST",
    );
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const serialized = JSON.stringify(body);

  // A missing billing placeholder is a bug in this wire code, not a request
  // failure. Send the body unpatched.
  const bytes = new TextEncoder().encode(serialized);
  if (oauth) patchCch(bytes);

  return { url, headers, body: bytes, betas: betaHeader, maxTokens };
}
