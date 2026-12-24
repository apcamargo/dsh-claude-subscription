/**
 * Adapter and OAuth login integration tests against mock servers, with an in-memory credential
 * store.
 * @module test/integration.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { ALLOWANCE_429_BODY } from "./fixtures.mjs";
import { createAdapter } from "../lib/adapter.js";
import { LlmError, attributionHeaders } from "@deepseek-ai/dsh-llm";
import {
  allocateRoute,
  createGrantManager,
  hashRoute,
  identityOf,
  jsonImage,
  keyOf,
  routeOf,
  readStoredCredential,
  sameAccount,
} from "../lib/credentials.js";
import { CALLBACK_PORT, exchangeCode, login, refreshGrant } from "../lib/oauth.js";

/** In-memory store shaped like `ctx.credentials`. */
function memoryStore() {
  const records = new Map();
  return {
    async readRecord(key) {
      return records.get(key);
    },
    async listRecords() {
      return [...records].map(([key, record]) => ({ key, kind: record.kind }));
    },
    async modifyRecord(key, mutate) {
      // As in the real store, undefined declines the write.
      const current = records.get(key);
      const next = await mutate(current);
      if (next === undefined) return current;
      records.set(key, next);
      return next;
    },
    async deleteRecord(key) {
      records.delete(key);
    },
  };
}

function fakeCtx() {
  const services = new Map();
  return {
    get(name) {
      return services.get(name);
    },
    setService(name, service) {
      services.set(name, service);
    },
  };
}

const GRANT = {
  access: "sk-ant-oat01-example",
  refresh: "refresh-1",
  expires: Date.now() + 60 * 60 * 1000,
  email: "dev@example.com",
  orgName: "Example Org",
};

const ROUTE = hashRoute(identityOf(GRANT));
const KEY = keyOf(ROUTE);

/** Tests replace only the adapter's quota-exhaustion callback. */
function setup(overrides = {}, { onQuotaExhausted, entry } = {}) {
  const ctx = fakeCtx();
  const store = memoryStore();
  ctx.setService("credentials", store);
  const refreshed = [];
  const grants = createGrantManager({
    ctx,
    refresh: async (grant) => {
      refreshed.push(grant.refresh);
      return { ...grant, access: `${grant.access}-next`, expires: Date.now() + 3600_000 };
    },
    ...overrides,
  });
  const config = {
    debug: false,
    extraBetas: [],
    catalog: {
      accounts: {
        [ROUTE]: {
          fetchedAt: Date.now(),
          models: [
            {
              id: "claude-opus-5-5",
              name: "Opus 5.5",
              contextWindow: 1_000_000,
              maxTokens: 128_000,
              effortLevels: ["low", "medium", "high", "xhigh", "max"],
              defaultEffort: "medium",
            },
            {
              id: "claude-sonnet-4-5",
              name: "Sonnet 4.5",
              contextWindow: 200_000,
              maxTokens: 64_000,
            },
            {
              id: "claude-haiku-4-5",
              name: "Haiku 4.5",
              contextWindow: 200_000,
              maxTokens: 64_000,
            },
          ],
        },
      },
    },
  };
  const adapter = createAdapter({
    route: ROUTE,
    grants,
    config,
    debug: () => {},
    ctx,
    onQuotaExhausted,
    entry,
  });
  return { ctx, store, grants, adapter, refreshed, config };
}

test("a missing Claude sign-in says which account to sign in, when the email is known", async () => {
  const account = () => ({
    route: ROUTE,
    kind: "account",
    name: "Claude Pro (dev@example.com)",
    email: "dev@example.com",
    status: "needsReauth",
    others: 0,
  });
  const { adapter } = setup({}, { entry: account });
  await assert.rejects(adapter.prepareCall(ROUTE, "claude-opus-5-5", undefined), (error) => {
    assert.equal(error.code, "MISSING_CREDENTIAL");
    assert.equal(
      error.message,
      "No Claude sign-in is stored for dev@example.com. Run /claude-login dev@example.com to sign in.",
    );
    return true;
  });
});

test("a refused refresh reports an actionable sign-in error, not the raw token endpoint body", async () => {
  const { store, grants, adapter } = setup({
    refresh: async () => {
      throw Object.assign(
        new Error(
          'HTTP 400: {"error":"invalid_grant","error_description":"Refresh token expired"}',
        ),
        { status: 400, oauthError: "invalid_grant" },
      );
    },
  });
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: { ...GRANT, expires: Date.now() - 1000 },
  }));

  await assert.rejects(adapter.prepareCall(ROUTE, "claude-opus-5-5", undefined), (error) => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.code, "ACCOUNT_TOKEN_INVALID");
    assert.equal(
      error.message,
      "Your Claude sign-in for dev@example.com has expired or was revoked. Run /claude-login dev@example.com to sign in again.",
    );
    assert.doesNotMatch(error.message, /HTTP 400|invalid_grant|Refresh token/);
    return true;
  });
  assert.equal((await grants.listAccounts())[0].needsReauth, true);
});

test("an OAuth 401 gets one forced refresh and never becomes durable proof by itself", async () => {
  const account = () => ({
    route: ROUTE,
    kind: "account",
    name: "Claude Pro (dev@example.com)",
    email: "dev@example.com",
    status: "signedIn",
    others: 0,
  });
  const { store, grants, adapter, config, refreshed } = setup({}, { entry: account });
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));
  const server = http.createServer((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: { type: "authentication_error", message: "OAuth token expired" },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.ok(error instanceof LlmError);
        assert.equal(error.code, "AUTH");
        assert.match(error.message, /rejected the saved sign-in/);
        return true;
      },
    );
    assert.equal(refreshed.length, 1, "the rejected access token was refreshed once");
    assert.equal((await grants.listAccounts())[0].needsReauth, false);
  } finally {
    server.close();
  }
});

