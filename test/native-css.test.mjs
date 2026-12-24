/**
 * Tests the copy of DSH's settings styles that the Models card reuses.
 * @module test/native-css.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { assertVariablesDefined, extractRules } from "../scripts/native-css.mjs";

const SOURCE = `
/* comment with .ghost { } inside */
.row, .other { color: red; }
.list .row { gap: 1px; }
.wrapper .row { gap: 2px; }
.row[data-slot='a.b'] { gap: 3px; }
.row { background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E"); }
@media (hover: hover) {
  .row:hover:not(:disabled) { color: blue; }
  .other:hover { color: green; }
}
.list :is(input, button) { margin: 0; }
`;

test("only rules whose classes are all wanted survive, renamed in the selector", () => {
  const flat = (css) => css.replace(/\s+/g, " ");
  assert.equal(
    flat(extractRules(SOURCE, ["row", "list"])),
    flat(
      [
        ".dsh-cs-n-row { color: red; }",
        ".dsh-cs-n-list .dsh-cs-n-row { gap: 1px; }",
        ".dsh-cs-n-row[data-slot='a.b'] { gap: 3px; }",
        `.dsh-cs-n-row { background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E"); }`,
        "@media (hover: hover) {\n  .dsh-cs-n-row:hover:not(:disabled) { color: blue; }\n}",
        ".dsh-cs-n-list :is(input, button) { margin: 0; }",
      ].join("\n"),
    ),
  );
});

test("a class that lost its rules fails the build", () => {
  assert.throws(() => extractRules(SOURCE, ["row", "renamed"]), /no rule left for renamed/);
});

test("a variable defined by a rule that wasn't copied fails the build", () => {
  assert.throws(() => assertVariablesDefined(".a { margin: var(--inset); }"), /--inset/);
  assertVariablesDefined(".a { --inset: 1px; margin: var(--inset) var(--dsw-gap, 0); }");
});
