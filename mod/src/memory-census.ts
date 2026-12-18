// Debug (soak memory, 2026-12-17): what the mod's saved state holds, by part. Some late soak games grew to ~5 GB with a
// factory of ~20k entities; this splits the mod's share from the engine's (the harness probe `memory-census.lua` counts
// the engine's: chunks and entities). Read-only: it walks `storage` and logs, it never changes game state.
//
// Sizes are estimates for 64-bit Lua 5.2: a table's header, one 16-byte slot per array entry, a 40-byte node per hash
// entry, and a string's header plus its bytes (counted once per distinct string). They rank the parts; they are not an
// exact byte count (Lua's allocator overhead is not included).

import { registeredCaches } from "./cache-registry"

declare function collectgarbage(this: void, opt: "count" | "collect" | "stop" | "restart"): number

const TABLE_BYTES = 56
const ARRAY_SLOT_BYTES = 16
const HASH_NODE_BYTES = 40
const STRING_HEADER_BYTES = 24
const USERDATA_BYTES = 40

export interface CensusPart {
  bytes: number
  tables: number
  entries: number
  /** References to engine objects (LuaEntity and the like): their memory is the engine's. */
  refs: number
}

interface Walk {
  tables: LuaTable<AnyNotNil, boolean>
  strings: LuaTable<string, boolean>
}

function newPart(): CensusPart {
  return { bytes: 0, tables: 0, entries: 0, refs: 0 }
}

function sizeOf(value: unknown, w: Walk, into: CensusPart): void {
  const t = type(value)
  if (t === "string") {
    const s = value as string
    if (!w.strings.has(s)) {
      w.strings.set(s, true)
      into.bytes += STRING_HEADER_BYTES + s.length
    }
    return
  }
  if (t === "userdata") {
    into.refs++
    into.bytes += USERDATA_BYTES
    return
  }
  if (t !== "table") return
  const tbl = value as LuaTable<AnyNotNil, unknown>
  if (w.tables.has(tbl)) return
  w.tables.set(tbl, true)
  into.tables++
  into.bytes += TABLE_BYTES
  const n = tbl.length()
  for (const [k, v] of pairs(tbl)) {
    into.entries++
    const arrayKey = type(k) === "number" && (k as number) >= 1 && (k as number) <= n && math.floor(k as number) === k
    into.bytes += arrayKey ? ARRAY_SLOT_BYTES : HASH_NODE_BYTES
    if (!arrayKey) sizeOf(k, w, into)
    sizeOf(v, w, into)
  }
}

/** A deep copy of `v` (engine objects shared, not copied; a table met twice is copied once). */
function deepCopy(v: unknown, seen: LuaTable<AnyNotNil, unknown>): unknown {
  if (type(v) !== "table") return v
  const t = v as LuaTable<AnyNotNil, unknown>
  const had = seen.get(t)
  if (had !== undefined) return had
  const out = new LuaTable<AnyNotNil, unknown>()
  seen.set(t, out)
  for (const [k, x] of pairs(t)) out.set(deepCopy(k, seen) as AnyNotNil, deepCopy(x, seen))
  return out
}

/**
 * The real heap size of `v` in KiB: the growth of the Lua heap while a deep copy of it exists (collector stopped, so
 * no other garbage is freed meanwhile). Strings are shared by the copy, so their bytes are not counted.
 */
function measuredKiB(v: unknown): number | undefined {
  const [ok] = pcall(() => collectgarbage("stop"))
  if (!ok) return undefined
  const before = collectgarbage("count")
  // The collector must run again whatever happens (a copy that fails would leave it stopped for the rest of the game).
  const [copied] = pcall(() => deepCopy(v, new LuaTable()))
  // Read before restarting: the stopped collector has not freed the copy yet.
  const grown = collectgarbage("count") - before
  collectgarbage("restart")
  return copied ? grown : undefined
}

/** The biggest `limit` children of a table, each sized on its own walk (a table two children share counts in both). */
function children(tbl: LuaTable<AnyNotNil, unknown>, limit: number): { key: string; part: CensusPart }[] {
  const out: { key: string; part: CensusPart }[] = []
  for (const [k, v] of pairs(tbl)) {
    // Review: only table children can be big; a plain value needs no walk of its own.
    if (type(v) !== "table") continue
    const part = newPart()
    sizeOf(v, { tables: new LuaTable(), strings: new LuaTable() }, part)
    out.push({ key: tostring(k), part })
  }
  out.sort((a, b) => b.part.bytes - a.part.bytes)
  return out.slice(0, limit)
}

export interface MemoryCensus {
  tick: number
  /** Lua heap of the mod's state in KiB (`collectgarbage("count")`), when Factorio allows the call. */
  luaKiB?: number
  luaError?: string
  /** The Lua heap after a full collection: what is live (the rest of `luaKiB` was garbage not yet collected). */
  liveKiB?: number
  collectError?: string
  total: CensusPart
  /**
   * Loaded modules' exported tables (`package.loaded`), biggest first, not counting anything `storage` holds: caches
   * and other data a module keeps outside the save. Module-local (unexported) tables are not reachable from here.
   */
  modules?: { key: string; part: CensusPart }[]
  /** Module-level caches (`cache-registry.ts`), biggest first, not counting what `storage` holds; `measuredKiB` for the biggest. */
  caches?: { key: string; part: CensusPart; measuredKiB?: number }[]
  /** Each top-level `storage` key, biggest first; `measuredKiB`: its real table size (the biggest `deep` keys). */
  parts: { key: string; part: CensusPart; measuredKiB?: number; top?: { key: string; part: CensusPart }[] }[]
}

