/**
 * `/claude-login`, `/claude-logout`, `/claude-account`, and `/claude-usage`
 * commands.
 *
 * Several accounts can sign in at once. The selected model's provider route picks
 * the serving account, not a setting. An optional `[account]` matches a route id,
 * email, or unique part of either. Without it, resolution tries the session route,
 * then the only account, then asks.
 *
 * `/claude-login` runs the plugin's authorization flow. It shows the authorize URL
 * as question detail, tries the browser, and races a paste fallback against a
 * localhost callback server. The account signs in on its own route, existing
 * accounts stay signed in, and sign-in state lives in the harness credential store.
 *
 * @module @apcamargo/dsh-claude-subscription/commands
 */

import { CommandDefinitionId } from "@deepseek-ai/dsh-commands";
import {
  ACCOUNT_PREFIX,
  ACCOUNT_TAG,
  AUTH_PREFIX,
  NO_USAGE_DATA,
  NOTE_PREFIX,
  OBSERVED_PREFIX,
  ORGANIZATION_PREFIX,
  ROUTE_PREFIX,
  TOKEN_PREFIX,
  USAGE_TAG,
  countdownDuration,
} from "./client-models.js";
import { fetchPlan, fetchUsage, formatUsage, usageHeaders } from "./usage.js";
import { isOAuthToken } from "./wire.js";

/** Question dismissed. Stop without reporting a failure. */
class Declined extends Error {}

/**
 * Ask through the host userQuestions seam. Dismissal, whether the panel closed or
 * the user pressed "Discuss", means the user wants to type instead. Stop and
 * withdraw any running login attempt.
 * @param {object} deps
 * @param {object} request - `{ questions, agent, signal }`.
 */
async function askOrDecline(deps, request) {
  try {
    return await deps.ask(request);
  } catch (error) {
    if (error?.code === "ASK_CANCELLED" || error?.code === "ASK_ABORTED") {
      throw new Declined("The question was dismissed, so the command stopped.");
    }
    throw error;
  }
}

function answerText(answer, id) {
  const entry = answer?.answers?.find((candidate) => candidate.id === id);
  return entry?.custom?.trim() || entry?.selected?.[0] || "";
}

/** Return the `Token` row value. `expired` means the early-warning window is
 * reached, not that the timestamp is in the past. */
function formatExpiry(expires, expired) {
  if (!Number.isFinite(expires)) return "unknown";
  return expired
    ? "needs a refresh on next use"
    : `expires in ${countdownDuration(expires - Date.now())}`;
}

/** Raw text after the command name, tolerating harnesses that pass none. */
function rawInputOf(invocation) {
  return typeof invocation?.rawInput === "string" ? invocation.rawInput : "";
}

/** Split raw input into flag tokens and remaining text. The only flag is `--all`. */
function parseArguments(raw) {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const flags = new Set(tokens.filter((token) => token.startsWith("--")));
  const rest = tokens.filter((token) => !token.startsWith("--")).join(" ");
  return { flags, rest };
}

function displayName(account) {
  if (account.email) return account.email;
  return `account …${account.route.slice(-6)}`;
}

/** Return a plan phrase such as "Pro plan", or an empty string when unknown. */
function planText(account) {
  const plan = typeof account.plan === "string" ? account.plan.trim() : "";
  return plan.length > 0 ? `${plan} plan` : "";
}

function routeTail(account) {
  return account.route.slice(-6);
}

/**
 * Build a selector row: the email is the primary label and the plan is the dimmed
 * description. Labels must be unique because answers return the chosen label.
 * Shared emails add the organization or route tail in parentheses.
 */
function accountOption(account, accounts) {
  const email = displayName(account);
  const shared = accounts.filter((other) => displayName(other) === email);
  let label = email;
  if (shared.length > 1) {
    const org = typeof account.orgName === "string" ? account.orgName.trim() : "";
    const sameOrg =
      org.length > 0 &&
      shared.some(
        (other) =>
          other !== account && typeof other.orgName === "string" && other.orgName.trim() === org,
      );
    label = `${email} (${org.length > 0 ? org : routeTail(account)}${sameOrg ? `, ${routeTail(account)}` : ""})`;
  }
  const plan = planText(account);
  return plan.length > 0 ? { label, description: plan } : { label };
}

