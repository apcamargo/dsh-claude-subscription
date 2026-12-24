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

// Frozen fixture so adding new DSH versions doesn't break these tests.
const record = {
  engines: ">=0.3.0-rc.2 <0.3.1-0",
  latestTested: "0.3.0-rc.3",
  supported: ["0.3.0-rc.2", "0.3.0-rc.3"],
  previews: [],
};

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
  const stale = applyCompatibility(manifest, record);
  stale.engines.dsh = "^0.3.0-rc.2";
  stale.devDependencies["@deepseek-ai/dsh-llm"] = "0.3.0-rc.2";
  const problems = checkCompatibility(stale, record).join("\n");
  assert.match(problems, /engines\.dsh/);
  assert.match(problems, /@deepseek-ai\/dsh-llm/);
});

test("check reports a tested version the engine range would refuse", () => {
  const next = addTestedVersion(record, "0.3.1");
  const problems = checkCompatibility(applyCompatibility(manifest, next), next).join("\n");
  assert.match(problems, /tested version 0\.3\.1 is outside engines/);
});

test("check reports a tested version below the engine range or on an exclusive bound", () => {
  for (const [engines, version] of [
    [">=0.3.0-rc.2 <0.3.1-0", "0.3.0-rc.1"],
    [">0.3.0-rc.2 <0.3.1-0", "0.3.0-rc.2"],
    [">=0.3.0-rc.2 <0.3.0-rc.3", "0.3.0-rc.3"],
  ]) {
    const next = { ...record, engines, supported: [...new Set([version, ...record.supported])] };
    const problems = checkCompatibility(applyCompatibility(manifest, next), next).join("\n");
    assert.ok(problems.includes(`tested version ${version} is outside engines`), engines);
  }
});

test("applying refuses a missing or unreadable engines range", () => {
  for (const [engines, message] of [
    [undefined, /range string/],
    [3, /range string/],
    ["", /comparator/],
    ["^0.3.0", /comparator/],
    [">=0.3.0 <nope", /invalid semantic version/],
  ]) {
    assert.throws(
      () => applyCompatibility(manifest, { ...record, engines }),
      message,
      String(engines),
    );
  }
});

test("applying compatibility data updates ranges and the dev cohort together", () => {
  const stale = structuredClone(manifest);
  stale.engines.dsh = "outdated";
  stale.peerDependencies["@deepseek-ai/dsh-llm"] = "outdated";
  stale.devDependencies["@deepseek-ai/dsh-llm"] = "0.3.0-rc.1";
  stale.devDependencies.unrelated = "1.2.3";
  const updated = applyCompatibility(stale, record);
  assert.equal(updated.engines.dsh, record.engines);
  assert.equal(updated.peerDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.2 || 0.3.0-rc.3");
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.3");
  assert.equal(updated.devDependencies.unrelated, "1.2.3");
});

test("adding an rc version moves the latest tested version and dev cohort", () => {
  const next = addTestedVersion(record, "0.3.0-rc.4");
  assert.equal(next.latestTested, "0.3.0-rc.4");
  const updated = applyCompatibility(manifest, next);
  assert.equal(
    updated.peerDependencies["@deepseek-ai/dsh-llm"],
    "0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4",
  );
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.4");
});

test("adding an alpha/beta preview widens the range without moving the dev cohort", () => {
  const next = addTestedVersion(record, "0.3.0-beta.1");
  assert.equal(next.latestTested, record.latestTested);
  assert.ok(next.previews.includes("0.3.0-beta.1"));
  const updated = applyCompatibility(manifest, next);
  assert.equal(
    updated.peerDependencies["@deepseek-ai/dsh-llm"],
    "0.3.0-beta.1 || 0.3.0-rc.2 || 0.3.0-rc.3",
  );
  assert.equal(updated.devDependencies["@deepseek-ai/dsh-llm"], "0.3.0-rc.3");
});