test("a forced refresh refused with invalid_grant ends as a durable sign-in error", async () => {
  const account = () => ({
    route: ROUTE,
    kind: "account",
    name: "Claude Pro (dev@example.com)",
    email: "dev@example.com",
    status: "signedIn",
    others: 0,
  });
  const { store, grants, adapter, config } = setup(
    {
      refresh: async () => {
        throw Object.assign(new Error("invalid_grant"), {
          status: 400,
          oauthError: "invalid_grant",
        });
      },
    },
    { entry: account },
  );
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));
  const server = http.createServer((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.equal(error.code, "ACCOUNT_TOKEN_INVALID");
        assert.match(error.message, /expired or was revoked/);
        return true;
      },
    );
    assert.equal((await grants.listAccounts())[0].needsReauth, true);
  } finally {
    server.close();
  }
});

test("an OAuth 403 policy rejection neither refreshes nor asks for a new sign-in", async () => {
  const account = () => ({
    route: ROUTE,
    kind: "account",
    name: "Claude Pro (dev@example.com)",
    email: "dev@example.com",
    status: "signedIn",
    others: 0,
  });
  const { store, grants, adapter, config, refreshed } = setup({}, { entry: account });
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));
  const server = http.createServer((req, res) => {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "permission_error",
          message: "OAuth authentication is not allowed for this organization",
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.ok(error instanceof LlmError);
        assert.equal(error.code, "AUTH");
        assert.match(error.message, /not allowed for this organization/);
        return true;
      },
    );
    assert.equal(refreshed.length, 0);
    assert.equal((await grants.listAccounts())[0].needsReauth, false);
  } finally {
    server.close();
  }
});

test("an API-key 401 still uses the native AUTH code and copy", async () => {
  const { store, adapter, config, refreshed } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));
  const server = http.createServer((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { message: "invalid x-api-key" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.equal(error.code, "AUTH");
        assert.match(error.message, /^Anthropic API error 401: /);
        assert.match(error.message, /invalid x-api-key/);
        assert.doesNotMatch(error.message, /rejected the saved sign-in/);
        return true;
      },
    );
    assert.deepEqual(refreshed, [], "an API key has no sign-in to refresh");
  } finally {
    server.close();
  }
});

test("an API-key request carries the harness attribution headers", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));
  let observed;
  const server = http.createServer((req, res) => {
    observed = req.headers;
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream({
        provider: ROUTE,
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      })) {
      }
    });
    for (const [name, value] of Object.entries(attributionHeaders())) {
      assert.equal(observed[name.toLowerCase()], value, name);
    }
  } finally {
    server.close();
  }
});

test("prepareCall declares in-history on OAuth for every model, and never on an API key", async () => {
  const oauth = setup();
  await oauth.store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));
  for (const model of ["claude-opus-5-5", "claude-sonnet-4-5"]) {
    const prepared = await oauth.adapter.prepareCall(ROUTE, model, undefined);
    assert.equal(prepared.model.systemPromptUpdate, "in-history", `${model} on OAuth`);
  }
  // prepareCall alone adds systemPromptUpdate on OAuth. The catalog omits it.
  assert.equal(
    oauth.adapter.resolveModel(ROUTE, "claude-sonnet-4-5").systemPromptUpdate,
    undefined,
  );

  const apiKey = setup();
  await apiKey.store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));
  for (const model of ["claude-opus-5-5", "claude-sonnet-4-5"]) {
    assert.equal(
      (await apiKey.adapter.prepareCall(ROUTE, model, undefined)).model.systemPromptUpdate,
      undefined,
      `${model} on an API key`,
    );
  }

  // systemPromptUpdates disables it in resolveModel and prepareCall.
  oauth.config.systemPromptUpdates = false;
  assert.equal(
    (await oauth.adapter.prepareCall(ROUTE, "claude-opus-5-5", undefined)).model.systemPromptUpdate,
    undefined,
  );
  assert.equal(oauth.adapter.resolveModel(ROUTE, "claude-opus-5-5").systemPromptUpdate, undefined);
});

test("imageRequestTarget reports the projection the wire actually sends", () => {
  const { adapter } = setup();
  // This route downscales, overriding dsh-llm 0.2.1's normalized passthrough default. A 48MP source
  // lands at 4.19 megapixels, with a 1 MiB byte cap.
  const huge = { attachmentId: "a1", width: 8000, height: 6000, bytes: 5_000_000 };
  const target = adapter.imageRequestTarget(ROUTE, "claude-opus-5-5", huge);
  assert.ok(
    target.width * target.height <= 4194304,
    `${target.width}x${target.height} exceeds the pixel budget`,
  );
  assert.ok(
    target.width < huge.width && target.height < huge.height,
    "an oversized source must be downscaled",
  );
  assert.equal(target.maxImageBytes, 1048576);
  assert.equal(target.imageTargetBytes, 1048576);
  const small = { attachmentId: "a2", width: 640, height: 480, bytes: 90_000 };
  assert.deepEqual(adapter.imageRequestTarget(ROUTE, "claude-opus-5-5", small), {
    width: 640,
    height: 480,
    maxImageBytes: 1048576,
    imageTargetBytes: 1048576,
  });
});

test("imageRequestTarget caps the long edge for tall and wide images", () => {
  const { adapter } = setup();
  // Each fits the pixel budget but exceeds the 3000px side limit.
  for (const [width, height] of [
    [1000, 4000],
    [4000, 1000],
    [20000, 200],
  ]) {
    const target = adapter.imageRequestTarget(ROUTE, "claude-opus-5-5", {
      attachmentId: `a-${width}x${height}`,
      width,
      height,
      bytes: 1_000_000,
    });
    assert.ok(
      Math.max(target.width, target.height) <= 3000,
      `${width}x${height} became ${target.width}x${target.height}`,
    );
  }
});

