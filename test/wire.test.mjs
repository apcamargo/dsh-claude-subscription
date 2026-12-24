/**
 * Request shape tests for the OAuth (subscription) and API-key paths. The port preserves their
 * differences. Every outgoing detail checked here is part of the fingerprint. See lib/wire.js.
 * @module test/wire.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnthropicRequest,
  isOAuthToken,
  readReplayState,
  splitSystemPrompt,
  toReplayState,
} from "../lib/wire.js";
import { coworkUserAgent } from "../lib/fingerprint.js";

/** A servable spec shaped like the runtime catalog's. */
const spec = (fields) => ({
  name: "Claude Test",
  contextWindow: 200_000,
  maxTokens: 64_000,
  ...fields,
});
const OPUS = spec({
  id: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  contextWindow: 1_000_000,
  maxTokens: 128_000,
  thinkingLevelMap: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  defaultEffort: "medium",
  compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true },
});
const OPUS_45 = spec({ id: "claude-opus-4-5", name: "Claude Opus 4.5" });
const OPUS_46 = spec({
  id: "claude-opus-4-6",
  name: "Claude Opus 4.6",
  thinkingLevelMap: { max: "max" },
  compat: { forceAdaptiveThinking: true, supportsStrictTools: true },
});

const OAUTH_KEY = "sk-ant-oat01-example0token";
const API_KEY = "sk-ant-api03-example";

function history() {
  return [{ role: "user", content: [{ type: "text", text: "hello world" }] }];
}

/** A typical agent loop: user message, assistant tool call, tool result. */
function toolHistory() {
  return [
    { role: "user", content: [{ type: "text", text: "list files" }] },
    {
      role: "assistant",
      source: { kind: "model", provider: "claude-subscription", model: "claude-opus-5-5" },
      content: [
        { type: "text", text: "I will look." },
        { type: "tool-call", id: "toolu_01ABC-DEF", name: "bash", arguments: '{"command":"ls"}' },
      ],
    },
    {
      role: "tool",
      toolCallId: "toolu_01ABC-DEF",
      isError: false,
      content: [{ type: "text", text: "a.txt" }],
    },
  ];
}