/**
 * Match `[account]` against stored accounts by route id, email, or a unique
 * case-insensitive substring. An empty argument matches nothing, so the caller
 * uses its default resolution. Report ambiguous or unknown arguments.
 * @param {object[]} accounts
 * @param {string} token
 * @returns {{ matches: object[], problem?: string }}
 */
function matchAccounts(accounts, token) {
  const needle = token.trim().toLowerCase();
  if (needle.length === 0) return { matches: [] };
  const exact = accounts.filter(
    (account) =>
      account.route.toLowerCase() === needle || (account.email ?? "").toLowerCase() === needle,
  );
  if (exact.length === 1) return { matches: exact };
  if (exact.length > 1) {
    // A personal plan and a Team seat can share an account id and email, so only
    // the route id picks one of them.
    return {
      matches: [],
      problem: `"${token.trim()}" matches more than one account: ${exact.map((account) => account.route).join(", ")}. Name one by route id.`,
    };
  }
  const partial = accounts.filter(
    (account) =>
      (account.email ?? "").toLowerCase().includes(needle) ||
      account.route.toLowerCase().includes(needle),
  );
  if (partial.length === 1) return { matches: partial };
  if (partial.length > 1) {
    return {
      matches: [],
      problem: `"${token.trim()}" matches more than one account: ${partial.map(displayName).join(", ")}. Name one exactly.`,
    };
  }
  return { matches: [], problem: `No account matches "${token.trim()}".` };
}

/**
 * Return the invoking session's provider route when this plugin owns it. Read the
 * live model-selection projection (`pending ?? lastUsed`) because `agent.options`
 * only has creation-time options. If empty, read the session's last request
 * header. Both checks are best effort, and no projections or requests mean no
 * preference.
 * @param {object} deps
 * @param {object} invocation
 * @returns {string | undefined}
 */
function sessionRouteOf(deps, invocation) {
  const session = invocation?.agent?.session;
  if (session === undefined) return undefined;
  try {
    const state = deps.ctx.get?.("sessionProjections")?.stateOf?.(session, "modelSelection");
    const selection = state?.pending ?? state?.lastUsed;
    if (typeof selection?.provider === "string" && deps.isAccountRoute(selection.provider))
      return selection.provider;
  } catch {
    // There is no projections service or the shape is unexpected. Fall through.
  }
  try {
    const provider = session.requestHeader?.()?.config?.provider;
    if (typeof provider === "string" && deps.isAccountRoute(provider)) return provider;
  } catch {
    // No request header yet. Fall through.
  }
  return undefined;
}

/**
 * Resolve a no-argument invocation: the session route, the only account, or a
 * question listing accounts with the session's first. Cancel and dismissal stop.
 * "All accounts" selects every account.
 * @returns {Promise<{ kind: "one" | "all", account?: object }>}
 */
async function resolveAccount(
  deps,
  invocation,
  accounts,
  signal,
  { header, allowAll = false, allDescription = "Every signed-in account" } = {},
) {
  const sessionRoute = sessionRouteOf(deps, invocation);
  if (sessionRoute !== undefined) {
    const own = accounts.find((account) => account.route === sessionRoute);
    if (own !== undefined) return { kind: "one", account: own };
  }
  if (accounts.length === 1) return { kind: "one", account: accounts[0] };
  const ordered = [...accounts];
  if (sessionRoute !== undefined) {
    ordered.sort((a, b) => (a.route === sessionRoute ? -1 : b.route === sessionRoute ? 1 : 0));
  }
  const options = [
    ...ordered.map((account) => accountOption(account, accounts)),
    ...(allowAll ? [{ label: "All accounts", description: allDescription }] : []),
    { label: "Cancel", description: "Do nothing" },
  ];
  const answer = await askOrDecline(deps, {
    questions: [
      {
        id: "account",
        header: header ?? "Claude accounts",
        question: "Which account?",
        options,
      },
    ],
    agent: invocation.agent,
    signal,
  });
  const picked = answerText(answer, "account");
  if (picked === "All accounts") return { kind: "all" };
  if (picked === "" || picked === "Cancel") throw new Declined("Cancelled.");
  // Answers carry labels, not ids. Match the chosen label against the function
  // that produced it before treating the text as an email or route id.
  const chosen = ordered.find((account) => accountOption(account, accounts).label === picked);
  if (chosen !== undefined) return { kind: "one", account: chosen };
  const { matches, problem } = matchAccounts(accounts, picked);
  if (problem !== undefined) throw new Error(problem);
  if (matches.length !== 1) throw new Declined("Cancelled.");
  return { kind: "one", account: matches[0] };
}

