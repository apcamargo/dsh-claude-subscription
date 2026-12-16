/**
 * Verbatim provider responses for tests and scripts/verify-load.mjs.
 * @module test/fixtures
 */

/**
 * The OAuth account-allowance 429 body from the API.
 * @type {string}
 */
export const ALLOWANCE_429_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "rate_limit_error",
    message: "This request would exceed your account's rate limit. Please try again later.",
  },
  request_id: "req_011CgkLQn6FMrjUHQEfqSUKD",
});