const TOOLS = [
  {
    name: "bash",
    description: "Run a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

/** Build a request with its serialized body parsed. */
function wire(overrides = {}) {
  const request = buildAnthropicRequest(base(overrides));
  return { ...request, json: JSON.parse(Buffer.from(request.body).toString("utf8")) };
}

function base(overrides = {}) {
  return {
    model: OPUS,
    messages: history(),
    tools: TOOLS,
    oauth: true,
    apiKey: OAUTH_KEY,
    reasoning: "high",
    ...overrides,
  };
}

/** Collect each cache breakpoint as a [location, control] pair in wire order. */
function cacheEntries(json) {
  const entries = [];
  const collect = (blocks, label, suffix) =>
    (blocks ?? []).forEach((block, index) => {
      if (block.cache_control) entries.push([`${label}${index}${suffix}`, block.cache_control]);
    });
  collect(json.system, "system[", "]");
  collect(json.tools, "tools[", "]");
  (json.messages ?? []).forEach((message, messageIndex) => {
    if (Array.isArray(message.content)) collect(message.content, `messages[${messageIndex}].`, "");
  });
  return entries;
}

function cacheMarkers(json) {
  return cacheEntries(json).map(([location]) => location);
}

function cacheControls(json) {
  return cacheEntries(json).map(([, control]) => control);
}

test("isOAuthToken detects the subscription marker", () => {
  assert.equal(isOAuthToken(OAUTH_KEY), true);
  assert.equal(isOAuthToken(API_KEY), false);
});

// ---- OAuth path ----

test("OAuth requests carry the Cowork fingerprint headers, the 64k clamp, and the cloaked user id", () => {
  const { headers, json } = wire();
  assert.equal(headers["User-Agent"], coworkUserAgent);
  assert.equal(headers["x-app"], "cli");
  assert.equal(headers["anthropic-version"], "2023-06-01");
  assert.equal(headers["Authorization"], `Bearer ${OAUTH_KEY}`);
  assert.equal(headers["Accept-Encoding"], "gzip, deflate, br");
  assert.equal(headers["X-Stainless-OS"], "Linux");
  assert.equal(headers["X-Stainless-Runtime"], "node");
  assert.ok(headers["x-client-request-id"]);
  // The request lowers the model's 128k ceiling to the 64k OAuth cap.
  assert.equal(json.max_tokens, 64000);
  assert.match(json.metadata.user_id, /^user_[0-9a-f]{64}_account_/);
});

test("the composed OAuth beta header never advertises 1M context", () => {
  // fingerprint.test.mjs pins the profile arrays. Here the composed header never carries a 1M beta.
  const { betas, headers } = buildAnthropicRequest(base());
  assert.equal(headers["anthropic-beta"], betas);
  assert.ok(betas.startsWith("claude-code-20250219"));
  assert.ok(!betas.includes("1m"), "no 1M-context beta on OAuth");
});

test("OAuth system carries the billing header and the Cowork identity, not the harness prompt", () => {
  const { json } = wire({ systemPrompt: "You are DeepSeek Harness, a coding agent." });
  assert.equal(json.system.length, 2);
  assert.match(json.system[0].text, /^x-anthropic-billing-header: cc_version=/);
  assert.equal(
    json.system[1].text,
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  );
  assert.equal(json.system[1].cache_control.type, "ephemeral");
});

test("OAuth relocates the harness prompt into a leading <system-reminder> user turn", () => {
  const { json } = wire({ systemPrompt: "You are DeepSeek Harness, a coding agent." });
  const first = json.messages[0];
  assert.equal(first.role, "user");
  assert.ok(Array.isArray(first.content), "user content is a block array so it can carry a marker");
  assert.match(first.content[0].text, /^<system-reminder>\nYou are DeepSeek Harness/);
  assert.equal(json.messages[1].role, "assistant");
  assert.equal(json.messages[1].content[0].text, "Understood.");
  assert.equal(json.messages[1].content[0].cache_control.type, "ephemeral");
  assert.equal(json.messages[2].content[0].text, "hello world");
  // Relocation leaves the original user turn unchanged and gives it the tail breakpoint.
  assert.equal(json.messages.at(-1).content[0].text, "hello world");
  assert.equal(json.messages.at(-1).content[0].cache_control.type, "ephemeral");
});

test("reasoning maps to thinking/output_config: effort on adaptive models, budget below the cap, nothing when off", () => {
  // Adaptive models send effort and no token budget.
  const adaptive = wire({ reasoning: "xhigh" });
  assert.deepEqual(adaptive.json.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(adaptive.json.output_config, { effort: "xhigh" });

  // thinkingLevelMap overrides the default effort ladder. An omitted level falls back as in the
  // port, though the harness's UNSUPPORTED_REASONING_EFFORT gate makes that unreachable.
  const opus55 = wire({ model: OPUS, reasoning: "max" });
  assert.deepEqual(opus55.json.output_config, { effort: "max" });
  const opus46 = wire({ model: OPUS_46, reasoning: "high" });
  assert.deepEqual(opus46.json.output_config, { effort: "high" });

  // Budget models cap thinking below max_tokens.
  const budget = wire({ model: OPUS_45, reasoning: "high" });
  assert.equal(budget.json.thinking.type, "enabled");
  assert.ok(budget.json.thinking.budget_tokens < budget.json.max_tokens);
  assert.ok(budget.json.thinking.budget_tokens >= 1024);

  // Requests without reasoning or with `off` send neither thinking nor effort.
  for (const reasoning of [undefined, "off"]) {
    const idle = wire({ reasoning });
    assert.equal(idle.json.thinking, undefined, `no thinking for ${String(reasoning)}`);
    assert.equal(idle.json.output_config, undefined, `no effort for ${String(reasoning)}`);
  }
});

test("temperature is omitted on adaptive models and while thinking", () => {
  const { json } = wire({ temperature: 0.5 });
  assert.equal(json.temperature, undefined);
  const budget = wire({ model: OPUS_45, reasoning: "high", temperature: 0.5 });
  assert.equal(budget.json.temperature, undefined);
  const idle = wire({ model: OPUS_45, reasoning: "off", temperature: 0.5 });
  assert.equal(idle.json.temperature, 0.5);
});

test("OAuth tool mapping: declared prefix, sanitized ids, parsed arguments", () => {
  const { json } = wire({ messages: toolHistory() });
  const names = json.tools.map((tool) => tool.name);
  assert.deepEqual(names, ["_bash"]);
  assert.equal(json.tools[0].cache_control.type, "ephemeral");
  // Replayed tool_use and result share the sanitized id.
  const assistant = json.messages.find((message) => message.role === "assistant");
  const toolUse = assistant.content.find((block) => block.type === "tool_use");
  assert.equal(toolUse.name, "_bash");
  assert.deepEqual(toolUse.input, { command: "ls" });
  const resultTurn = json.messages.find(
    (message) => Array.isArray(message.content) && message.content[0]?.type === "tool_result",
  );
  assert.equal(resultTurn.content[0].tool_use_id, toolUse.id);

  // Malformed arguments become `{}` and the turn continues.
  const malformed = toolHistory();
  malformed[1].content[1].arguments = "{not json";
  const broken = wire({ messages: malformed }).json;
  const brokenUse = broken.messages
    .find((message) => message.role === "assistant")
    .content.find((block) => block.type === "tool_use");
  assert.deepEqual(brokenUse.input, {});
});

test("text-only tool results keep string content; the enclosing block is the cached tail", () => {
  const { json } = wire({ messages: toolHistory() });
  const result = json.messages.find(
    (message) => Array.isArray(message.content) && message.content[0]?.type === "tool_result",
  );
  assert.equal(result.content[0].content, "a.txt");
  assert.equal(result.content[0].cache_control.type, "ephemeral");
});
test("empty, whitespace-only, and thinking blocks are dropped or never marked", () => {
  // Upstream #39: Anthropic returns 400 when an empty text block gets the tail breakpoint
  // ("cache_control cannot be set for empty text blocks"). userContent drops them first.
  const { json } = wire({
    messages: [
      { role: "user", content: [{ type: "text", text: "" }] },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
  });
  assert.deepEqual(json.messages, [
    {
      role: "user",
      content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }],
    },
  ]);

  // The trim check drops whitespace-only text after joining blocks.
  const whitespace = wire({
    messages: [
      { role: "user", content: [{ type: "text", text: "  " }] },
      { role: "user", content: [{ type: "text", text: "hello world" }] },
    ],
  });
  assert.deepEqual(whitespace.json.messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "hello world", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    },
  ]);

  // An all-empty history serializes to no messages.
  const onlyEmpty = wire({ messages: [{ role: "user", content: [{ type: "text", text: "" }] }] });
  assert.deepEqual(onlyEmpty.json.messages, []);

  // A trailing empty turn is dropped, and the breakpoint moves to the previous block.
  const trailing = wire({
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "hi there" }] },
      { role: "user", content: [{ type: "text", text: "" }] },
    ],
  });
  assert.equal(trailing.json.messages.length, 2);
  assert.equal(trailing.json.messages.at(-1).role, "assistant");
  assert.equal(trailing.json.messages.at(-1).content.at(-1).cache_control.type, "ephemeral");

  // The API-key path keeps a whitespace-only system prompt unmarked. OAuth skips it and sends
  // identity blocks.
  const apiSystem = wire({ oauth: false, apiKey: API_KEY, systemPrompt: "  " });
  assert.deepEqual(apiSystem.json.system, [{ type: "text", text: "  " }]);
  const oauthSystem = wire({ systemPrompt: "  " });
  assert.equal(oauthSystem.json.system.length, 2);
  assert.ok(oauthSystem.json.system.every((block) => block.text !== "  "));

  // A signed thinking block is never a cache breakpoint.
  const reasoning = [{ type: "reasoning", text: "thinking hard", thinkingSignature: "sig-abc" }];
  const replay = toReplayState(reasoning, { stopReason: "stop" });
  const thinking = wire({
    systemPrompt: undefined,
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", source: { replayState: replay }, content: reasoning },
    ],
  });
  const assistant = thinking.json.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.content[0].type, "thinking");
  assert.equal(assistant.content[0].cache_control, undefined);
});