/**
 * Run OAuth for `/claude-login` and sign the account in on its own route. Repeating
 * it for a signed-in account refreshes it, while another account is added
 * alongside.
 *
 * The browser's claude.ai session chooses the account on the authorize page, so a
 * second login there usually re-authorizes the same one. The result explains how
 * to add another. `[email]` states the expected account. A mismatch is reported,
 * but the sign-in is kept.
 * @param {object} deps - `{ ctx, grants, login }`.
 */
async function login(deps, invocation, signal) {
  const { ctx, grants } = deps;
  const raw = rawInputOf(invocation);
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let expected;
  let targetRequest;
  if (tokens[0] === "--account") {
    if (tokens.length !== 2 || !deps.isAccountRoute(tokens[1]))
      throw new Error("Use /claude-login --account <account-route> with one valid route id.");
  }
  if (deps.login.busy) throw new Error("Another Claude sign-in is already in progress.");
  deps.login.busy = true;
  if (tokens[0] === "--account") {
    targetRequest = {};
    deps.login.targetRequest = targetRequest;
    try {
      targetRequest.target = await grants.reconnectTarget(tokens[1]);
    } catch (error) {
      if (deps.login.targetRequest === targetRequest) deps.login.targetRequest = undefined;
      deps.login.busy = false;
      throw error;
    }
  } else {
    expected = parseArguments(raw).rest.trim() || undefined;
  }

  let outcome;
  // A second `/claude-login` is refused while an attempt is running. That attempt
  // owns the staging record and shared prompt state. A refused invocation leaves
  // both alone.
  let ownsAttempt = true;
  try {
    outcome = await ctx.authorization.begin({
      key: grants.stagingKey,
      method: "oauth",
      signal,
      interaction: {
        notify: (received) => {
          // Flow updates appear in the paste question's detail, which already
          // carries the authorize URL.
          deps.login.notice = [deps.login.notice, received.message].filter(Boolean).join(" ");
          deps.login.url = received.url ?? deps.login.url;
        },
        prompt: async (prompt) => {
          deps.login.prompts = (deps.login.prompts ?? 0) + 1;
          const question =
            deps.login.prompts === 1
              ? prompt.message
              : [deps.login.notice, prompt.message].filter(Boolean).join(" ");
          const answer = await askOrDecline(deps, {
            questions: [
              {
                id: "paste",
                header: "Claude login",
                question,
                detail: deps.login.url ? `Authorize URL: ${deps.login.url}` : undefined,
              },
            ],
            agent: invocation.agent,
            signal: prompt.signal ?? signal,
          });
          const text = answerText(answer, "paste");
          if (!text) throw new Declined("No code was pasted.");
          return text;
        },
      },
    });
  } catch (error) {
    if (error?.code === "ALREADY_IN_FLIGHT") ownsAttempt = false;
    throw error;
  } finally {
    if (ownsAttempt) {
      // The staging record has satisfied the seam's commit observation and is
      // scratch from here on. The flow has already written the account record.
      await grants.deleteStaging().catch(() => {});
      deps.login.notice = undefined;
      deps.login.url = undefined;
      deps.login.prompts = 0;
    }
    if (targetRequest !== undefined && deps.login.targetRequest === targetRequest)
      deps.login.targetRequest = undefined;
    deps.login.busy = false;
  }

  if (outcome.status !== "authorized") {
    return { kind: "success", text: `Login ${outcome.status}. No credential was changed.` };
  }
  const adoption = deps.login.last;
  if (adoption === undefined) {
    // The flow adopts before it resolves, so this should not happen. Never report
    // a sign-in that cannot be named.
    return {
      kind: "success",
      text: "The login completed, but the signed-in account could not be read. Run /claude-account to check.",
    };
  }
  const accounts = await grants.listAccounts();
  const who = adoption.identity.email ?? displayName({ email: undefined, route: adoption.route });
  const org =
    adoption.previous?.orgName ??
    accounts.find((account) => account.route === adoption.route)?.orgName;

  const lines = [];
  if (adoption.outcome === "refreshed") {
    lines.push(
      `${who} was already signed in; the credential was refreshed. No new account was added.`,
    );
    if (accounts.length > 1) {
      lines.push(
        "Your browser's claude.ai session decides which account the authorize page offers: to add a different account, sign in to it on claude.ai first, or open the URL in a private window.",
      );
    }
  } else {
    lines.push(
      `Signed in to Claude as ${who}${org ? ` (${org})` : ""}. Its subscription models are available as ${adoption.route}/<model>. Pick one in the model selector.`,
    );
  }
  if (accounts.length > 1 && adoption.outcome !== "refreshed") {
    lines.push(
      `${accounts.length} accounts are signed in; each is its own group in the model selector.`,
    );
  }
  if (expected !== undefined) {
    const matched =
      who.toLowerCase().includes(expected.toLowerCase()) ||
      adoption.route.toLowerCase() === expected.toLowerCase();
    if (!matched) {
      lines.push(
        `You asked to sign in as ${expected}, but the browser authorized ${who}. ${who} is the account that was signed in.`,
      );
    }
  }
  return { kind: "success", text: lines.join(" ") };
}

