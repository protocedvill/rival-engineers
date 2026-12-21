// P74 (c) (user, in-session 2026-12-19: "p74 just (c), and a buffer is fine"): which own belt tiles and chests become
// the steam fuel reserve for a dead steam block's hand restart. Pure (T1 `reserve-pick`).

export interface ReserveCandidate {
  /** The entity's unit number (the deterministic tie-break). */
  id: number
  /** Distance to the nearest steam block being restarted. */
  dist: number
  /** Fuel it holds that no take has reserved yet. */
  amount: number
}

/**
 * Nearest first (unit number on ties), until the picked candidates hold `need`. Candidates holding nothing are left
 * out. Returns the picked unit numbers in that order.
 */
export function pickReserve(cands: ReserveCandidate[], need: number): number[] {
  const list = cands.filter((c) => c.amount > 0)
  list.sort((a, b) => (a.dist !== b.dist ? a.dist - b.dist : a.id - b.id))
  const out: number[] = []
  let have = 0
  for (const c of list) {
    if (have >= need) break
    out.push(c.id)
    have += c.amount
  }
  return out
}