test("the breakpoint layout follows the request shape", () => {
  // The common OAuth request marks the identity block, last tool, relocated prompt, and text tail.
  const common = wire({ systemPrompt: "You are DeepSeek Harness." });
  assert.deepEqual(cacheMarkers(common.json), [
    "system[1]",
    "tools[0]",
    "messages[1].0",
    "messages[2].0",
  ]);

  // The layout shrinks when the tool list or prompt is missing.
  const noTools = wire({ systemPrompt: "You are DeepSeek Harness.", tools: [] });
  assert.deepEqual(cacheMarkers(noTools.json), ["system[1]", "messages[1].0", "messages[2].0"]);
  const noPrompt = wire({ systemPrompt: undefined });
  assert.deepEqual(cacheMarkers(noPrompt.json), ["system[1]", "tools[0]", "messages[0].0"]);
  const neither = wire({ systemPrompt: undefined, tools: [] });
  assert.deepEqual(cacheMarkers(neither.json), ["system[1]", "messages[0].0"]);

  // The ack gets one marker even as the tail. Existing markers are never overwritten.
  const ackOnly = wire({ systemPrompt: "You are DeepSeek Harness.", messages: [], tools: [] });
  assert.deepEqual(cacheMarkers(ackOnly.json), ["system[1]", "messages[1].0"]);
  assert.equal(ackOnly.json.messages[1].content[0].cache_control.type, "ephemeral");
});