test("a stored OAuth grant resolves and streams against a local mock", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));

  const observed = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      observed.headers = req.headers;
      observed.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          `event: message_start`,
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 0 } } })}`,
          ``,
          `event: content_block_start`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } })}`,
          ``,
          `event: content_block_delta`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}`,
          ``,
          `event: content_block_stop`,
          `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
          ``,
          `event: content_block_start`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_int1", name: "_bash" } })}`,
          ``,
          `event: content_block_delta`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } })}`,
          ``,
          `event: content_block_stop`,
          `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
          ``,
          `event: message_delta`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}`,
          ``,
          `event: message_stop`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
          ``,
        ].join("\n"),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;

  try {
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: ROUTE,
      model: "claude-opus-5-5",
      system: "You are DeepSeek Harness.",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      tools: [
        {
          name: "bash",
          description: "Run a shell command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      ],
    })) {
      chunks.push(chunk);
    }
    assert.equal(chunks.at(-1).reason.kind, "tool-calls");
    assert.equal(chunks.at(-2).type, "usage");
    // Node lowercases observed request headers.
    assert.equal(observed.headers["x-app"], "cli");
    assert.match(observed.headers["user-agent"], /^claude-cli\//);
    assert.match(observed.headers["anthropic-beta"], /claude-code-20250219/);
    assert.match(observed.headers.authorization, /^Bearer sk-ant-oat01-example$/);
    assert.match(observed.body.metadata.user_id, /^user_[0-9a-f]{64}_account_/);
    assert.equal(observed.body.system[0].text.startsWith("x-anthropic-billing-header:"), true);
    assert.equal(
      observed.body.system[1].text,
      "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    );
    assert.match(
      observed.body.messages[0].content[0].text,
      /^<system-reminder>\nYou are DeepSeek Harness\./,
    );
    assert.equal(observed.body.max_tokens, 64000);
    assert.match(observed.body.system[0].text, /cch=[0-9a-f]{5};/);
    // The wire name is `_bash`. Streamed calls use the harness name so dispatch never sees the
    // prefix.
    assert.deepEqual(
      observed.body.tools.map((tool) => tool.name),
      ["_bash"],
    );
    const end = chunks.find(
      (chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call",
    );
    assert.equal(end.block.name, "bash");
    assert.equal(end.block.id, "toolu_int1");
  } finally {
    server.close();
  }
});

test("a mid-stream connection reset classifies as TRANSPORT, not UNKNOWN", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      [
        `event: message_start`,
        `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 0 } } })}`,
        ``,
      ].join("\n"),
    );
    // Destroy the socket without ending the response so the body read fails.
    setTimeout(() => res.destroy(), 10);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;

  try {
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => error.code === "TRANSPORT",
    );
  } finally {
    server.close();
  }
});

test("an error event inside the stream keeps its class and names the plugin", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const error = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
    res.end(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.ok(error instanceof LlmError);
        assert.equal(error.code, "SERVER");
        assert.equal(error.message, "claude-subscription: Overloaded");
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test("a stale-consent 400 surfaces a re-login hint without changing its class", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));

  // Anthropic's stale-consent error for grants predating the current OAuth scope. Its wording
  // matches no quota or auth rule, so it stays INVALID_REQUEST. The adapter appends a hint.
  const server = http.createServer((req, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Third-party apps now draw from your extra usage, not your plan limits.",
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;

  try {
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => {
        assert.equal(error.code, "INVALID_REQUEST");
        assert.match(error.message, /Third-party apps now draw/);
        assert.match(error.message, /run \/claude-login and sign in again/);
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test("an account 429 preserves Retry-After and is terminal only beyond the throttle floor", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));

  for (const { retryAfter, expectedCode, retryAfterMs } of [
    { retryAfter: "7200", expectedCode: "QUOTA", retryAfterMs: 7_200_000 },
    { retryAfter: "30", expectedCode: "RATE_LIMIT", retryAfterMs: 30_000 },
  ]) {
    const server = http.createServer((req, res) => {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": retryAfter });
      res.end(ALLOWANCE_429_BODY);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    config.baseUrl = `http://127.0.0.1:${port}`;

    try {
      await assert.rejects(
        async () => {
          for await (const chunk of adapter.stream({
            provider: ROUTE,
            model: "claude-opus-5-5",
            messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          })) {
          }
        },
        (error) => {
          assert.equal(error.code, expectedCode);
          assert.equal(error.failure.status, 429);
          assert.equal(error.failure.providerRetryAfterMs, retryAfterMs);
          return true;
        },
      );
    } finally {
      server.close();
    }
  }
});

test("an API-key route's quota failure does not report account exhaustion", async () => {
  const exhausted = [];
  const { store, adapter, config } = setup({}, { onQuotaExhausted: () => exhausted.push(true) });
  await store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));

  // API-key quota failures still classify QUOTA. An API key has no allowance window for the modal,
  // so onQuotaExhausted cannot fire.
  const server = http.createServer((req, res) => {
    res.writeHead(429, {
      "Content-Type": "application/json",
      "Retry-After": "7200",
    });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "billing_error",
          message: "Your credit balance is too low to access the Anthropic API.",
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;

  try {
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          provider: ROUTE,
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        })) {
        }
      },
      (error) => error.code === "QUOTA",
    );
  } finally {
    server.close();
  }
  assert.deepEqual(exhausted, []);
});

test("a mid-stream abort fails as ABORTED", async () => {
  const { store, adapter, config } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: GRANT }));

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      [
        `event: message_start`,
        `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 0 } } })}`,
        ``,
      ].join("\n"),
    );
    // The response never ends, so the caller's abort must break the read.
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.baseUrl = `http://127.0.0.1:${port}`;

  const controller = new AbortController();
  const streamed = (async () => {
    for await (const chunk of adapter.stream({
      provider: ROUTE,
      model: "claude-opus-5-5",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      signal: controller.signal,
    })) {
    }
  })();
  setTimeout(() => controller.abort(), 20);
  try {
    await assert.rejects(streamed, (error) => error.code === "ABORTED");
  } finally {
    server.close();
  }
});

