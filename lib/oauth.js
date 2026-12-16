/**
 * Anthropic OAuth for a Claude subscription, built on the harness authorization
 * seam's session interface.
 *
 * Differences from the built-in flow:
 *
 *   | thing        | built-in flow                          | this plugin                           |
 *   |--------------|----------------------------------------|---------------------------------------|
 *   | token URL    | platform.claude.com/v1/oauth/token     | api.anthropic.com/v1/oauth/token      |
 *   | callback port| 53692                                  | 54545                                 |
 *   | bootstrap    | none                                   | /api/claude_cli/bootstrap             |
 *   | identity     | not captured                           | account/org uuid + email captured     |
 *
 * The client id, authorize URL, and scopes match first-party Claude Code.
 *
 * `session.notify` sends the authorize URL. `session.prompt` handles manual
 * paste while racing the localhost callback server. We withdraw the losing
 * prompt through its own signal.
 *
 * @module @apcamargo/dsh-claude-subscription/oauth
 */

import nodeCrypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { claudeCodeVersion } from "./fingerprint.js";
import { errorPage, successPage } from "./oauth-page.js";
import { fetchPlanName } from "./plan.js";

const CLIENT_ID = atob("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl");
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://api.anthropic.com/v1/oauth/token";
const BOOTSTRAP_URL = "https://api.anthropic.com/api/claude_cli/bootstrap";
const CLAUDE_CODE_BOOTSTRAP_MODEL = "claude-opus-4-8";
const CLAUDE_CODE_BOOTSTRAP_USER_AGENT = `claude-code/${claudeCodeVersion}`;

/** Separate from the built-in flow's 53692 so both can coexist. */
export const CALLBACK_PORT = 54545;
const CALLBACK_PATH = "/callback";

/**
 * Include direct inference (`user:inference`) with account and session
 * management. `platform.claude.com/oauth/authorize` issues console tokens with
 * only `org:create_api_key`, so direct inference must use the claude.ai endpoint.
 */
const SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

/** @typedef {{ accountId?: string, email?: string, orgId?: string, orgName?: string }} AnthropicIdentity */

function nonEmpty(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function generatePKCE() {
  const bytes = nodeCrypto.randomBytes(32);
  const b64url = (b) =>
    b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const verifier = b64url(bytes);
  const challenge = b64url(nodeCrypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    // Only a structured OAuth error proves the user needs a fresh sign-in. HTTP
    // status can also come from a client, config, or policy error.
    let oauthError;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.error === "string" && parsed.error.length > 0) oauthError = parsed.error;
    } catch {
      // The body is not JSON, so there is no OAuth error code to classify.
    }
    throw Object.assign(new Error(`HTTP ${response.status}: ${text}`), {
      status: response.status,
      ...(oauthError === undefined ? {} : { oauthError }),
    });
  }
  return text;
}

/** @returns {AnthropicIdentity} */
function extractAccountFromTokenResponse(data) {
  return {
    accountId: nonEmpty(data.account?.uuid),
    email: nonEmpty(data.account?.email_address),
    orgId: nonEmpty(data.organization?.uuid),
    orgName: nonEmpty(data.organization?.name),
  };
}

/** Fill identity gaps from the bootstrap response. */
async function fetchBootstrapIdentity(accessToken) {
  const url = `${BOOTSTRAP_URL}?entrypoint=cli&model=${encodeURIComponent(CLAUDE_CODE_BOOTSTRAP_MODEL)}`;
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json, text/plain, */*",
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": CLAUDE_CODE_BOOTSTRAP_USER_AGENT,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(30_000),
  });
  const responseBody = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${responseBody}`);
  }
  const data = JSON.parse(responseBody);
  return {
    accountId: nonEmpty(data.oauth_account?.account_uuid),
    email: nonEmpty(data.oauth_account?.account_email),
    orgId: nonEmpty(data.oauth_account?.organization_uuid),
    orgName: nonEmpty(data.oauth_account?.organization_name),
  };
}

/**
 * `includeOrg` is for login only. The org bound to the access token is recorded
 * at credential creation and never refreshed. Rewriting identity during a
 * background refresh could silently re-key the stored credentials.
 * @returns {Promise<AnthropicIdentity>}
 */
async function resolveAccountIdentity(data, options = {}) {
  const identity = extractAccountFromTokenResponse(data);
  const orgSatisfied = !options.includeOrg || identity.orgId !== undefined;
  if (identity.accountId && identity.email && orgSatisfied) return identity;
  try {
    const bootstrap = await fetchBootstrapIdentity(data.access_token);
    return {
      accountId: identity.accountId ?? bootstrap.accountId,
      email: identity.email ?? bootstrap.email,
      orgId: identity.orgId ?? bootstrap.orgId,
      orgName: identity.orgName ?? bootstrap.orgName,
    };
  } catch {
    return identity;
  }
}

function parseAuthorizationInput(input) {
  const value = input.trim();
  if (!value) return {};
  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
    };
  } catch {
    // Not a URL. Treat it as a raw `code#state` paste from the browser.
    const hashIdx = value.indexOf("#");
    if (hashIdx >= 0) {
      return { code: value.slice(0, hashIdx), state: value.slice(hashIdx + 1) || undefined };
    }
    return { code: value };
  }
}