test("an image tail is cached on the image block", () => {
  const images = new Map([["a1", { data: "AAAA", mediaType: "image/png" }]]);
  const { json } = wire({
    systemPrompt: undefined,
    messages: [
      {
        role: "user",
        content: [{ type: "image", attachment: { attachmentId: "a1", name: "pic.png" } }],
      },
    ],
    images,
  });
  const last = json.messages.at(-1);
  assert.equal(last.content.at(-1).type, "image");
  assert.equal(last.content.at(-1).cache_control.type, "ephemeral");
});

test("cache TTL defaults to 1h on OAuth and 5m on API keys; the extended-cache beta is withheld", () => {
  const oauthControls = cacheControls(wire({ systemPrompt: "You are DeepSeek Harness." }).json);
  assert.ok(oauthControls.length > 0);
  for (const control of oauthControls) assert.deepEqual(control, { type: "ephemeral", ttl: "1h" });

  const apiControls = cacheControls(
    wire({ oauth: false, apiKey: API_KEY, systemPrompt: "You are DeepSeek Harness." }).json,
  );
  assert.ok(apiControls.length > 0);
  for (const control of apiControls) assert.deepEqual(control, { type: "ephemeral" });

  const forced5m = cacheControls(
    wire({ systemPrompt: "You are DeepSeek Harness.", cacheTtl: "5m" }).json,
  );
  for (const control of forced5m) assert.deepEqual(control, { type: "ephemeral" });

  const forced1hApi = cacheControls(
    wire({
      oauth: false,
      apiKey: API_KEY,
      systemPrompt: "You are DeepSeek Harness.",
      cacheTtl: "1h",
    }).json,
  );
  for (const control of forced1hApi) assert.deepEqual(control, { type: "ephemeral", ttl: "1h" });

  // The extended-cache-ttl beta stays out until a live subscription needs it.
  for (const request of [
    wire({ systemPrompt: "You are DeepSeek Harness." }),
    wire({
      oauth: false,
      apiKey: API_KEY,
      systemPrompt: "You are DeepSeek Harness.",
      cacheTtl: "1h",
    }),
  ]) {
    assert.equal(request.betas.includes("extended-cache-ttl-2025-04-11"), false);
  }
});

/** Deep-copy a value without `cache_control` keys for prefix comparisons. */
function withoutControls(value) {
  return JSON.parse(
    JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item)),
  );
}