/**
 * Run `/claude-logout [account|--all]` to delete credentials and remove accounts.
 * Confirm one account, ask with a list for several, or `--all` every stored
 * account.
 * @param {object} deps - `{ ctx, grants, login, syncAccounts, dropRoute, removeAccount, isAccountRoute }`.
 */
async function logout(deps, invocation, signal) {
  const { grants } = deps;
  const stored = await grants.listAccounts();
  const { flags, rest } = parseArguments(rawInputOf(invocation));
  const all = flags.has("--all");
  const unknown = [...flags].filter((flag) => flag !== "--all");
  if (unknown.length > 0) {
    return {
      kind: "error",
      text: `Unknown option${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}.`,
    };
  }
  if (all && rest.trim().length > 0) {
    return { kind: "error", text: "Use either an account or --all, not both." };
  }
  if (stored.length === 0) return { kind: "success", text: "No Claude credential is stored." };

  /** Pick targets from an explicit argument or `--all`, otherwise resolve the default. */
  let targets;
  if (rest.trim().length > 0) {
    const { matches, problem } = matchAccounts(stored, rest);
    if (problem !== undefined) return { kind: "error", text: problem };
    targets = matches;
  } else if (all) {
    targets = stored;
  } else {
    const resolved = await resolveAccount(deps, invocation, stored, signal, {
      header: "Claude logout",
      allowAll: true,
      allDescription: "Every signed-in account",
    });
    targets = resolved.kind === "all" ? stored : [resolved.account];
  }
  if (targets.length === 0)
    return { kind: "success", text: "Logout cancelled; the credentials were kept." };

  const names = targets.map((account) => displayName(account));
  const question =
    targets.length === 1
      ? `Sign out (${names[0]})? The stored credential is deleted and the account is removed.`
      : `Sign out of ${targets.length} accounts (${names.join(", ")})? The stored credentials are deleted and the accounts are removed.`;
  const answer = await askOrDecline(deps, {
    questions: [
      {
        id: "confirm",
        header: "Claude logout",
        question,
        options: [
          {
            label: "Sign out",
            description:
              "The credential records are deleted and the accounts are removed from this machine.",
          },
          { label: "Cancel", description: "Keep the credentials." },
        ],
      },
    ],
    agent: invocation.agent,
    signal,
  });
  if (answerText(answer, "confirm").toLowerCase() !== "sign out") {
    return { kind: "success", text: "Logout cancelled; the credentials were kept." };
  }

  const notes = [];
  for (const target of targets) {
    await grants.deleteCredential(target.route);
    await deps.login.usage?.clear(target.route);
    await deps.removeAccount(target.route);
  }
  await deps.syncAccounts();
  // A sync normally disposes removed routes. This fallback covers a sync skipped
  // because the credential store was unavailable.
  for (const target of targets) deps.dropRoute(target.route);
  notes.push(
    "Sessions that were using the removed account's models fail on their next send until you pick another model in the selector.",
  );
  notes.push(
    "The credential was removed from this machine only; nothing was revoked on Anthropic's side.",
  );
  const headline =
    targets.length === 1 ? `Removed ${names[0]}.` : `Removed ${targets.length} accounts.`;
  return { kind: "success", text: `${headline} ${notes.join(" ")}`.trim() };
}

/**
 * Show one account's sign-in state for `/claude-account [account]`. Without an
 * argument, resolve the session route, the only account, or ask.
 *
 * Success text matches `/claude-usage`: a tag line, `Key: value` rows, and
 * optional `Note:` guidance. Unknown optional rows are omitted.
 * @param {object} deps - `{ ctx, grants }`.
 */
