/**
 * Browser pages served by the local OAuth callback server.
 *
 * The page embeds the DeepSeek Harness wordmark, grain filter, icons, and styles,
 * using IBM Design Language's Cool Gray ramp, with custom success colors and
 * red for errors.
 *
 * @module @apcamargo/dsh-claude-subscription/oauth-page
 */

import { readFileSync } from "node:fs";

const wordmark = readFileSync(new URL("./oauth-wordmark.svg", import.meta.url), "utf8").trim();

const grain = encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.82' numOctaves='3' stitchTiles='stitch'/><feColorMatrix type='saturate' values='0'/></filter><rect width='100%' height='100%' filter='url(#n)' opacity='.55'/></svg>`,
);

const checkIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="butt" stroke-linejoin="miter" aria-hidden="true"><path d="M6 12.6l3.6 3.6 8-8.4"/></svg>`;
const crossIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 8l8 8m0-8-8 8"/></svg>`;

const STYLES = `
  :root {
    --cg-10: #f2f4f8;
    --cg-20: #dde1e6;
    --cg-60: #697077;
    --cg-70: #4d5358;
    --cg-90: #21272a;
    --cg-100: #121619;
    --seal-fill: #daf1f1;
    --seal-check: #60abb6;
    --error: #da1e28;
    --text-base: 0.875rem;
    --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  body {
    min-height: 100vh;
    min-height: 100svh;
    display: grid;
    place-items: center;
    padding: clamp(24px, 5vw, 64px);
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    background-color: var(--cg-10);
    background-image:
      radial-gradient(56% 50% at 50% 44%, rgba(255, 255, 255, 0.96) 0%, rgba(255, 255, 255, 0) 72%),
      radial-gradient(80% 70% at 8% 0%, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0) 60%),
      radial-gradient(80% 80% at 100% 100%, rgba(221, 225, 230, 0.8) 0%, rgba(221, 225, 230, 0) 64%);
  }
  body::after {
    content: "";
    position: fixed;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0.585;
    mix-blend-mode: multiply;
    background-image: url("data:image/svg+xml,${grain}");
    background-size: 180px 180px;
  }
  h1, p { margin: 0; }
  .nowrap { white-space: nowrap; }
  .card {
    position: relative;
    z-index: 1;
    width: min(100%, 27.5rem);
    padding: 2.25rem 2.5rem 1.75rem;
    text-align: center;
    background: linear-gradient(180deg, #ffffff 0%, #fbfcfe 100%);
    border: 1px solid rgba(193, 199, 205, 0.6);
    border-radius: 22px;
    box-shadow:
      0 32px 72px -36px rgba(18, 22, 25, 0.32),
      0 10px 24px -18px rgba(18, 22, 25, 0.16),
      inset 0 1px 0 #ffffff;
  }
  .brand {
    display: flex;
    justify-content: center;
    color: var(--cg-100);
  }
  .brand svg { display: block; width: auto; height: 32px; }
  .rule {
    height: 1px;
    margin: 1.25rem 0 1.9rem;
    background: var(--cg-20);
    border: 0;
  }
  .seal {
    display: grid;
    place-items: center;
    width: 60px;
    height: 60px;
    margin: 0 auto;
    color: var(--seal-check);
    background: var(--seal-fill);
    border-radius: 999px;
  }
  .seal[data-tone="error"] {
    color: var(--error);
    background: #fff5f5;
  }
  .seal svg { width: 45.3px; height: 45.3px; }
  h1 {
    margin-top: 1.25rem;
    color: var(--cg-100);
    font-size: 1.5rem;
    font-weight: 700;
    line-height: 1.22;
    text-wrap: balance;
  }
  .message {
    margin-top: 0.5rem;
    font-size: var(--text-base);
    line-height: 1.5;
    color: var(--cg-70);
    text-wrap: balance;
    overflow-wrap: anywhere;
  }
  .close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 12rem;
    min-height: 3.1rem;
    margin-top: 1.75rem;
    padding: 0.85rem 2.5rem;
    color: #ffffff;
    background: var(--cg-100);
    border: 0;
    border-radius: 999px;
    font: inherit;
    font-size: var(--text-base);
    font-weight: 700;
    line-height: 1;
    letter-spacing: 0.03em;
    cursor: pointer;
    transition:
      background-color 140ms ease,
      transform 140ms ease;
  }
  .close:hover {
    background: var(--cg-90);
  }
  .close:active { transform: translateY(1px); }
  .close:focus-visible {
    outline: 2px solid var(--cg-70);
    outline-offset: 3px;
  }
  .hint {
    margin-top: 0.75rem;
    color: var(--cg-60);
    font-size: 0.8125rem;
    line-height: 1.4;
  }
  .hint[hidden] { display: none; }
  @media (max-width: 460px) {
    .card { padding: 2rem 1.5rem 1.5rem; }
  }
`;

const ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

function shell({ tone, heading, messageHtml }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <meta name="robots" content="noindex" />
    <title>${escapeHtml(heading)} · DeepSeek Harness</title>
    <style>${STYLES}</style>
  </head>
  <body>
    <main class="card" role="status" aria-live="polite">
      <div class="brand">${wordmark}</div>
      <hr class="rule" />
      <div class="seal" data-tone="${tone}" aria-hidden="true">${tone === "error" ? crossIcon : checkIcon}</div>
      <h1>${escapeHtml(heading)}</h1>
      <p class="message">${messageHtml}</p>
      <button class="close" id="close-button" type="button">Close</button>
      <p class="hint" id="close-hint" hidden>Your browser blocked closing this page. Press ⌘W or Ctrl+W to close it.</p>
    </main>
    <script>
      document.getElementById("close-button").addEventListener("click", function () {
        try { window.close(); } catch {}
        setTimeout(function () {
          if (!window.closed) document.getElementById("close-hint").hidden = false;
        }, 200);
      });
    </script>
  </body>
</html>
`;
}

/** Success page for a callback with a usable authorization code. */
export function successPage(email) {
  const messageHtml =
    typeof email === "string" && email.length > 0
      ? `The Claude subscription for ${escapeHtml(email)} is now connected to <span class="nowrap">DeepSeek Harness</span>.`
      : 'Your Claude subscription is now connected to <span class="nowrap">DeepSeek Harness</span>.';
  return shell({
    tone: "success",
    heading: "Authorization successful",
    messageHtml,
  });
}

/** Error page when a callback has no usable authorization code. */
export function errorPage(message) {
  return shell({
    tone: "error",
    heading: "Authorization failed",
    messageHtml: escapeHtml(message),
  });
}