/** A system prompt update appended mid-session. */
function promptUpdate(text = "Plan mode is off. You may edit files now.") {
  return { role: "system", source: { kind: "system-prompt" }, content: [{ type: "text", text }] };
}

function assistantReply() {
  return {
    role: "assistant",
    source: { kind: "model", provider: "claude-subscription", model: "claude-opus-5-5" },
    content: [{ type: "text", text: "ok" }],
  };
}

test("a later non-empty system message is rejected on a route without the capability", () => {
  assert.throws(
    () =>
      wire({
        model: OPUS_45,
        oauth: false,
        apiKey: API_KEY,
        messages: [
          ...history(),
          { role: "system", content: [{ type: "text", text: "From now on, be terse." }] },
        ],
      }),
    (error) => error?.code === "UNSUPPORTED_CONTENT" && /claude-opus-4-5/.test(error.message),
  );
});

test("OAuth appends a changed prompt as a <system-reminder> user turn on every model", () => {
  // OAuth handles mid-conversation updates without the documented capability. The subscription wire
  // never sends a `system` role.
  const { json } = wire({ model: OPUS_45, messages: [...history(), promptUpdate()] });
  const reminder = json.messages.at(-1);
  assert.equal(reminder.role, "user");
  assert.match(reminder.content[0].text, /^<system-reminder>\nPlan mode is off\./);
  assert.match(reminder.content[0].text, /<\/system-reminder>$/);
  assert.equal(json.messages.filter((message) => message.role === "system").length, 0);
});

test("a prompt change keeps the cached prefix byte-identical", () => {
  const head = { systemPrompt: "You are DeepSeek Harness.", messages: history() };
  const first = wire(head);
  const changed = wire({
    ...head,
    messages: [
      ...history(),
      assistantReply(),
      promptUpdate(),
      { role: "user", content: [{ type: "text", text: "carry on" }] },
    ],
  });
  // History, identity block, and tools stay byte-identical. Only the unmarked billing header
  // changes through its per-request cch attestation.
  assert.deepEqual(
    withoutControls(changed.json.messages.slice(0, first.json.messages.length)),
    withoutControls(first.json.messages),
  );
  assert.deepEqual(
    withoutControls(changed.json.system.slice(1)),
    withoutControls(first.json.system.slice(1)),
  );
  assert.deepEqual(withoutControls(changed.json.tools), withoutControls(first.json.tools));
  assert.notEqual(changed.json.system[0].text, first.json.system[0].text);
});

test("the appended update participates in the breakpoint budget without exceeding four", () => {
  const common = wire({
    systemPrompt: "You are DeepSeek Harness.",
    messages: [
      ...history(),
      assistantReply(),
      promptUpdate(),
      { role: "user", content: [{ type: "text", text: "carry on" }] },
    ],
  });
  assert.deepEqual(cacheMarkers(common.json), [
    "system[1]",
    "tools[0]",
    "messages[1].0",
    "messages[5].0",
  ]);

  // When the update is the last message, it carries the tail marker.
  const tail = wire({
    systemPrompt: "You are DeepSeek Harness.",
    messages: [...history(), promptUpdate()],
  });
  assert.deepEqual(cacheMarkers(tail.json), [
    "system[1]",
    "tools[0]",
    "messages[1].0",
    "messages[3].0",
  ]);
  assert.match(tail.json.messages[3].content[0].text, /^<system-reminder>/);
});

test("the cch attestation is patched into the body bytes", () => {
  const { body } = buildAnthropicRequest(base({ systemPrompt: "You are DeepSeek Harness." }));
  const json = Buffer.from(body).toString("utf8");
  assert.match(json, /cch=[0-9a-f]{5};/);
  assert.equal(json.includes("cch=00000"), false);
  // A later change, such as added stop sequences, still gets the attestation because patchCch
  // hashes the final serialized bytes.
  const stopped = buildAnthropicRequest(base({ stop: ["END"] }));
  assert.match(Buffer.from(stopped.body).toString("utf8"), /cch=[0-9a-f]{5};/);
});