async function account(deps, invocation, signal) {
  const accounts = await deps.grants.listAccounts();
  if (accounts.length === 0) {
    return {
      kind: "success",
      text: [
        ACCOUNT_TAG,
        `${AUTH_PREFIX}Not signed in`,
        `${NOTE_PREFIX}No Claude credential stored. Run /claude-login.`,
      ].join("\n"),
    };
  }
  const { rest } = parseArguments(rawInputOf(invocation));
  let target;
  if (rest.trim().length > 0) {
    const { matches, problem } = matchAccounts(accounts, rest);
    if (problem !== undefined) return { kind: "error", text: problem };
    if (matches.length === 0)
      return { kind: "error", text: `No account matches "${rest.trim()}".` };
    target = matches[0];
  } else {
    const resolved = await resolveAccount(deps, invocation, accounts, signal, {
      header: "Claude account",
    });
    target = resolved.account;
  }

  if (!target.oauth) {
    // A record the plugin cannot read, or an API-key record, has no plan facts.
    const auth = target.kind === "api-key" ? "API key" : "Unreadable credential";
    return {
      kind: "success",
      text: [
        ACCOUNT_TAG,
        `${AUTH_PREFIX}${auth}`,
        `${ROUTE_PREFIX}${target.route}`,
        ...(target.kind === "api-key"
          ? [`${NOTE_PREFIX}Billed as API credits, not the subscription plan.`]
          : []),
      ]
        .filter((line) => line !== undefined)
        .join("\n"),
    };
  }

  // Resolve first through the model request path, which refreshes a stale grant so
  // the rows show its current stored credential. A failed resolve, such as when
  // offline, drops only the plan row.
  let credential;
  try {
    credential = await deps.grants.resolve({ route: target.route, signal });
  } catch {
    credential = undefined;
  }
  const stored = await deps.grants.describe(target.route);
  // `fetchPlan` never throws. Failure strings reduce the row to "Plan: unavailable
  // (…)", the wording the usage card shows.
  let plan;
  if (credential !== undefined && credential.oauth && isOAuthToken(credential.apiKey)) {
    plan = await fetchPlan(usageHeaders(credential.apiKey), { signal });
  }
  const who = stored.email
    ? `${ACCOUNT_PREFIX}${stored.email}`
    : `${ACCOUNT_PREFIX}${displayName(target)}`;
  // `stored` is read after the resolve, so this sees refusals the refresh just
  // found. A successful refresh clears the flag.
  const needsReauth = stored.needsReauth === true;
  const lines = [
    ACCOUNT_TAG,
    needsReauth ? `${AUTH_PREFIX}Needs sign-in again` : `${AUTH_PREFIX}Subscription (OAuth)`,
    who,
  ];
  if (stored.orgName) lines.push(`${ORGANIZATION_PREFIX}${stored.orgName}`);
  if (plan !== undefined) lines.push(plan);
  if (stored.expires !== undefined)
    lines.push(`${TOKEN_PREFIX}${formatExpiry(stored.expires, stored.expired)}`);
  lines.push(`${ROUTE_PREFIX}${target.route}`);
  if (needsReauth) {
    lines.push(
      `${NOTE_PREFIX}Token refresh failed. Run /claude-login ${stored.email ?? ""} to sign in again.`.trim(),
    );
  }
  return { kind: "success", text: lines.join("\n") };
}

/** Text for a usage request with no stored credential. */
function noUsageCredentialText() {
  return `${USAGE_TAG}\n${NOTE_PREFIX}No Claude credential stored. Run /claude-login, then /claude-usage again.`;
}

/**
 * Return guidance for an API-key route. It has no plan quota, so explain that
 * instead of naming a sign-in. The stored-record and environment fallback paths
 * share this sentence.
 * @param {string} route
 */
function apiKeyUsageText(route) {
  return `${USAGE_TAG}\n${ROUTE_PREFIX}${route}\n${NOTE_PREFIX}API-key accounts have no plan quota. Usage is billed as API credits.`;
}

/**
 * Show plan usage for one account's subscription credential through
 * `/claude-usage [account]`. Resolving through the grant manager refreshes expired
 * credentials along the model request path. Stored API-key records have no plan.
 *
 * Success text is user-facing, with `Note:` guidance. The trailing `Observed:` ISO
 * timestamp lets the composer indicator order cache by observation time instead
 * of write time. `Route:` keys the per-account cache, and `Account:` carries the
 * email.
 * @param {object} deps - `{ ctx, grants }`.
 */