test("an expired grant refreshes exactly once under concurrent streams", async () => {
  const { store, grants, refreshed } = setup();
  const stale = { ...GRANT, access: "sk-ant-oat01-stale", expires: Date.now() - 1000 };
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: stale }));

  const [first, second] = await Promise.all([
    grants.resolve({ route: ROUTE }),
    grants.resolve({ route: ROUTE }),
  ]);
  assert.equal(first.apiKey, "sk-ant-oat01-stale-next");
  assert.equal(second.apiKey, first.apiKey, "both callers share one refresh");
  assert.deepEqual(refreshed, ["refresh-1"], "exactly one network refresh");

  const stored = readStoredCredential(await store.readRecord(KEY));
  assert.equal(stored.grant.access, "sk-ant-oat01-stale-next");
  assert.ok(stored.grant.expires > Date.now() + 30 * 60 * 1000);
});

test("a logout during an in-flight refresh is not resurrected", async () => {
  let releaseRefresh;
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  const { store, grants } = setup({
    refresh: async (grant) => {
      await gate;
      return { ...grant, access: `${grant.access}-next`, expires: Date.now() + 3600_000 };
    },
  });
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: { ...GRANT, expires: Date.now() - 1000 },
  }));

  const pending = grants.resolve({ route: ROUTE });
  await store.deleteRecord(KEY); // the user logs out mid-refresh
  releaseRefresh();

  const credential = await pending;
  // The in-flight request gets the fresh token, but the deletion stands. A refresh must never
  // restore a logged-out credential.
  assert.equal(credential.oauth, true);
  assert.equal(credential.apiKey, "sk-ant-oat01-example-next");
  assert.equal(await store.readRecord(KEY), undefined);
});

test("a concurrently rotated grant wins over the in-flight refresh", async () => {
  let releaseRefresh;
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  const { store, grants } = setup({
    refresh: async (grant) => {
      await gate;
      return { ...grant, access: `${grant.access}-next`, expires: Date.now() + 3600_000 };
    },
  });
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: { ...GRANT, refresh: "r1", expires: Date.now() - 1000 },
  }));

  const pending = grants.resolve({ route: ROUTE });
  // Another process rotates the token during the refresh.
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: {
      ...GRANT,
      access: "sk-ant-oat01-rotated",
      refresh: "r2",
      expires: Date.now() + 3600_000,
    },
  }));
  releaseRefresh();

  const credential = await pending;
  assert.equal(
    credential.apiKey,
    "sk-ant-oat01-rotated",
    "the rotation wins; the stale write is declined",
  );
  assert.equal(readStoredCredential(await store.readRecord(KEY)).grant.refresh, "r2");
});

test("an aborted caller starts no refresh work", async () => {
  const { store, grants, refreshed } = setup();
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: { ...GRANT, expires: Date.now() - 1000 },
  }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(grants.resolve({ route: ROUTE, signal: controller.signal }));
  assert.deepEqual(refreshed, [], "no network refresh for an aborted caller");
  assert.equal(
    readStoredCredential(await store.readRecord(KEY)).grant.access,
    GRANT.access,
    "nothing committed",
  );
});

test("a dropped resolve() promise never surfaces as an unhandled rejection", async () => {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const { store, grants } = setup({
      refresh: async () => {
        throw new Error("refresh failed");
      },
    });
    await store.modifyRecord(KEY, () => ({
      kind: "grant",
      payload: { ...GRANT, expires: Date.now() - 1000 },
    }));
    grants.resolve({ route: ROUTE }); // deliberately unawaited: the caller dropped the promise
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("a failing store surfaces delete errors instead of a silent success", async () => {
  const { ctx, grants } = setup();
  const failing = memoryStore();
  failing.deleteRecord = async () => {
    throw new Error("credentials-local is disposed: cannot delete");
  };
  ctx.setService("credentials", failing);
  await assert.rejects(grants.deleteCredential(ROUTE), /disposed/);
});

test("a stored api-key record takes the non-OAuth path without refresh", async () => {
  const { store, grants, refreshed, adapter } = setup();
  await store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));
  const credential = await grants.resolve({ route: ROUTE });
  assert.deepEqual(credential, { oauth: false, apiKey: "sk-ant-api03-example" });
  assert.equal(refreshed.length, 0);
  const prepared = await adapter.prepareCall(ROUTE, "claude-haiku-4-5", undefined);
  assert.equal(prepared.model.id, "claude-haiku-4-5");
});

test("describe reads one account's identity and flags per route", async () => {
  const { store, grants } = setup();
  assert.deepEqual(await grants.describe(ROUTE), { configured: false, route: ROUTE });
  // An API-key record has no identity.
  await store.modifyRecord(KEY, () => ({ kind: "api-key", key: "sk-ant-api03-example" }));
  const apiKeyAccount = await grants.describe(ROUTE);
  assert.equal(apiKeyAccount.configured, true);
  assert.equal(apiKeyAccount.oauth, false);
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT, accountId: "acc-1", orgId: "org-1" }),
  }));
  const oauthAccount = await grants.describe(ROUTE);
  assert.equal(oauthAccount.email, "dev@example.com");
  assert.equal(oauthAccount.route, ROUTE);
  const secondKey = "claude-subscription/claude-subscription-111111111111";
  await store.modifyRecord(secondKey, () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT, email: "other@example.com", accountId: "acc-2" }),
  }));
  assert.equal(
    (await grants.describe("claude-subscription-111111111111")).email,
    "other@example.com",
  );
  assert.equal((await grants.describe(ROUTE)).email, "dev@example.com");
});