test("signed thinking blocks replay with their signature", () => {
  const signed = toolHistory();
  signed[1].content.splice(1, 0, {
    type: "reasoning",
    text: "thinking hard",
    thinkingSignature: "sig-abc",
  });
  signed[1].source.replayState = toReplayState(signed[1].content, { stopReason: "stop" });

  const { json } = wire({ messages: signed });
  const assistant = json.messages.find((message) => message.role === "assistant");
  const thinking = assistant.content.find((block) => block.type === "thinking");
  assert.deepEqual(thinking, { type: "thinking", thinking: "thinking hard", signature: "sig-abc" });
});

// Replaying raw reasoning as assistant text can draw a `reasoning_extraction` refusal.
test("reasoning without a signature is dropped, never sent as text", () => {
  const source = { kind: "model", provider: "claude-subscription", model: "claude-opus-5-5" };
  const mixed = [
    { type: "reasoning", text: "private chain of thought" },
    { type: "text", text: "Visible answer" },
  ];
  const reasoningOnly = [{ type: "reasoning", text: "only thinking" }];
  // An interrupted turn has no replay state. A completed one can have state with no signature.
  const replayStates = {
    missing: () => undefined,
    unsigned: (content) => toReplayState(content, { stopReason: "stop" }),
  };
  for (const [name, replayState] of Object.entries(replayStates)) {
    const turn = (content) => ({
      role: "assistant",
      source: { ...source, replayState: replayState(content) },
      content,
    });
    const { json } = wire({
      messages: [
        ...history(),
        turn(mixed),
        { role: "user", content: [{ type: "text", text: "go on" }] },
        turn(reasoningOnly),
      ],
    });
    assert.deepEqual(
      json.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
      [[{ type: "text", text: "Visible answer" }]],
      `${name} replay state`,
    );
  }
});

test("replay state round-trips and rejects foreign envelopes", () => {
  const content = [
    { type: "reasoning", text: "think", thinkingSignature: "sig" },
    { type: "text", text: "answer" },
  ];
  const state = toReplayState(content, { stopReason: "stop", responseId: "msg_1" });
  assert.equal(readReplayState(state).response.responseId, "msg_1");
  assert.equal(readReplayState(state).blocks[0].thinkingSignature, "sig");
  assert.equal(readReplayState({ kind: "other", version: 1 }), undefined);
  assert.equal(readReplayState({ kind: "claude-subscription", version: 99 }), undefined);
  assert.equal(readReplayState(null), undefined);
  // A foreign adapter's state must not restore a signature.
  assert.equal(
    readReplayState({
      kind: "another-adapter",
      version: 2,
      response: {},
      blocks: [{ type: "reasoning" }],
    }),
    undefined,
  );
});