/**
 * Exchange an authorization code for tokens, then resolve the account identity.
 * @param {object} input
 * @param {string} input.code
 * @param {string} input.state
 * @param {string} input.verifier
 * @param {string} input.redirectUri
 * @returns {Promise<{ grant: object }>} the grant payload to store.
 */
export async function exchangeCode({ code, state, verifier, redirectUri }) {
  const responseBody = await postJson(TOKEN_URL, {
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code,
    state,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  let tokenData;
  try {
    tokenData = JSON.parse(responseBody);
  } catch (error) {
    throw new Error(
      `Anthropic token exchange returned invalid JSON. url=${TOKEN_URL}; body=${responseBody}; details=${String(error)}`,
    );
  }
  // Reject a malformed 2xx body first. Later checks omit the body because it may
  // contain live tokens. A grant without usable access and refresh tokens would
  // stay unusable until the user signs in again.
  if (typeof tokenData.access_token !== "string" || tokenData.access_token.length === 0) {
    throw new Error(`Anthropic token exchange returned no access token. url=${TOKEN_URL}`);
  }
  if (typeof tokenData.refresh_token !== "string" || tokenData.refresh_token.length === 0) {
    throw new Error(`Anthropic token exchange returned no refresh token. url=${TOKEN_URL}`);
  }
  if (!Number.isFinite(tokenData.expires_in)) {
    throw new Error(`Anthropic token exchange returned a non-numeric expires_in. url=${TOKEN_URL}`);
  }
  const identity = await resolveAccountIdentity(tokenData, { includeOrg: true });
  // Best effort. A missing plan does not fail sign-in. The mount sweep or usage
  // engine fills it in later.
  const plan = await fetchPlanName(tokenData.access_token);

  return {
    grant: {
      access: tokenData.access_token,
      refresh: tokenData.refresh_token,
      expires: Date.now() + tokenData.expires_in * 1000 - 5 * 60 * 1000,
      generation: nodeCrypto.randomUUID(),
      ...identity,
      plan,
    },
  };
}

/**
 * Refresh a grant at the token endpoint. Identity captured at login stays the
 * same through refreshes.
 * @param {object} grant - the stored grant payload.
 * @returns {Promise<object>} the refreshed grant payload.
 */
export async function refreshGrant(grant) {
  const responseBody = await postJson(TOKEN_URL, {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: grant.refresh,
  });
  let data;
  try {
    data = JSON.parse(responseBody);
  } catch (error) {
    throw new Error(
      `Anthropic token refresh returned invalid JSON. url=${TOKEN_URL}; body=${responseBody}; details=${String(error)}`,
    );
  }
  // Reject a malformed 2xx body before the commit, leaving the previous grant
  // and its still-valid access token intact. Later checks omit the body because
  // it may contain live tokens.
  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    throw new Error(`Anthropic token refresh returned no access token. url=${TOKEN_URL}`);
  }
  if (!Number.isFinite(data.expires_in)) {
    throw new Error(`Anthropic token refresh returned a non-numeric expires_in. url=${TOKEN_URL}`);
  }
  // Do not fetch the plan here. A model request is waiting, and a slow profile
  // endpoint would delay it. The usage engine and once-per-mount `syncPlans`
  // sweep in lib/index.js keep the stored plan current.
  return {
    refresh: data.refresh_token || grant.refresh,
    access: data.access_token,
    expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000,
    generation: nodeCrypto.randomUUID(),
    accountId: grant.accountId,
    email: grant.email,
    orgId: grant.orgId,
    orgName: grant.orgName,
    addedAt: grant.addedAt,
    plan: grant.plan,
  };
}

function respondHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(html);
}

/**
 * Run login. Start the callback server, show the authorize URL, and race the
 * browser callback against manual paste. Exchange the first result and return
 * the grant for the caller to commit.
 * @param {object} input
 * @param {{ signal: AbortSignal, notify: (notice: { message: string, url?: string, code?: string }) => void,
 *   prompt: (prompt: { kind: "text", message: string, signal?: AbortSignal }) => Promise<string> }} input.session
 *   the authorization seam's session.
 * @param {boolean} [input.openBrowser] - try to open the authorize URL in the browser.
 * @returns {Promise<object>} the grant payload.
 */