test("listAccounts lists every record in the scope, in sign-in order", async () => {
  const { store, grants } = setup();
  await store.modifyRecord("claude-subscription/login-staging", () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT }),
  }));
  await store.modifyRecord("claude-subscription/not-a-route", () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT }),
  }));
  await store.modifyRecord(KEY, () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT, addedAt: 200 }),
  }));
  await store.modifyRecord("claude-subscription/claude-subscription-111111111111", () => ({
    kind: "grant",
    payload: jsonImage({ ...GRANT, email: "other@example.com", accountId: "acc-2", addedAt: 100 }),
  }));
  const accounts = await grants.listAccounts();
  // Staging and hand-added foreign ids are not accounts.
  assert.deepEqual(
    accounts.map((account) => account.route),
    ["claude-subscription-111111111111", ROUTE],
  );
  assert.deepEqual(
    accounts.map((account) => account.email),
    ["other@example.com", "dev@example.com"],
  );
});

test("two accounts refresh concurrently, each exactly once (single-flight is per key)", async () => {
  const { store, grants, refreshed } = setup();
  const secondRoute = "claude-subscription-111111111111";
  const stale = { ...GRANT, accountId: "acc-1", refresh: "r-legacy", expires: Date.now() - 1000 };
  const second = {
    ...GRANT,
    accountId: "acc-2",
    email: "other@example.com",
    access: "sk-ant-oat01-other",
    refresh: "r-second",
    expires: Date.now() - 1000,
  };
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: jsonImage(stale) }));
  await store.modifyRecord(`claude-subscription/${secondRoute}`, () => ({
    kind: "grant",
    payload: jsonImage(second),
  }));
  // Both resolves start in one tick. Each key refreshes once, independently.
  const [first, secondResolved] = await Promise.all([
    grants.resolve({ route: ROUTE }),
    grants.resolve({ route: secondRoute }),
  ]);
  assert.equal(first.apiKey, "sk-ant-oat01-example-next");
  assert.equal(secondResolved.apiKey, "sk-ant-oat01-other-next");
  assert.deepEqual(
    [...refreshed].sort(),
    ["r-legacy", "r-second"],
    "each key refreshed exactly once under concurrency",
  );
});

test("only an invalid_grant refusal persists across managers, and a fresh refresh clears it", async () => {
  const store = memoryStore();
  const ctx = fakeCtx();
  ctx.setService("credentials", store);
  let mode = "refused";
  const makeManager = () =>
    createGrantManager({
      ctx,
      refresh: async () => {
        if (mode === "refused")
          throw Object.assign(new Error("invalid_grant"), {
            status: 400,
            oauthError: "invalid_grant",
          });
        if (mode === "client")
          throw Object.assign(new Error("invalid_client"), {
            status: 401,
            oauthError: "invalid_client",
          });
        if (mode === "transient") throw new Error("Anthropic token refresh failed");
        return { ...GRANT, access: "sk-ant-oat01-fresh", expires: Date.now() + 3600_000 };
      },
    });
  let grants = makeManager();
  const stale = () =>
    store.modifyRecord(KEY, () => ({
      kind: "grant",
      payload: jsonImage({ ...GRANT, refresh: "r1", expires: Date.now() - 1000 }),
    }));

  // An offline-style failure has no status and is transient.
  await stale();
  mode = "transient";
  await assert.rejects(grants.resolve({ route: ROUTE }));
  assert.equal(
    (await grants.listAccounts()).find((entry) => entry.route === ROUTE)?.needsReauth,
    false,
    "a message that merely contains HTTP 400 is not a refusal signal",
  );

  // A structured OAuth error unrelated to credentials survives sign-in.
  await stale();
  mode = "client";
  await assert.rejects(grants.resolve({ route: ROUTE }));
  assert.equal(
    (await grants.listAccounts()).find((entry) => entry.route === ROUTE)?.needsReauth,
    false,
  );

  // invalid_grant is a definite refusal. The marker survives a restart.
  await stale();
  mode = "refused";
  await assert.rejects(grants.resolve({ route: ROUTE }));
  assert.equal(
    (await grants.listAccounts()).find((entry) => entry.route === ROUTE)?.needsReauth,
    true,
  );
  grants = makeManager();
  assert.equal(
    (await grants.listAccounts()).find((entry) => entry.route === ROUTE)?.needsReauth,
    true,
  );
  // A marked grant fails fast without calling the token endpoint.
  let refreshes = 0;
  grants = createGrantManager({
    ctx,
    refresh: async () => {
      refreshes += 1;
      return { ...GRANT, access: "unused" };
    },
  });
  await assert.rejects(grants.resolve({ route: ROUTE }), /sign-in for dev@example.com/);
  assert.equal(refreshes, 0);
  // Replacing the grant material clears the marker.
  await stale();
  mode = "ok";
  grants = makeManager();
  await grants.resolve({ route: ROUTE });
  assert.equal(
    (await grants.listAccounts()).find((entry) => entry.route === ROUTE)?.needsReauth,
    false,
  );
});

test("a stale refusal cannot mark a grant another manager already rotated", async () => {
  const store = memoryStore();
  const ctx = fakeCtx();
  ctx.setService("credentials", store);
  let entered;
  const waiting = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const old = { ...GRANT, generation: "old", expires: Date.now() - 1000 };
  await store.modifyRecord(KEY, () => ({ kind: "grant", payload: old }));
  const winner = createGrantManager({
    ctx,
    refresh: async (grant) => ({
      ...grant,
      access: "sk-ant-oat01-winner",
      expires: Date.now() + 3600_000,
    }),
  });
  const stale = createGrantManager({
    ctx,
    refresh: async () => {
      entered();
      await gate;
      throw Object.assign(new Error("invalid_grant"), {
        status: 400,
        oauthError: "invalid_grant",
      });
    },
  });
  const pending = stale.resolve({ route: ROUTE });
  await waiting;
  await winner.resolve({ route: ROUTE });
  release();
  const credential = await pending;
  assert.equal(credential.apiKey, "sk-ant-oat01-winner");
  const restarted = createGrantManager({ ctx, refresh: async () => undefined });
  assert.equal(
    (await restarted.listAccounts()).find((account) => account.route === ROUTE)?.needsReauth,
    false,
  );
});