test("a foreign replay envelope never restores a signature through the wire", () => {
  const foreign = {
    kind: "another-adapter",
    version: 1,
    response: { stopReason: "stop" },
    blocks: [{ type: "reasoning", text: "thinking hard", thinkingSignature: "sig-foreign" }],
  };
  const { json } = wire({
    messages: [
      ...history(),
      {
        role: "assistant",
        source: { kind: "model", provider: "other", model: "other", replayState: foreign },
        content: [
          { type: "reasoning", text: "thinking hard", thinkingSignature: "sig-foreign" },
          { type: "text", text: "answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "go on" }] },
    ],
  });
  assert.deepEqual(
    json.messages.find((message) => message.role === "assistant").content,
    [{ type: "text", text: "answer" }],
    "the foreign reasoning is dropped",
  );
});

test("model-level headers may add keys but never clobber the fingerprint", () => {
  const { headers } = buildAnthropicRequest(
    base({ modelHeaders: { "X-Custom": "1", "user-agent": "evil" } }),
  );
  assert.equal(headers["X-Custom"], "1");
  assert.equal(headers["User-Agent"], coworkUserAgent);
});

// ---- API-key path ----

test("API-key requests keep the plain Anthropic shape", () => {
  const { headers, json } = wire({
    oauth: false,
    apiKey: API_KEY,
    systemPrompt: "You are DeepSeek Harness.",
  });
  assert.equal(headers["X-Api-Key"], API_KEY);
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers["x-app"], undefined);
  assert.equal(headers["User-Agent"], undefined, "the adapter adds the attribution UA");
  assert.equal(json.max_tokens, OPUS.maxTokens, "full model ceiling");
  assert.equal(json.metadata, undefined);
  assert.equal(json.system.length, 1);
  assert.equal(json.system[0].text, "You are DeepSeek Harness.");
  assert.equal(json.tools[0].name, "bash", "tools ride along unprefixed");

  // The API path applies no prefix, so replays stay unprefixed.
  const replay = wire({ oauth: false, apiKey: API_KEY, messages: toolHistory() });
  assert.deepEqual(
    replay.json.tools.map((tool) => tool.name),
    ["bash"],
  );
  const assistant = replay.json.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.content.find((block) => block.type === "tool_use").name, "bash");
  assert.equal(replay.json.messages[0].content[0].text, "list files");
});

test("extraBetas append to the beta header on both credential paths", () => {
  // Without extras, the API-key beta header is omitted.
  const bare = buildAnthropicRequest(base({ oauth: false, apiKey: API_KEY }));
  assert.equal(bare.betas, "");
  assert.equal(bare.headers["anthropic-beta"], undefined);
  // OAuth appends extras after the pinned Cowork profile and deduplicates.
  const oauth = buildAnthropicRequest(
    base({ extraBetas: ["experimental-thing", "effort-2025-11-24"] }),
  );
  assert.ok(oauth.betas.startsWith("claude-code-20250219"));
  assert.ok(oauth.betas.endsWith("experimental-thing"));
  assert.equal(
    oauth.betas.split(",").filter((beta) => beta === "effort-2025-11-24").length,
    1,
    "deduplicated",
  );
  // On API-key requests, extras form the whole header.
  const apiKey = buildAnthropicRequest(
    base({ oauth: false, apiKey: API_KEY, extraBetas: ["experimental-thing"] }),
  );
  assert.equal(apiKey.betas, "experimental-thing");
  assert.equal(apiKey.headers["anthropic-beta"], "experimental-thing");
});

// ---- system prompt handling ----

test("splitSystemPrompt prefers options.system and folds a leading system message", () => {
  const options = {
    system: "explicit",
    messages: [{ role: "system", content: [{ type: "text", text: "leading" }] }],
  };
  assert.deepEqual(splitSystemPrompt(options), { systemPrompt: "explicit", messages: [] });
  const folded = splitSystemPrompt({
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: "leading" },
          { type: "text", text: " prompt" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
  });
  assert.equal(folded.systemPrompt, "leading prompt");
  assert.equal(folded.messages.length, 1);
});

// ---- text sanitization ----

test("text is sanitized without damaging valid text: non-BMP survives, lone surrogates are replaced", () => {
  // Non-BMP text survives on both credential paths.
  for (const oauth of [true, false]) {
    const { json } = wire({
      oauth,
      apiKey: oauth ? OAUTH_KEY : API_KEY,
      systemPrompt: "You are 🎉 DeepSeek Harness.",
      messages: [
        { role: "user", content: [{ type: "text", text: "hello 🎉 world" }] },
        { role: "assistant", content: [{ type: "text", text: "hi 🧑 there" }] },
      ],
    });
    const serialized = JSON.stringify(json);
    assert.ok(
      serialized.includes("🎉"),
      `emoji survives on the ${oauth ? "OAuth" : "API-key"} path`,
    );
    assert.equal(serialized.includes("\uFFFD\uFFFD"), false, "no doubled replacement characters");
  }

  // Lone surrogates become one U+FFFD each. A valid pair stays intact as 🎉.
  const { json } = wire({
    messages: [{ role: "user", content: [{ type: "text", text: "\uD800ok🎉\uDC00" }] }],
  });
  assert.equal(json.messages.at(-1).content[0].text, "\uFFFDok🎉\uFFFD");

  // Attachment labels are user-visible strings too.
  const images = new Map([["att-1", { data: "aGk=", mediaType: "image/png" }]]);
  const labelled = wire({
    images,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", attachment: { attachmentId: "att-1", name: "report \uD800 final.png" } },
        ],
      },
    ],
  });
  const serialized = JSON.stringify(labelled.json);
  assert.ok(
    serialized.includes("report \uFFFD final.png"),
    "the label carries the replacement character",
  );
  assert.equal(serialized.includes("\\ud800"), false, "no lone-surrogate escape reaches the body");
});