export async function login({ session, openBrowser = true }) {
  const { verifier, challenge } = generatePKCE();
  const state = nodeCrypto.randomUUID();
  const redirectUri = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;

  let server;
  /** Set to the bind error when the local server cannot listen. */
  let bindError;
  let settleBind;
  const listenSettled = new Promise((resolve) => {
    settleBind = resolve;
  });

  const callbackPromise = new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      if (!req.url?.startsWith(CALLBACK_PATH)) {
        res.writeHead(404).end();
        return;
      }
      const url = new URL(req.url, `http://localhost:${CALLBACK_PORT}`);
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      // RFC 6749 §4.1.2 says the authorization server echoes state back. A
      // missing or mismatched state means this redirect did not come from the
      // sign-in. PKCE would block the exchange anyway, but a clear error tells
      // the user why, while an opaque token 400 would hide the cause.
      if (returnedState !== state) {
        respondHtml(
          res,
          400,
          errorPage(
            "The sign-in redirect did not match this login attempt (state mismatch). Close this window and retry /claude-login.",
          ),
        );
        reject(
          new Error(
            "OAuth callback state mismatch; the redirect did not originate from this sign-in",
          ),
        );
        return;
      }
      if (code) {
        resolve({ code, state: returnedState, reply: res });
      } else {
        respondHtml(
          res,
          400,
          errorPage(
            "The sign-in redirect did not include an authorization code. Close this window and retry /claude-login.",
          ),
        );
        reject(new Error("OAuth callback carried no authorization code"));
      }
    });
    server.on("error", () => {
      // After bind settles, socket errors must not kill a healthy login. Bind
      // failures surface through `listenSettled` below.
    });
    server.listen(CALLBACK_PORT, "127.0.0.1");
  });

  // Check bind failures (port busy, EACCES) before building the paste prompt.
  // Its default "just wait for the browser" copy would otherwise mislead the
  // user when no redirect can arrive.
  server.once("listening", () => settleBind(undefined));
  server.once("error", (error) => settleBind(error));
  bindError = await listenSettled;
  if (bindError !== undefined) {
    // No redirect can arrive. The user must paste the result, so close the
    // callback server.
    server.close();
  }

  const authParams = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  const authorizeUrl = `${AUTHORIZE_URL}?${authParams.toString()}`;

  session.notify({
    message: "Continue in your browser to sign in with your Claude account.",
    url: authorizeUrl,
  });
  if (openBrowser) openInBrowser(authorizeUrl);

  // The paste prompt races the callback server. The authorization seam requires
  // us to withdraw the losing prompt through its own signal.
  const pasteController = new AbortController();
  const pastePromise = session
    .prompt({
      kind: "text",
      message:
        bindError === undefined
          ? "If the browser cannot reach this machine, paste the redirect URL (or the code) here. Otherwise just wait for the browser login to finish."
          : `The local callback server could not start (${bindError.code ?? String(bindError)}), so the browser redirect cannot reach this sign-in. Paste the redirect URL (or the code) here to finish.`,
      signal: pasteController.signal,
    })
    .then((input) => {
      const parsed = parseAuthorizationInput(input);
      if (!parsed.code) throw new Error("No authorization code provided");
      // A bare code with no state is the documented paste fallback. PKCE still
      // guards the exchange. A mismatched state means the paste did not come
      // from this sign-in.
      if (parsed.state !== undefined && parsed.state !== state) {
        throw new Error("Pasted redirect state does not match this login attempt");
      }
      return { code: parsed.code, state: parsed.state ?? state };
    });
  pastePromise.catch(() => {}); // Ignore the losing prompt's rejection.

  const abortPromise = new Promise((_, reject) => {
    session.signal.addEventListener("abort", () => reject(new Error("login cancelled")), {
      once: true,
    });
    if (session.signal.aborted) reject(new Error("login cancelled"));
  });
  // A failed bind removes the callback from the race. A redirect page that never
  // settles must not block paste.
  const racers =
    bindError === undefined
      ? [callbackPromise, pastePromise, abortPromise]
      : [pastePromise, abortPromise];

  let received;
  let serverClosed = Promise.resolve();
  try {
    try {
      received = await Promise.race(racers);
    } finally {
      pasteController.abort(new Error("login settled"));
      if (bindError === undefined) {
        serverClosed = new Promise((resolve) => server.close(() => resolve()));
      }
    }

    let grant;
    try {
      ({ grant } = await exchangeCode({ ...received, verifier, redirectUri }));
    } catch (error) {
      if (received.reply !== undefined) {
        respondHtml(
          received.reply,
          502,
          errorPage(
            "Claude authorization could not be completed. Close this window and retry /claude-login.",
          ),
        );
      }
      throw error;
    }
    if (received.reply !== undefined) {
      respondHtml(received.reply, 200, successPage(grant.email));
    }
    return grant;
  } finally {
    await serverClosed;
  }
}

/** Try to open the authorize URL in the user's default browser. */
function openInBrowser(url) {
  try {
    const child =
      process.platform === "win32"
        ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
        : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
            detached: true,
            stdio: "ignore",
          });
    child.unref();
  } catch {
    // No browser or desktop session. The authorize URL is in the notice either
    // way.
  }
}