test("a targeted reconnect refuses a different account and a record that moved meanwhile", async () => {
  const { store, grants } = setup();
  const targetGrant = {
    ...GRANT,
    accountId: "account-1",
    orgId: "org-1",
    generation: "g1",
    reauthRequiredAt: Date.now(),
  };
  const route = hashRoute(identityOf(targetGrant));
  await store.modifyRecord(keyOf(route), () => ({ kind: "grant", payload: targetGrant }));
  const target = await grants.reconnectTarget(route);
  await assert.rejects(
    grants.adopt(
      { ...targetGrant, accountId: "account-2", access: "wrong", generation: "g2" },
      { expected: target },
    ),
    /different Claude account/,
  );
  assert.equal(
    readStoredCredential(await store.readRecord(keyOf(route))).grant.access,
    GRANT.access,
  );
  const replaced = await grants.adopt(
    { ...targetGrant, access: "right", generation: "g2" },
    { expected: target },
  );
  assert.equal(replaced.route, route);
  const stored = readStoredCredential(await store.readRecord(keyOf(route))).grant;
  assert.equal(stored.access, "right");
  assert.equal(
    (await grants.listAccounts()).find((account) => account.route === route)?.needsReauth,
    false,
  );

  // A target captured before another write is stale.
  const stale = await grants.reconnectTarget(route);
  await store.modifyRecord(keyOf(route), () => ({
    kind: "grant",
    payload: { ...stored, access: "moved", generation: "g3" },
  }));
  await assert.rejects(
    grants.adopt({ ...targetGrant, access: "too-late", generation: "g4" }, { expected: stale }),
    /changed while signing in/,
  );
  assert.equal(readStoredCredential(await store.readRecord(keyOf(route))).grant.access, "moved");
});

test("adopt stores a new grant on its hash route and re-sign-ins keep their place", async () => {
  const { store, grants } = setup();
  const first = await grants.adopt(
    jsonImage({ ...GRANT, accountId: "acc-1", orgId: "org-1", addedAt: 5 }),
  );
  assert.equal(first.outcome, "created");
  assert.equal(first.route, "claude-subscription-55ad0696d060");
  // A re-sign-in keeps the route and its sign-in order.
  const again = await grants.adopt(
    jsonImage({ ...GRANT, accountId: "acc-1", orgId: "org-1", access: "sk-ant-oat01-new" }),
  );
  assert.equal(again.route, first.route);
  assert.equal(again.outcome, "refreshed");
  const stored = readStoredCredential(await store.readRecord(keyOf(first.route)));
  assert.equal(stored.grant.access, "sk-ant-oat01-new");
  assert.equal(stored.grant.addedAt, 5);
  const other = await grants.adopt(
    jsonImage({ ...GRANT, accountId: "acc-2", email: "other@example.com" }),
  );
  assert.equal(other.route, "claude-subscription-067d5dc8c55e");
  assert.equal(other.outcome, "created");
});

test("a deleted account is reallocated on re-login: the same hash route, a fresh allocation", async () => {
  const { store, grants } = setup();
  await grants.adopt(jsonImage({ ...GRANT, accountId: "acc-1", email: "one@example.com" }));
  const route = "claude-subscription-067d5dc8c55e";
  await grants.adopt(jsonImage({ ...GRANT, accountId: "acc-2", email: "other@example.com" }));
  await store.deleteRecord(`claude-subscription/${route}`);
  const again = await grants.adopt(
    jsonImage({ ...GRANT, accountId: "acc-2", email: "other@example.com" }),
  );
  assert.equal(again.route, route, "the deterministic hash route is stable");
  assert.equal(again.outcome, "created", "a fresh allocation, not a restore");
});

test("route identity helpers", () => {
  // Only the plugin's route id format yields an account route, not staging or foreign ids.
  assert.equal(routeOf("claude-subscription/login-staging"), undefined);
  assert.equal(
    routeOf("claude-subscription/claude-subscription-111111111111"),
    "claude-subscription-111111111111",
  );
  assert.equal(routeOf("other/claude-subscription"), undefined);
  assert.equal(routeOf("claude-subscription/claude-subscription-xyz"), undefined);
  // Personal and Team accounts can share an id and email. The organization distinguishes them.
  const personal = identityOf({
    accountId: "acc-1",
    orgId: "org-personal",
    email: "Dev@Example.com",
  });
  const team = identityOf({ accountId: "acc-1", orgId: "org-team", email: "dev@example.com" });
  assert.equal(sameAccount(personal, team), false);
  assert.equal(
    sameAccount(personal, identityOf({ accountId: "acc-1", email: "dev@example.com" })),
    true,
    "an org-less side matches on the person",
  );
  // Without account ids, the lowercased email decides identity matches.
  assert.equal(
    sameAccount(identityOf({ email: "A@x.com" }), identityOf({ email: "a@x.com" })),
    true,
  );
  assert.equal(
    sameAccount(identityOf({ email: "a@x.com" }), identityOf({ email: "b@x.com" })),
    false,
  );
  // Matches an independently computed SHA-256 digest.
  assert.equal(hashRoute(personal), "claude-subscription-d35a4913c1da");
  // Grants without an identity get a random route. Others are always hashed, even as the only
  // account.
  const random = allocateRoute({
    identity: {},
    accounts: [{ route: ROUTE, identity: identityOf({ accountId: "acc-1" }) }],
  });
  assert.match(random.route, /^claude-subscription-[0-9a-f]{12}$/);
  assert.equal(random.outcome, "created");
  assert.deepEqual(
    allocateRoute({
      identity: identityOf({ accountId: "a" }),
      accounts: [{ route: "x", identity: identityOf({ accountId: "a" }) }],
    }),
    {
      route: "x",
      outcome: "refreshed",
    },
  );
});

