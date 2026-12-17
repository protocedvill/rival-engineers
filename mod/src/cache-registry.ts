// Debug (soak memory, 2026-12-17): module-level tables that live outside `storage` (caches, memos) register here so
// `memory-census.ts` can size them. A leaf module: it imports nothing, so any module may import it without a cycle.

const registered: Record<string, unknown> = {}

/** Registers a module-level table under `name` (e.g. "library.generatedCache"); returns it, for `const x = cache(...)`. */
export function cache<T>(name: string, table: T): T {
  registered[name] = table
  return table
}

export function registeredCaches(): Record<string, unknown> {
  return registered
}
