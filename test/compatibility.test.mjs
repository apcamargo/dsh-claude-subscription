/** Checks the DSH compatibility record against package.json. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  addTestedVersion,
  applyCompatibility,
  checkCompatibility,
  compareVersions,
  compatibilityRange,
} from "../scripts/compatibility.mjs";

const compatibility = JSON.parse(
  readFileSync(new URL("../compatibility.json", import.meta.url), "utf8"),
);
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("semantic versions compare including prerelease identifiers", () => {
  assert.equal(compareVersions("0.3.0-rc.2", "0.3.0-rc.3"), -1);
  assert.equal(compareVersions("0.3.0-rc.3", "0.3.0"), -1);
  assert.equal(compareVersions("0.3.0", "0.3.0-rc.3"), 1);
  assert.ok(compareVersions("0.3.0-alpha.10", "0.3.0-alpha.2") > 0);
});

test("the range is the exact union of tested versions", () => {
  assert.equal(
    compatibilityRange({ latestTested: "0.3.0-rc.3", supported: ["0.3.0-rc.3", "0.3.0-rc.2"] }),
    "0.3.0-rc.2 || 0.3.0-rc.3",
  );
});

test("compatibility.json and package.json agree", () => {
  assert.deepEqual(checkCompatibility(manifest, compatibility), []);
});

test("check reports an out-of-date engine range and dev cohort", () => {
  const stale = structuredClone(manifest);
  stale.engines.dsh = "^0.3.0-rc.2";
  stale.devDependencies["@deepseek-ai/dsh-llm"] = "0.3.0-rc.2";
  const problems = checkCompatibility(stale, compatibility).join("\n");
  assert.match(problems, /engines\.dsh/);
  assert.match(problems, /@deepseek-ai\/dsh-llm/);
});

test("applying compatibility data updates ranges and the dev cohort together", () => {
  const stale = structuredClone(manifest);
  stale.engines.dsh = "outdated";
  stale.peerDependencies["@deepseek-ai/dsh-llm"] = "outdated";
  stale.devDependencies["@deepseek-ai/dsh-llm"] = "0.3.0-rc.1";
  stale.devDependencies.unrelated = "1.2.3";
  const updated = applyCompatibility(stale, compatibility);
  assert.equal(updated.engines.dsh, "0.3.0-rc.2 || 0.3.0-rc.3");
  assert.equal(updated.peerDependencies["@deepseek-ai/dsh-llm"], updated.engines.dsh);
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.3");
  assert.equal(updated.devDependencies.unrelated, "1.2.3");
});

test("adding an rc version moves the latest tested version and dev cohort", () => {
  const next = addTestedVersion(compatibility, "0.3.0-rc.4");
  assert.equal(next.latestTested, "0.3.0-rc.4");
  assert.ok(next.supported.includes("0.3.0-rc.4"));
  const updated = applyCompatibility(manifest, next);
  assert.equal(updated.engines.dsh, "0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4");
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.4");
});

test("adding an alpha/beta preview widens the range without moving the dev cohort", () => {
  const next = addTestedVersion(compatibility, "0.3.0-beta.1");
  assert.equal(next.latestTested, compatibility.latestTested);
  assert.ok(next.previews.includes("0.3.0-beta.1"));
  const updated = applyCompatibility(manifest, next);
  assert.equal(updated.engines.dsh, "0.3.0-beta.1 || 0.3.0-rc.2 || 0.3.0-rc.3");
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.3");
});