test("exchangeCode translates the token response and captures identity", async () => {
  const originalFetch = globalThis.fetch;
  const tokenBody = {
    access_token: "sk-ant-oat01-new",
    refresh_token: "refresh-2",
    expires_in: 3600,
    account: { uuid: "acc-1", email_address: "dev@example.com" },
    organization: { uuid: "org-1", name: "Example Org" },
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    text: async () => JSON.stringify(tokenBody),
    url,
  });
  try {
    const { grant } = await exchangeCode({
      code: "code-1",
      state: "state-1",
      verifier: "v",
      redirectUri: "http://localhost:54545/callback",
    });
    assert.equal(grant.access, "sk-ant-oat01-new");
    assert.equal(grant.email, "dev@example.com");
    assert.equal(grant.orgId, "org-1");
    assert.ok(grant.expires > Date.now() + 30 * 60 * 1000, "expires is skew-adjusted");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the login flow commits through the session and races paste against the callback", async () => {
  const originalFetch = globalThis.fetch;
  let tokenRequests = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/v1/oauth/token")) {
      tokenRequests += 1;
      const body = JSON.parse(init.body);
      assert.equal(body.grant_type, "authorization_code");
      assert.equal(body.code, "code-from-server");
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            access_token: "sk-ant-oat01-x",
            refresh_token: "r",
            expires_in: 3600,
            account: { uuid: "a", email_address: "e@x.com" },
          }),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const notices = [];
    const session = {
      signal: new AbortController().signal,
      notify: (notice) => notices.push(notice),
      prompt: async () => {
        // The paste attempt resolves only after the callback has already won.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return "code-from-paste";
      },
      commit: async () => {},
    };

    // The mock serves only the token endpoint. Drive the callback server by hand: extract the
    // authorize URL and send the code.
    const loginPromise = login({ session, openBrowser: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(notices.length, 1);
    const authorizeUrl = new URL(notices[0].url);
    assert.equal(authorizeUrl.origin, "https://claude.ai");
    const state = authorizeUrl.searchParams.get("state");
    const callback = await originalFetch(
      `http://127.0.0.1:54545/callback?code=code-from-server&state=${state}`,
    );
    const page = await callback.text();
    assert.match(page, /Authorization successful/);
    assert.match(page, /for e@x\.com is now connected/);
    const grant = await loginPromise;

    assert.equal(tokenRequests, 1);
    assert.equal(grant.access, "sk-ant-oat01-x");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- token responses: fail fast, keep the old grant ----

test("the token endpoints fail fast on a malformed 2xx body, and a refusal carries its status", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // A partial 2xx body must fail, so it cannot become a half-grant.
    for (const body of [
      { refresh_token: "r", expires_in: 3600 },
      { access_token: "sk-ant-oat01-x", expires_in: 3600 },
      { access_token: "sk-ant-oat01-x", refresh_token: "r" },
    ]) {
      globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(body) });
      await assert.rejects(
        exchangeCode({
          code: "c",
          state: "s",
          verifier: "v",
          redirectUri: "http://localhost:54545/callback",
        }),
        /Anthropic token exchange/,
      );
    }

    const grant = { access: "sk-ant-oat01-old", refresh: "r1", expires: Date.now() + 60_000 };
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({ access_token: "sk-ant-oat01-y" }),
    });
    await assert.rejects(refreshGrant(grant), /non-numeric expires_in/);
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({ refresh_token: "r2", expires_in: 3600 }),
    });
    await assert.rejects(refreshGrant(grant), /no access token/);
    // Rotation may omit the refresh token, so the stored one stays.
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({ access_token: "sk-ant-oat01-new", expires_in: 3600 }),
    });
    const next = await refreshGrant(grant);
    assert.equal(next.access, "sk-ant-oat01-new");
    assert.equal(next.refresh, "r1", "an omitted rotation token falls back to the stored one");

    // A refusal carries its status so callers need not parse the message.
    globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => "invalid_grant" });
    await assert.rejects(refreshGrant({ ...GRANT }), (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /HTTP 400/);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refreshGrant only calls the token endpoint and keeps the stored plan", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return {
        ok: true,
        text: async () => JSON.stringify({ access_token: "sk-ant-oat01-new", expires_in: 3600 }),
      };
    };
    const next = await refreshGrant({ ...GRANT, plan: "Pro" });
    assert.deepEqual(
      requested,
      ["https://api.anthropic.com/v1/oauth/token"],
      "no cosmetic profile request on the refresh path",
    );
    assert.equal(
      next.plan,
      "Pro",
      "the stored plan is kept; the mount sweep and the usage engine refresh it",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a malformed refresh response leaves the stored grant intact", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    text: async () =>
      JSON.stringify({
        access_token: "sk-ant-oat01-new",
        refresh_token: "r2",
        expires_in: "later",
      }),
  });
  try {
    const { store, grants } = setup({ refresh: (grant) => refreshGrant(grant) });
    await store.modifyRecord(KEY, () => ({
      kind: "grant",
      payload: { ...GRANT, expires: Date.now() - 1000 },
    }));
    await assert.rejects(grants.resolve({ route: ROUTE }), /non-numeric expires_in/);
    const stored = readStoredCredential(await store.readRecord(KEY));
    assert.equal(stored.grant.access, GRANT.access, "the old grant survives a failed refresh");
    assert.equal((await grants.listAccounts())[0].needsReauth, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the login grant is accepted by a store that rejects undefined JSON members", async () => {
  const originalFetch = globalThis.fetch;
  // Without an organization, some identity members would be undefined. Normalize the payload with
  // `jsonImage` to pass the store's `assertJsonValue`.
  globalThis.fetch = async () => ({
    ok: true,
    text: async () =>
      JSON.stringify({
        access_token: "sk-ant-oat01-x",
        refresh_token: "r",
        expires_in: 3600,
        account: { uuid: "a-1", email_address: "e@x.com" },
      }),
  });
  try {
    const { grant } = await exchangeCode({
      code: "c",
      state: "s",
      verifier: "v",
      redirectUri: "http://localhost:54545/callback",
    });
    const { store, grants } = setup();
    const baseModify = store.modifyRecord;
    store.modifyRecord = (key, mutate) =>
      baseModify(key, async (current) => {
        const next = await mutate(current);
        if (next !== undefined) {
          const rejectUndefined = (value) => {
            if (Array.isArray(value)) value.forEach(rejectUndefined);
            else if (value !== null && typeof value === "object") {
              for (const member of Object.values(value)) {
                if (member === undefined) throw new Error("undefined is not valid JSON");
                rejectUndefined(member);
              }
            }
          };
          rejectUndefined(next);
        }
        return next;
      });
    const adopted = await grants.adopt(grant);
    assert.equal((await grants.listAccounts())[0].email, "e@x.com");
    assert.equal(adopted.route, hashRoute({ accountId: "a-1", email: "e@x.com" }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- OAuth state and callback server ----

test("a callback whose state does not match the login attempt is rejected", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`unexpected token exchange ${url}`);
  };
  try {
    for (const query of ["code=x&state=not-the-state", "code=x"]) {
      let authorizeUrl;
      const session = {
        signal: new AbortController().signal,
        notify: (notice) => {
          authorizeUrl = notice.url;
        },
        // The seam withdraws the losing prompt via its signal. Ignoring the signal leaves that
        // prompt pending.
        prompt: (prompt) =>
          new Promise((_resolve, reject) => {
            prompt.signal?.addEventListener("abort", () => reject(new Error("withdrawn")), {
              once: true,
            });
          }),
        commit: async () => {},
      };
      const loginPromise = login({ session, openBrowser: false });
      // Login rejects when the callback answers, before the fetch resolves. Attach the catch when
      // creating the promise.
      const settled = loginPromise.catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const state = new URL(authorizeUrl).searchParams.get("state");
      assert.ok(state, "the authorize URL carries the state");
      const callback = await originalFetch(`http://127.0.0.1:${CALLBACK_PORT}/callback?${query}`);
      assert.equal(callback.status, 400);
      const error = await settled;
      assert.match(error.message, /state mismatch/);
      await new Promise((resolve) => setTimeout(resolve, 10)); // Let the server close settle.
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a callback without an authorization code gets the error page", async () => {
  let authorizeUrl;
  const session = {
    signal: new AbortController().signal,
    notify: (notice) => {
      authorizeUrl = notice.url;
    },
    prompt: (prompt) =>
      new Promise((_resolve, reject) => {
        prompt.signal?.addEventListener("abort", () => reject(new Error("withdrawn")), {
          once: true,
        });
      }),
    commit: async () => {},
  };
  const loginPromise = login({ session, openBrowser: false });
  const settled = loginPromise.catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const state = new URL(authorizeUrl).searchParams.get("state");
  const callback = await fetch(
    `http://127.0.0.1:${CALLBACK_PORT}/callback?state=${encodeURIComponent(state)}`,
  );
  assert.equal(callback.status, 400);
  const page = await callback.text();
  assert.match(page, /did not include an authorization code/);
  const error = await settled;
  assert.match(error.message, /no authorization code/);
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("a pasted redirect with a mismatched state is rejected; a bare code still works", async () => {
  const originalFetch = globalThis.fetch;
  let tokenCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/v1/oauth/token")) tokenCalls += 1;
    return {
      ok: true,
      url,
      text: async () =>
        JSON.stringify({
          access_token: "sk-ant-oat01-paste",
          refresh_token: "r-paste",
          expires_in: 3600,
          account: { uuid: "a", email_address: "e@x.com" },
        }),
    };
  };
  try {
    const declined = {
      signal: new AbortController().signal,
      notify: () => {},
      prompt: async () => "code-x#wrong-state",
      commit: async () => {},
    };
    await assert.rejects(
      login({ session: declined, openBrowser: false }),
      /Pasted redirect state does not match/,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const accepted = {
      signal: new AbortController().signal,
      notify: () => {},
      prompt: async () => "code-from-server",
      commit: async () => {},
    };
    const grant = await login({ session: accepted, openBrowser: false });
    assert.equal(grant.access, "sk-ant-oat01-paste");
    assert.equal(tokenCalls, 1, "only the bare-code paste reaches the token endpoint");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("login falls back to paste and names the failure when the callback port is taken", async () => {
  const blocker = http.createServer(() => {});
  await new Promise((resolve) => blocker.listen(CALLBACK_PORT, "127.0.0.1", resolve));
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          access_token: "sk-ant-oat01-pasted",
          refresh_token: "r",
          expires_in: 3600,
          account: { uuid: "a", email_address: "e@x.com" },
        }),
    });
    let promptMessage;
    const session = {
      signal: new AbortController().signal,
      notify: () => {},
      prompt: async (prompt) => {
        promptMessage = prompt.message;
        return "code-from-paste";
      },
      commit: async () => {},
    };
    const grant = await login({ session, openBrowser: false });
    assert.equal(grant.access, "sk-ant-oat01-pasted", "the paste path completes the login");
    assert.match(promptMessage, /callback server could not start/);
    assert.match(promptMessage, /EADDRINUSE/);
  } finally {
    globalThis.fetch = originalFetch;
    blocker.close();
  }
});
