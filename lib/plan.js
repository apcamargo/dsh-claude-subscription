/**
 * Reads one account's subscription plan (`Pro`, `Max`, `Ultra`, `Team`, ...)
 * from `/api/oauth/profile` using the endpoint's wording
 * (`organization.plan_display_name`, then `organization_type` /
 * `rate_limit_tier`). New Anthropic plans show up as reported.
 *
 * Sign-in (lib/oauth.js) stores the plan on the grant for the picker. The mount
 * sweep refreshes it once in lib/index.js and the usage engine keeps it current
 * in lib/usage.js. Token refresh skips it because a model request is waiting.
 *
 * @module @apcamargo/dsh-claude-subscription/plan
 */

import { coworkUserAgent } from "./fingerprint.js";

export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const PROFILE_BETA = "oauth-2025-04-20";
const PROFILE_TIMEOUT_MS = 10_000;

/** Format a snake_case token for display. `oauth` becomes `OAuth`. */
export function words(text) {
  return text
    .split("_")
    .map((word) => (word === "oauth" ? "OAuth" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Plan names from `rate_limit_tier`, used when `organization_type` names none. */
const TIER_PLANS = ["ultra", "max", "pro", "team", "enterprise", "free"];

/**
 * Display name (`Ultra`, `Max`, `Pro`), or undefined when the payload has no
 * plan. Prefer `organization.plan_display_name`, the only field that names
 * Ultra (claude-code 2.1.316 reads it here). Otherwise use `organization_type`
 * or `rate_limit_tier`.
 *
 * @param {unknown} profile - the parsed `/api/oauth/profile` payload.
 * @returns {string | undefined}
 */
export function planOf(profile) {
  const organization =
    typeof profile === "object" && profile !== null && !Array.isArray(profile)
      ? profile.organization
      : undefined;
  const orgType =
    typeof organization?.organization_type === "string" ? organization.organization_type : "";
  const tier =
    typeof organization?.rate_limit_tier === "string" ? organization.rate_limit_tier : "";
  const display =
    typeof organization?.plan_display_name === "string"
      ? organization.plan_display_name.trim()
      : "";
  if (display) return display;
  const type =
    orgType.replace(/^claude_/, "") || TIER_PLANS.find((plan) => tier.split("_").includes(plan));
  if (!type) return undefined;
  return words(type);
}

/**
 * Best-effort lookup that never throws. The plan is cosmetic. Offline, non-2xx,
 * or an unreadable body leaves it unknown.
 * @param {string} accessToken
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] - injectable for tests.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<string | undefined>}
 */
export async function fetchPlanName(accessToken, { fetchImpl, signal } = {}) {
  try {
    const timeout = AbortSignal.timeout(PROFILE_TIMEOUT_MS);
    const response = await (fetchImpl ?? fetch)(PROFILE_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": PROFILE_BETA,
        "User-Agent": coworkUserAgent,
        Accept: "application/json",
      },
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    return response.ok ? planOf(await response.json()) : undefined;
  } catch {
    return undefined;
  }
}
