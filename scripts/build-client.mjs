/**
 * Build `lib/client.js` from `lib/client-models.js` and `lib/client-app.js`.
 *
 * The host loads factory-form CJS clients through `window.__ModuleLoader__.load({ id, factory })`,
 * with a shared-module `require` that supplies `react` and the dsh client packages. This script
 * serializes the helpers and app root to function source. There is no bundler, and the two source
 * files stay the source of truth.
 *
 * Run: node scripts/build-client.mjs
 * `npm test` runs this build first.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as models from "../lib/client-models.js";
import { createClientApp, createOperations } from "../lib/client-app.js";
import { buildNativeCss } from "./native-css.mjs";

// The client-module manifest keys factories by package name, so the wrapper id must match.
const pkgName = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).name;

const HELPER_NAMES = [
  "SETTINGS_NS",
  "ACCOUNT_ROUTE_PREFIX",
  "CATALOG_PREFIX",
  "CATALOG_REFRESH_SUFFIX",
  // Account-route check. lib/credentials.js re-exports isAccountRoute, which reads
  // ACCOUNT_ROUTE_PREFIX, so inline both.
  "isAccountRoute",
  "modelsPathFor",
  // Command text that lib/commands.js and lib/usage.js emit and parse, plus window labels for the
  // composer indicator.
  "USAGE_TAG",
  "ACCOUNT_TAG",
  "ACCOUNT_PREFIX",
  "PLAN_PREFIX",
  "AUTH_PREFIX",
  "ORGANIZATION_PREFIX",
  "TOKEN_PREFIX",
  "NOTE_PREFIX",
  "OBSERVED_PREFIX",
  "ROUTE_PREFIX",
  "NO_USAGE_DATA",
  "EXTRA_LABEL",
  "FIVE_HOUR_LABEL",
  // Adapter failure hint and quota modal wording. client-models.js owns the spelling.
  "OTHER_ACCOUNTS_HINT",
  // Quota-marker helpers and constants. The host sets the marker and the browser clears it.
  "QUOTA_MARKER_PATH",
  "unsetQuotaMarkerOp",
  "QUOTA_MARKER_FRESH_MS",
  "QUOTA_MARKER_SKEW_MS",
  "normalizeRow",
  "availableModelIds",
  "setModelsOp",
  "unsetModelsOp",
  "moveRow",
  "orderCatalogIds",
  "catalogDisplayName",
  "inheritedModel",
  "insertInCatalogOrder",
  "parseCapacity",
  "formatCapacity",
  "invalidCapacities",
  "readAccounts",
  "readQuotaMarker",
  "readMirror",
  "readModelLists",
  "readCatalog",
  "readCatalogSnapshot",
  "nonEmpty",
  "rowsDiffer",
  "popoverAlign",
  "normalizeUsageView",
  "parseUsageText",
  "parseAccountText",
  "splitExtra",
  "resetDetail",
  // Transitive helper dependencies. The app calls withoutClock for usage-card rows, and resetDetail
  // calls withoutClock and countdownDuration. Serialized functions need every module-level binding
  // they reference listed here too. test/client-bundle.test.mjs evaluates the bundle to catch
  // misses.
  "withoutClock",
  "countdownDuration",
  // parseUsageText and parseAccountText read their `Key: value` rows with it.
  "storePrefixedRow",
];

const helperSource = HELPER_NAMES.map((helperName) => {
  const value = models[helperName];
  if (value === undefined)
    throw new Error(`build-client: lib/client-models.js no longer exports ${helperName}`);
  const source = typeof value === "function" ? value.toString() : JSON.stringify(value);
  return `const ${helperName} = ${source};`;
}).join("\n");

const appSource = createClientApp.toString();
// The app reads helpers from the destructured `helpers` bag, not the inlined bindings. Derive that
// bag and check it against HELPER_NAMES. A name in the bag but missing there becomes an undeclared
// identifier in the generated factory and throws a ReferenceError when the client loads.
const helperBag = (() => {
  const destructure = /const\s*\{([^}]*)\}\s*=\s*helpers\b/.exec(appSource);
  if (destructure === null)
    throw new Error("build-client: createClientApp no longer destructures from `helpers`");
  const names = destructure[1]
    .split(",")
    .map((entry) => entry.split(":")[0].trim())
    .filter((name) => name.length > 0);
  const missing = names.filter((name) => !HELPER_NAMES.includes(name));
  if (missing.length > 0) {
    throw new Error(
      `build-client: createClientApp destructures ${missing.join(", ")} from helpers, but scripts/build-client.mjs does not inline them: add them to HELPER_NAMES`,
    );
  }
  return names;
})();
// createOperations is module-level so tests can import it. Inline it beside its caller.
const operationsSource = createOperations.toString();
// The host maps the Tooltip primitive, so this require is guarded and has no
// npm fallback. Without the module or its Tooltip export, the trigger renders
// without a tooltip instead of failing the client factory and the Models-page card with it.
const primitivesSource =
  '(() => { try { return require("@deepseek-ai/dsh-client-ui-primitives/client"); } catch { return undefined; } })()';
// Optional host store for deciding whether a quota failure belongs to this plugin. Without it, the
// notice falls back to Toast.
const clientStoreSource =
  '(() => { try { return require("@deepseek-ai/dsh-client-store"); } catch { return undefined; } })()';

const bundle = `/* eslint-disable */
/* GENERATED by scripts/build-client.mjs. Edit lib/client-app.js and
   lib/client-models.js, then run \`npm run build:client\`. */
/**
 * Browser half of the Claude subscription plugin (factory-form CJS bundle).
 *
 * Mounts the Models-page card in \`settings.models.footer\` (DSH's built-in
 * editor stubs third-party namespaces), \`/claude-usage\` and \`/claude-account\`
 * command cards in \`conversation.chat.commandview\`, and the 5-hour quota mark
 * in \`conversation.input.right\`.
 */
window.__ModuleLoader__.load({
	id: ${JSON.stringify(pkgName)},
	factory: (require) => {
		const React = require("react");
		// React and react-dom are host-mapped, not npm dependencies, and a host may
		// leave react-dom unmapped. The app tolerates an undefined ReactDOM. A
		// missing module must not fail the client factory or drop its slot entries.
		const ReactDOM = (() => { try { return require("react-dom"); } catch { return undefined; } })();
${helperSource}
		const createOperations = ${operationsSource};
		const primitives = ${primitivesSource};
		const storeFactory = ${clientStoreSource}?.createSnapshotStore;
		const nativeCss = ${JSON.stringify(buildNativeCss())};
		return (${appSource})({ React, ReactDOM, pluginName: ${JSON.stringify(pkgName)}, helpers: { ${helperBag.join(", ")} }, primitives, storeFactory, nativeCss });
	},
});
`;

const target = new URL("../lib/client.js", import.meta.url);
const existing = existsSync(target) ? readFileSync(target, "utf8") : undefined;
writeFileSync(target, bundle);
if (existing !== undefined && existing !== bundle) {
  console.log("client bundle rebuilt (lib/client.js changed)");
} else {
  console.log("client bundle is up to date");
}
