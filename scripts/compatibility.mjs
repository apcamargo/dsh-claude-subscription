/**
 * Track which DSH releases this plugin has been tested against.
 *
 * `compatibility.json` is the source of truth. `supported` lists tested DSH
 * releases, `previews` lists accepted alpha/beta previews, and `latestTested` is
 * the version the development toolchain must match.
 *
 * `engines.dsh` and every `@deepseek-ai/dsh-*` peer dependency list the exact
 * union of tested versions, not a caret range. DSH checks `engines.dsh` first,
 * so every declaration must agree. Add a release to `compatibility.json` before
 * declaring it compatible.
 *
 * `@deepseek-ai/dsh-*` dev dependencies are pinned to `latestTested`, so tests run
 * on the qualifying release.
 *
 * Usage:
 *   node scripts/compatibility.mjs [check]
 *   node scripts/compatibility.mjs write
 *   node scripts/compatibility.mjs add <version>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

function parseVersion(version) {
  const match = VERSION.exec(version);
  if (match === null) throw new Error(`invalid semantic version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** Compare semantic versions, including prerelease identifiers. */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === 0 ? (b.prerelease.length === 0 ? 0 : 1) : -1;
  }
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const av = a.prerelease[i];
    const bv = b.prerelease[i];
    if (av === bv) continue;
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    const an = /^\d+$/.test(av);
    const bn = /^\d+$/.test(bv);
    if (an && bn) return Number(av) - Number(bv);
    if (an !== bn) return an ? -1 : 1;
    return av < bv ? -1 : 1;
  }
  return 0;
}

function isPreview(version) {
  return ["alpha", "beta"].includes(parseVersion(version).prerelease[0]);
}

function sortedUnique(versions) {
  return [...new Set(versions)].sort(compareVersions);
}

/** Validate the compatibility manifest and return its sorted versions. */
export function testedVersions(compatibility) {
  if (compatibility === null || typeof compatibility !== "object") {
    throw new Error("compatibility.json must contain an object");
  }
  const supported = compatibility.supported ?? [];
  const previews = compatibility.previews ?? [];
  for (const [field, list] of [
    ["supported", supported],
    ["previews", previews],
  ]) {
    if (!Array.isArray(list) || list.some((version) => typeof version !== "string")) {
      throw new Error(`compatibility.json ${field} must be an array of strings`);
    }
    for (const version of list) parseVersion(version);
  }
  const all = sortedUnique([...supported, ...previews]);
  if (all.length === 0) throw new Error("compatibility.json lists no DSH versions");
  const stable = sortedUnique(supported);
  if (!stable.includes(compatibility.latestTested)) {
    throw new Error("compatibility.json latestTested must be a supported (rc or stable) version");
  }
  if (compareVersions(compatibility.latestTested, stable.at(-1)) !== 0) {
    throw new Error("compatibility.json latestTested must be the newest supported version");
  }
  return all;
}

/** Exact union written to engines.dsh and DSH peer dependencies. */
export function compatibilityRange(compatibility) {
  return testedVersions(compatibility).join(" || ");
}

function isDeepSeekDshDependency(name) {
  return name.startsWith("@deepseek-ai/dsh-");
}

function isExactVersion(value) {
  return typeof value === "string" && VERSION.test(value);
}

/**
 * Return disagreements between the compatibility and package manifests. An empty
 * array means they agree.
 */
export function checkCompatibility(manifest, compatibility) {
  const problems = [];
  let range;
  try {
    range = compatibilityRange(compatibility);
  } catch (error) {
    return [error.message];
  }
  const engines = manifest.engines?.dsh;
  if (engines !== range) {
    problems.push(`engines.dsh is ${JSON.stringify(engines)}; expected ${JSON.stringify(range)}`);
  }
  for (const [name, value] of Object.entries(manifest.peerDependencies ?? {})) {
    if (isDeepSeekDshDependency(name) && value !== range) {
      problems.push(
        `peerDependencies[${JSON.stringify(name)}] is ${JSON.stringify(value)}; expected ${JSON.stringify(range)}`,
      );
    }
  }
  const dev = manifest.devDependencies ?? {};
  for (const [name, value] of Object.entries(dev)) {
    if (!name.startsWith("@deepseek-ai/")) continue;
    if (!isExactVersion(value)) {
      problems.push(`devDependencies[${JSON.stringify(name)}] must be pinned to one exact version`);
    }
  }
  for (const name of Object.keys(dev)) {
    if (isDeepSeekDshDependency(name) && dev[name] !== compatibility.latestTested) {
      problems.push(
        `devDependencies[${JSON.stringify(name)}] is ${JSON.stringify(dev[name])}; expected ${JSON.stringify(compatibility.latestTested)}`,
      );
    }
  }
  return problems;
}

/** Copy compatibility declarations and the dev cohort into a manifest. */
export function applyCompatibility(manifest, compatibility) {
  const range = compatibilityRange(compatibility);
  const next = structuredClone(manifest);
  next.engines = { ...next.engines, dsh: range };
  for (const name of Object.keys(next.peerDependencies ?? {})) {
    if (isDeepSeekDshDependency(name)) next.peerDependencies[name] = range;
  }
  for (const name of Object.keys(next.devDependencies ?? {})) {
    if (isDeepSeekDshDependency(name)) next.devDependencies[name] = compatibility.latestTested;
  }
  return next;
}

/** Add a tested DSH version. Non-preview versions enter `supported` and set `latestTested`. */
export function addTestedVersion(compatibility, version) {
  parseVersion(version);
  const next = structuredClone(compatibility);
  if (isPreview(version)) {
    next.previews = sortedUnique([...(next.previews ?? []), version]);
    return next;
  }
  next.supported = sortedUnique([...(next.supported ?? []), version]);
  next.latestTested = version;
  return next;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function main() {
  const [command = "check", argument] = process.argv.slice(2);
  const compatibilityPath = join(ROOT, "compatibility.json");
  const manifestPath = join(ROOT, "package.json");
  const compatibility = readJson(compatibilityPath);
  const manifest = readJson(manifestPath);

  if (command === "check") {
    const problems = checkCompatibility(manifest, compatibility);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`compatibility: ${problem}`);
      console.error(
        "compatibility: run `node scripts/compatibility.mjs write` to sync package.json",
      );
      process.exitCode = 1;
    } else {
      console.log(
        `compatibility: ${compatibilityRange(compatibility)} (dev cohort ${compatibility.latestTested})`,
      );
    }
    return;
  }

  if (command === "write") {
    writeJson(manifestPath, applyCompatibility(manifest, compatibility));
    console.log("compatibility: package.json updated; run `npm install` to refresh the lockfile");
    return;
  }

  if (command === "add") {
    if (argument === undefined)
      throw new Error("usage: node scripts/compatibility.mjs add <version>");
    const nextCompatibility = addTestedVersion(compatibility, argument);
    writeJson(compatibilityPath, nextCompatibility);
    writeJson(manifestPath, applyCompatibility(manifest, nextCompatibility));
    console.log(
      `compatibility: added ${argument}; run \`npm install\` to pin the dev cohort, then \`npm test\``,
    );
    return;
  }

  throw new Error(
    `unknown command ${JSON.stringify(command)}; expected check, write, or add <version>`,
  );
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
