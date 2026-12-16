/**
 * HTML pages served by the OAuth callback server.
 * @module test/oauth-page.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { errorPage, successPage } from "../lib/oauth-page.js";

test("the success page uses the generic message when no email is known", () => {
  const page = successPage();
  assert.match(page, /Your Claude subscription is now connected to/);
  assert.doesNotMatch(page, /subscription for \S+@/);
});

test("the OAuth pages escape user-provided text", () => {
  assert.match(
    successPage('a<b">@example.com'),
    /for a&lt;b&quot;&gt;@example\.com is now connected/,
  );
  const page = errorPage('state <mismatch> & "stuff"');
  assert.match(page, /<title>Authorization failed · DeepSeek Harness<\/title>/);
  assert.match(page, /state &lt;mismatch&gt; &amp; &quot;stuff&quot;/);
});
