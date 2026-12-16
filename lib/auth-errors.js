/**
 * Shared Claude subscription sign-in messages for the credential manager and
 * model adapter. An expired refresh token and a rejected request get the same
 * wording, and each message names the command to run. DSH's built-in `AUTH`
 * and DeepSeek account messages refer to the wrong credential type.
 *
 * @module @apcamargo/dsh-claude-subscription/auth-errors
 */

/** Provider-neutral code DSH uses for a rejected token. */
export const ACCOUNT_TOKEN_INVALID_CODE = "ACCOUNT_TOKEN_INVALID";

function emailTarget(email) {
  return typeof email === "string" && email.trim().length > 0 ? email.trim() : undefined;
}

/** Message when a Claude sign-in has expired or been revoked. */
export function signInExpiredMessage(email) {
  const who = emailTarget(email);
  return who === undefined
    ? "Your Claude sign-in has expired or was revoked. Run /claude-login to sign in again."
    : `Your Claude sign-in for ${who} has expired or was revoked. Run /claude-login ${who} to sign in again.`;
}

/** Message when Claude rejects the saved sign-in and we cannot prove it expired. */
export function signInRejectedMessage(email) {
  const who = emailTarget(email);
  return who === undefined
    ? "Claude rejected the saved sign-in. Run /claude-login to sign in again."
    : `Claude rejected the saved sign-in for ${who}. Run /claude-login ${who} to sign in again.`;
}

/** Message when a route has no stored Claude sign-in. */
export function missingSignInMessage(email) {
  const who = emailTarget(email);
  return who === undefined
    ? "No Claude sign-in is stored for this account. Run /claude-login to sign in."
    : `No Claude sign-in is stored for ${who}. Run /claude-login ${who} to sign in.`;
}
