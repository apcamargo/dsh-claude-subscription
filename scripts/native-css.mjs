/**
 * Copies the DSH settings CSS rules the Models card reuses, prefixing classes with `dsh-cs-n-*`.
 * DSH hashes its CSS modules and doesn't export the components, so the rules come from the pinned
 * dev dependencies at build time.
 *
 * @module scripts/native-css
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const NATIVE_PREFIX = "dsh-cs-n-";

export const NATIVE_SOURCES = [
  {
    pkg: "@deepseek-ai/dsh-client-ui-settings-general",
    file: "src/client/GeneralSection.module.css",
    classes: ["group", "groupTitle"],
  },
  {
    pkg: "@deepseek-ai/dsh-client-ui-settings-models",
    file: "src/client/ModelsSection.module.css",
    classes: [
      // Account editor and its footer.
      "editor",
      "editorFooter",
      "editorFooterSticky",
      "editorNotes",
      "editorActions",
      "primaryButton",
      "secondaryButton",
      "advancedHint",
      "error",
      // Foldable heading.
      "fold",
      "foldHead",
      "foldToggle",
      "foldMeta",
      "foldActions",
      "foldBody",
      "textAction",
      // Model rows.
      "modelEmpty",
      "modelList",
      "modelEntry",
      "modelGrip",
      "modelRow",
      "modelSummary",
      "modelSummaryId",
      "modelSummaryName",
      "modelDragPreview",
      "modelName",
      "modelNameLabel",
      "modelAdvanced",
      "modelField",
      "modelFieldLabel",
      "modelInputTypes",
      "modelInputChoices",
      "iconButton",
      "iconButtonDanger",
      "input",
      // Add picker.
      "selectInput",
      "addModelButton",
    ],
  },
];

/** Index after the closing brace matching `open`. */
function blockEnd(css, open) {
  let depth = 0;
  for (let at = open; at < css.length; at += 1) {
    if (css[at] === "{") depth += 1;
    else if (css[at] === "}" && --depth === 0) return at + 1;
  }
  throw new Error("native-css: unbalanced braces");
}

/** Split a selector list on top-level commas (outside `()` and `[]`). */
function splitSelectors(list) {
  const out = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      out.push(current);
      current = "";
    } else current += char;
  }
  out.push(current);
  return out.map((selector) => selector.trim()).filter(Boolean);
}

/** Matches attribute selectors, which are kept as written, or class selectors. */
const CLASS_OR_ATTRIBUTE = /(\[[^\]]*\])|\.([A-Za-z_][\w-]*)/g;

/**
 * Keep the rules whose selectors only use `wanted` classes. Prefix those classes with
 * `NATIVE_PREFIX` and record the matched names in `found`.
 */
function pickRules(css, wanted, found) {
  const rules = [];
  let at = 0;
  while (at < css.length) {
    const open = css.indexOf("{", at);
    if (open < 0) break;
    const end = blockEnd(css, open);
    const prelude = css.slice(at, open).trim();
    const body = css.slice(open + 1, end - 1);
    at = end;
    if (prelude.startsWith("@")) {
      const inner = pickRules(body, wanted, found);
      if (inner.length > 0) rules.push(`${prelude} {\n  ${inner.join("\n  ")}\n}`);
      continue;
    }
    const kept = [];
    for (const selector of splitSelectors(prelude)) {
      const classes = [...selector.matchAll(CLASS_OR_ATTRIBUTE)]
        .map((match) => match[2])
        .filter(Boolean);
      if (classes.length === 0 || !classes.every((name) => wanted.has(name))) continue;
      for (const name of classes) found.add(name);
      kept.push(
        selector.replace(CLASS_OR_ATTRIBUTE, (match, attribute, name) =>
          attribute === undefined ? `.${NATIVE_PREFIX}${name}` : match,
        ),
      );
    }
    if (kept.length > 0) rules.push(`${kept.join(", ")} { ${body.replace(/\s+/g, " ").trim()} }`);
  }
  return rules;
}

/** Extract and prefix rules for `classes` from `css`. Throws if any class has no matching rule. */
export function extractRules(css, classes) {
  const wanted = new Set(classes);
  const found = new Set();
  const rules = pickRules(css.replace(/\/\*[\s\S]*?\*\//g, ""), wanted, found);
  const missing = classes.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(`native-css: no rule left for ${missing.join(", ")}`);
  }
  return rules.join("\n");
}

/**
 * Throw if `css` uses a `var()` not defined locally or by the host theme (`--dsw`/`--ds`/`--dsh`).
 */
export function assertVariablesDefined(css) {
  const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
  const unknown = [...css.matchAll(/var\(\s*(--[\w-]+)/g)]
    .map((match) => match[1])
    .filter((name) => !defined.has(name) && !/^--(dsw|ds|dsh)-/.test(name));
  if (unknown.length > 0) {
    throw new Error(`native-css: undefined variables ${[...new Set(unknown)].join(", ")}`);
  }
}

export function buildNativeCss() {
  const parts = NATIVE_SOURCES.map(({ pkg, file, classes }) => {
    const { version } = require(`${pkg}/package.json`);
    const css = readFileSync(require.resolve(`${pkg}/${file}`), "utf8");
    return `/* From ${pkg}@${version} ${file} */\n${extractRules(css, classes)}`;
  });
  const license = readFileSync(
    require.resolve(`${NATIVE_SOURCES[0].pkg}/package.json`).replace(/package\.json$/, "LICENSE"),
    "utf8",
  );
  const out = `/*\nThe rules below are copied from DeepSeek Harness.\n\n${license.trim()}\n*/\n${parts.join("\n")}\n`;
  assertVariablesDefined(out);
  return out;
}
