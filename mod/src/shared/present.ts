/**
 * B560: the values of a pair that exist, in order. `[a, b]` with an empty `a` is a Lua table whose loop ends before `b`, so a
 * list that may hold `undefined` is never written out; `tools/check-sparse-lists.mjs` (part of `npm run typecheck`) rejects one.
 */
export function present<T>(a: T | undefined, b: T | undefined): T[] {
  const out: T[] = []
  if (a !== undefined) out.push(a)
  if (b !== undefined) out.push(b)
  return out
}