async function usage(deps, invocation, signal) {
  const accounts = await deps.grants.listAccounts();
  const { rest } = parseArguments(rawInputOf(invocation));
  let target;
  if (accounts.length === 0) return { kind: "success", text: noUsageCredentialText() };
  if (rest.trim().length > 0) {
    const { matches, problem } = matchAccounts(accounts, rest);
    if (problem !== undefined) return { kind: "error", text: problem };
    if (matches.length === 0)
      return { kind: "error", text: `No account matches "${rest.trim()}".` };
    target = matches[0];
  } else {
    const resolved = await resolveAccount(deps, invocation, accounts, signal, {
      header: "Claude usage",
    });
    target = resolved.account;
  }

  const credential = await deps.grants.resolve({ route: target.route, signal });
  if (credential === undefined) {
    const who = displayName(target);
    return {
      kind: "success",
      text: `${USAGE_TAG}\n${ROUTE_PREFIX}${target.route}\n${NOTE_PREFIX}${who} is not signed in. Run /claude-login${target.email ? ` ${target.email}` : ""}, then /claude-usage again.`,
    };
  }
  if (!credential.oauth || !isOAuthToken(credential.apiKey)) {
    return { kind: "success", text: apiKeyUsageText(target.route) };
  }
  // The email and route follow the same text contract. Cards build their header
  // subtitle from them, and the composer indicator keys its cache by route
  // (lib/client-app.js).
  const headers = usageHeaders(credential.apiKey);
  const [plan, lines] = await Promise.all([
    fetchPlan(headers, { signal }),
    fetchUsage(headers, { signal }).then(formatUsage),
  ]);
  return {
    kind: "success",
    text: [
      USAGE_TAG,
      target.email ? `${ACCOUNT_PREFIX}${target.email}` : `${ACCOUNT_PREFIX}${displayName(target)}`,
      `${ROUTE_PREFIX}${target.route}`,
      plan,
      ...(lines.length > 0 ? lines : [NO_USAGE_DATA]),
      `${OBSERVED_PREFIX}${new Date().toISOString()}`,
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
  };
}

/**
 * Register the commands.
 * @param {object} ctx - host context.
 * @param {object} deps - `{ ctx, grants, ask, login, syncAccounts, dropRoute, removeAccount, isAccountRoute }`.
 * @param {{ signal: AbortSignal, track: <T>(work: Promise<T>) => Promise<T> }} lifecycle
 */
export function registerCommands(ctx, deps, lifecycle) {
  const guarded = (work) => (invocation) => {
    const signal = AbortSignal.any([invocation.signal, lifecycle.signal]);
    return lifecycle.track(
      (async () => {
        try {
          return await work(deps, invocation, signal);
        } catch (error) {
          if (error instanceof Declined || signal.aborted) {
            return {
              kind: "success",
              text: error instanceof Declined ? error.message : "Cancelled.",
            };
          }
          return { kind: "error", text: error?.message ?? String(error) };
        }
      })(),
    );
  };

  ctx.commands.register({
    definitionId: CommandDefinitionId("@apcamargo/dsh-claude-subscription/claude-login"),
    name: "claude-login",
    description: "Sign in with a Claude subscription (OAuth); repeats add accounts",
    input: { hint: "[email]" },
    recordInput: false,
    handler: guarded(login),
  });
  ctx.commands.register({
    definitionId: CommandDefinitionId("@apcamargo/dsh-claude-subscription/claude-logout"),
    name: "claude-logout",
    description: "Sign out of a Claude account and delete its stored credential",
    input: { hint: "[account | --all]" },
    recordInput: false,
    handler: guarded(logout),
  });
  ctx.commands.register({
    definitionId: CommandDefinitionId("@apcamargo/dsh-claude-subscription/claude-account"),
    name: "claude-account",
    description: "Show the sign-in state of a Claude account used by the subscription provider",
    input: { hint: "[account]" },
    recordInput: false,
    handler: guarded(account),
  });
  ctx.commands.register({
    definitionId: CommandDefinitionId("@apcamargo/dsh-claude-subscription/claude-usage"),
    name: "claude-usage",
    description: "Show a Claude account's subscription usage quota and reset times",
    input: { hint: "[account]" },
    recordInput: false,
    handler: guarded(usage),
  });
}
