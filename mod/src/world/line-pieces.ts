// B573 (user, in-session 2026-12-27: "9 yes handle those"): the pieces belt and pipe lines are made of, listed once. At least
// ten lists said what a belt or a pipe is, and rules made for belts forgot pipes: a new route could be planned over old
// belts waiting for pick-up, but old pipes in the same state were walls. A rule names belts or pipes alone only where the
// game treats them differently. Entity types, not names. Pure: no Factorio globals.

/** Belt pieces the factions build. */
export const BELT_PIECES = ["transport-belt", "underground-belt", "splitter"]
/** Pipe pieces the factions build. */
export const PIPE_PIECES = ["pipe", "pipe-to-ground", "pump"]
export const LINE_PIECES = [...BELT_PIECES, ...PIPE_PIECES]

/** Other prototypes that carry items like belts do; no faction builds them. */
const OTHER_BELTS = ["loader", "loader-1x1", "linked-belt", "lane-splitter"]

function setOf(types: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const t of types) out[t] = true
  return out
}

const BELT = setOf([...BELT_PIECES, ...OTHER_BELTS])
const PIPE = setOf(PIPE_PIECES)

export function isBelt(type: string | undefined): boolean {
  return type !== undefined && BELT[type] === true
}

export function isPipe(type: string | undefined): boolean {
  return type !== undefined && PIPE[type] === true
}

/** A piece of a belt or pipe line. */
export function isLine(type: string | undefined): boolean {
  return isBelt(type) || isPipe(type)
}

/** Its direction is part of the plan: every line piece but a plain pipe, which joins on all four sides. */
export function isDirected(type: string | undefined): boolean {
  return isLine(type) && type !== "pipe"
}

/** It joins only what stands beside it. Undergrounds pair with a far end; splitters and pumps join two lines. */
export function isPlain(type: string | undefined): boolean {
  return type === "transport-belt" || type === "pipe"
}