// ---- thinking and output limits ----

test("a thinking request needs room for its budget; a tiny cap fails fast or clamps", () => {
  for (const maxTokens of [512, 1024]) {
    assert.throws(
      () => buildAnthropicRequest(base({ model: OPUS_45, reasoning: "high", maxTokens })),
      /no room for thinking/,
    );
    assert.throws(
      () =>
        buildAnthropicRequest(
          base({ model: OPUS_45, reasoning: "high", maxTokens, oauth: false, apiKey: API_KEY }),
        ),
      /no room for thinking/,
    );
  }

  // At the smallest workable cap, the thinking budget clamps below max_tokens.
  const smallest = wire({ model: OPUS_45, reasoning: "high", maxTokens: 1025 });
  assert.equal(smallest.json.thinking.budget_tokens, 1024);
  assert.ok(smallest.json.thinking.budget_tokens < smallest.json.max_tokens);

  // Adaptive models and `off` need no budget, so a tiny cap is not an error.
  const adaptive = wire({ reasoning: "high", maxTokens: 512 });
  assert.deepEqual(adaptive.json.thinking, { type: "adaptive", display: "summarized" });
  const off = wire({ model: OPUS_45, reasoning: "off", maxTokens: 512 });
  assert.equal(off.json.thinking, undefined);
});

// ---- stop sequences ----

test("stop sequences map to stop_sequences on both paths; an absent or empty list emits none", () => {
  for (const oauth of [true, false]) {
    const { json } = wire({ oauth, apiKey: oauth ? OAUTH_KEY : API_KEY, stop: ["END", "STOP"] });
    assert.deepEqual(json.stop_sequences, ["END", "STOP"]);
  }
  assert.equal(wire().json.stop_sequences, undefined);
  assert.equal(wire({ stop: [] }).json.stop_sequences, undefined);
});

const schemaFor = (parameters) =>
  wire({ tools: [{ name: "t", description: "t", parameters }] }).json.tools[0].input_schema;

test("root definitions travel with the properties that reference them", () => {
  for (const key of ["$defs", "definitions"]) {
    const ref = `#/${key}/P`;
    const defs = { P: { type: "object", properties: { next: { $ref: ref } } } };
    const sent = schemaFor({
      type: "object",
      properties: { p: { $ref: ref } },
      required: ["p"],
      [key]: defs,
    });
    assert.deepEqual(sent[key], defs);
  }
});

test("a schema without definitions gains none, and root combinators never go out", () => {
  const sent = schemaFor({
    type: "object",
    properties: {},
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
    anyOf: [{ required: ["a"] }],
    oneOf: [{ required: ["a"] }],
    allOf: [{ required: ["a"] }],
  });
  assert.deepStrictEqual(sent, { type: "object", properties: {}, required: [] });
});

test("replayed tool names match the declarations, including names that start with `_`", () => {
  const replay = (declared, stored) => {
    const messages = toolHistory();
    messages[1].content[1].name = stored;
    const tools = declared.map((name) => ({ name, description: name, parameters: {} }));
    return wire({ messages, tools })
      .json.messages.flatMap((message) => message.content)
      .find((block) => block.type === "tool_use").name;
  };
  for (const [declared, stored, expected] of [
    [["_x"], "_x", "__x"],
    [["__x"], "__x", "___x"],
    [["x", "_x"], "x", "_x"],
    [["x", "_x"], "_x", "__x"],
    [["x"], "_x", "_x"], // legacy prefixed history
    [["_x"], "__x", "__x"], // legacy prefixed history of `_x`
    [[], "_x", "__x"], // the tool is gone
    [[], "x", "_x"],
  ]) {
    assert.equal(replay(declared, stored), expected, `${stored} with [${declared}]`);
  }
});
