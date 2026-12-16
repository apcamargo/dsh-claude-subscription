/**
 * Apply a settings path operation. `set` creates missing parents. `unset`
 * removes the leaf and ignores missing paths.
 * @param {unknown} value - Document or subtree to update.
 * @param {string[]} path - Path from the document root.
 * @param {{ op: string, value?: unknown }} op - Operation to apply, with the
 *   value for `set`.
 * @returns {unknown} Updated document or subtree. The input is not mutated.
 */
export function applyPathOp(value, path, op) {
  if (path.length === 0) return op.op === "set" ? op.value : undefined;
  const [head, ...rest] = path;
  const base =
    value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  const child = applyPathOp(Object.hasOwn(base, head) ? base[head] : undefined, rest, op);
  const next = { ...base };
  if (child === undefined) delete next[head];
  else next[head] = child;
  return next;
}