/**
 * Sizes `storage` by top-level key, and the biggest `deep` keys one level further (their `limit` biggest children,
 * e.g. which terrain or which plan). The walk visits every table once.
 */
export function memoryCensus(deep = 6, limit = 6): MemoryCensus {
  const census: MemoryCensus = { tick: game.tick, total: newPart(), parts: [] }
  const [ok, kib] = pcall(() => collectgarbage("count"))
  if (ok) census.luaKiB = kib as number
  else census.luaError = tostring(kib)
  if (ok) {
    // A full collection changes no game state (debug only); it splits live data from garbage.
    const [collected, err] = pcall(() => collectgarbage("collect"))
    if (collected) census.liveKiB = collectgarbage("count")
    else census.collectError = tostring(err)
  }
  const root = storage as unknown as LuaTable<AnyNotNil, unknown>
  // First pass: top-level parts with a fresh walk each, so a part's size does not depend on the order of `pairs`.
  const values: unknown[] = []
  for (const [k, v] of pairs(root)) {
    const part = newPart()
    sizeOf(v, { tables: new LuaTable(), strings: new LuaTable() }, part)
    census.parts.push({ key: tostring(k), part })
    values.push(v)
  }
  const order = census.parts.map((_, i) => i)
  order.sort((a, b) => census.parts[b].part.bytes - census.parts[a].part.bytes)
  for (let r = 0; r < order.length && r < deep; r++) {
    const v = values[order[r]]
    if (type(v) === "table") {
      census.parts[order[r]].top = children(v as LuaTable<AnyNotNil, unknown>, limit)
      census.parts[order[r]].measuredKiB = measuredKiB(v)
    }
  }
  census.parts = order.map((i) => census.parts[i])
  const all: Walk = { tables: new LuaTable(), strings: new LuaTable() }
  sizeOf(root, all, census.total)
  // Modules: start from everything `storage` reaches, so shared data counts once (under storage).
  const pkg = (_G as unknown as { package?: { loaded?: LuaTable<string, unknown> } }).package
  const loaded = pkg?.loaded ?? new LuaTable<string, unknown>()
  const mods: { key: string; part: CensusPart }[] = []
  for (const [name, m] of pairs(loaded)) {
    if (type(m) !== "table" || name === "_G") continue
    const part = newPart()
    sizeOf(m, all, part)
    if (part.bytes > 0) mods.push({ key: name, part })
  }
  mods.sort((a, b) => b.part.bytes - a.part.bytes)
  census.modules = mods.slice(0, 12)
  const caches: { key: string; part: CensusPart; measuredKiB?: number }[] = []
  const reg = registeredCaches()
  for (const [name, c] of pairs(reg)) {
    const part = newPart()
    sizeOf(c, all, part)
    caches.push({ key: name, part })
  }
  caches.sort((a, b) => b.part.bytes - a.part.bytes)
  for (let i = 0; i < caches.length && i < deep; i++) if (caches[i].part.bytes > 0) caches[i].measuredKiB = measuredKiB(reg[caches[i].key])
  census.caches = caches.filter((c) => c.part.bytes > 0)
  return census
}

/**
 * Debug (fx7 seed 44444): which field of a big part holds its memory. From `storage.<path>` (dotted keys), each level
 * lists the `limit` biggest table children and descends into the biggest, `levels` times (planner → entries → a job →
 * its search → ...). Read-only, like `memoryCensus`. Each level walks only the subtree it descends into.
 */
export function memoryDrill(path = "planner", levels = 6, limit = 6): { path: string; top: { key: string; part: CensusPart }[] }[] {
  const out: { path: string; top: { key: string; part: CensusPart }[] }[] = []
  let at: unknown = storage
  let where = "storage"
  for (const key of path.split(".")) {
    if (type(at) !== "table") return out
    at = (at as LuaTable<AnyNotNil, unknown>).get(key)
    where = `${where}.${key}`
  }
  for (let i = 0; i < levels && type(at) === "table"; i++) {
    // DeepSeek review: keep the biggest child's value itself (its key's string form may not be unique: 1 and "1").
    const sized: { key: string; part: CensusPart; value: unknown }[] = []
    for (const [k, v] of pairs(at as LuaTable<AnyNotNil, unknown>)) {
      if (type(v) !== "table") continue
      const part = newPart()
      sizeOf(v, { tables: new LuaTable(), strings: new LuaTable() }, part)
      sized.push({ key: tostring(k), part, value: v })
    }
    sized.sort((a, b) => b.part.bytes - a.part.bytes)
    out.push({ path: where, top: sized.slice(0, limit).map((x) => ({ key: x.key, part: x.part })) })
    if (sized.length === 0) break
    at = sized[0].value
    where = `${where}.${sized[0].key}`
  }
  return out
}
