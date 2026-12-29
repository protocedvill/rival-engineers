/**
 * B65: the supply model the design and the sharing rules use. Every consumer's demand is propagated *up* its providers' inputs,
 * so a node's required output reflects all the demand above it (it used to be sized once, when it was created: a copper smelter
 * planned for 0.183/s carried 0.827/s for 270 game-min). Pure.
 */

/** A producer as the growth model needs it (a `DesignNode`/`LogicalNode` reduced to supply facts). */
export interface SupplyNode {
  role: string
  item: string
  /** Inputs per unit of output. */
  inputs: { item: string; perOutput: number }[]
  /**
   * B464: the other products made alongside `item` (an oil complex's lubricant): how much `item` the module's full-speed
   * recipe mix makes per unit of each.
   */
  alongside?: Record<string, number>
  /** B609: the most it is ever asked for (a built provider that cannot grow); absent: it grows to what is asked. */
  limit?: number
  /** B609: input per second no edge of the plan brings on purpose (a built module outside it does, or it was dropped). */
  elsewhere?: Record<string, number>
}

export interface SupplyEdge {
  from: string
  to: string
  item: string
  rate: number
}

const EPS = 1e-6

/** B609: takes back, in proportion, what the raised belts out of `n` ask beyond `limit`; what they were laid for stays. */
function holdToLimit(n: SupplyNode, limit: number, edges: SupplyEdge[], laid: number[], out: number[]): void {
  const before: Record<string, number> = {}
  const raised: Record<string, number> = {}
  for (const i of out) {
    before[edges[i].item] = (before[edges[i].item] ?? 0) + laid[i]
    raised[edges[i].item] = (raised[edges[i].item] ?? 0) + edges[i].rate - laid[i]
  }
  for (const i of out) {
    const item = edges[i].item
    if (raised[item] <= EPS) continue
    const most = item === n.item ? limit : limit / (n.alongside?.[item] ?? 1)
    const share = math.min(1, math.max(0, most - before[item]) / raised[item])
    edges[i].rate = laid[i] + (edges[i].rate - laid[i]) * share
  }
}

/**
 * Every node's required output once its consumers' demand is propagated up its inputs.
 *
 * Starts from the edges' requested rates and walks consumers-first, raising a provider's requirement where the node it
 * feeds needs more of that item. Mutates each edge's `rate` to the required flow (callers pass a scratch array). Several
 * providers of one item into a node share its requirement in proportion to their edges.
 *
 * B464 (`vf28` seed 44444, 6.3-16 h): a node's edges were added up whatever they carried. An oil complex making 18.67/s
 * of petroleum and 1.67/s of lubricant, asked for 17.67/s and 1.58/s, read as 19.25/s of petroleum: short of its need,
 * so it was marked `providerShort`, no consumer was given to it, and the next design planned another one: 41 were built.
 * Products made together are met together: the requirement is the largest one, in terms of the main product.
 *
 * B609: a node with a `limit` is asked for no more: the belts raised out of it share what it has left, and its own feeds
 * are raised for that much only.
 */
export function requiredRates(nodes: SupplyNode[], edges: SupplyEdge[]): Record<string, number> {
  const laid: number[] = []
  const outgoing: Record<string, number[]> = {}
  for (let i = 0; i < edges.length; i++) {
    laid.push(edges[i].rate)
    ;(outgoing[edges[i].from] ??= []).push(i)
  }
  const rate: Record<string, number> = {}
  // What is asked of each node, per product, in terms of its main product.
  const asked: Record<string, Record<string, number>> = {}
  const byRole: Record<string, SupplyNode> = {}
  const incoming: Record<string, SupplyEdge[]> = {}
  for (const n of nodes) byRole[n.role] = n
  const ask = (role: string, item: string, more: number): void => {
    const n = byRole[role]
    const scale = n !== undefined && item !== n.item ? n.alongside?.[item] : undefined
    // An item the node does not list counts as its main product, as before.
    const product = scale !== undefined ? item : ""
    const by = (asked[role] ??= {})
    by[product] = (by[product] ?? 0) + more * (scale ?? 1)
    rate[role] = math.max(rate[role] ?? 0, by[product])
  }
  for (const e of edges) {
    ask(e.from, e.item, e.rate)
    let list = incoming[e.to]
    if (list === undefined) {
      list = []
      incoming[e.to] = list
    }
    list.push(e)
  }
  // Consumers first (the reverse of the provider-first order): a node's own requirement is final before its providers
  // are raised, so one pass over a DAG replaces the earlier fixpoint. That pass was O(passes x nodes x inputs x edges)
  // with a string key per inner iteration and cost one seed's factory subsystem 40x its previous time.
  const order = depthOrder(nodes, edges)
  for (let i = order.length - 1; i >= 0; i--) {
    const role = order[i]
    const n = byRole[role]
    // B609: every consumer of it is final here. What it cannot give is asked neither of its belts nor of its own feeds.
    if (n?.limit !== undefined && (rate[role] ?? 0) > n.limit) {
      rate[role] = n.limit
      holdToLimit(n, n.limit, edges, laid, outgoing[role] ?? [])
    }
    const out = rate[role] ?? 0
    if (n === undefined || out <= EPS) continue
    const list = incoming[role]
    if (list === undefined) continue
    // B199: parallel providers (B60) feed one input together. Raise them only by what they carry short in total,
    // in proportion to their edges: each raised to the whole input asked a short provider for the consumer's full need.
    const fed: Record<string, number> = {}
    for (const e of list) fed[e.item] = (fed[e.item] ?? 0) + e.rate
    for (const e of list) {
      let per = 0
      for (const inp of n.inputs) if (inp.item === e.item) per += inp.perOutput
      if (per <= EPS) continue
      const total = fed[e.item]
      const need = math.max(0, out * per - (n.elsewhere?.[e.item] ?? 0))
      const want = total > EPS ? (need * e.rate) / total : need
      if (want <= e.rate + EPS) continue
      ask(e.from, e.item, want - e.rate)
      e.rate = want
    }
  }
  return rate
}

/**
 * Roles deepest first: ore before plates before packs. A node with no inputs is depth 0; a node's depth is one more than
 * the deepest provider feeding it, so providers come before the consumers they feed. Deterministic (ties by role) so
 * the design stays reproducible.
 */
export function depthOrder(nodes: SupplyNode[], edges: SupplyEdge[]): string[] {
  const byRole: Record<string, SupplyNode> = {}
  for (const n of nodes) byRole[n.role] = n
  const depth: Record<string, number> = {}
  const visit = (role: string, seen: Record<string, boolean>): number => {
    const cached = depth[role]
    if (cached !== undefined) return cached
    if (seen[role] === true) return 0 // a cycle cannot happen in a recipe graph; stay total anyway
    seen[role] = true
    let d = 0
    for (const e of edges) {
      if (e.to !== role || byRole[e.from] === undefined) continue
      d = math.max(d, visit(e.from, seen) + 1)
    }
    depth[role] = d
    return d
  }
  const order: string[] = []
  for (const n of nodes) order.push(n.role)
  order.sort((a, b) => {
    const da = visit(a, {})
    const db = visit(b, {})
    if (da !== db) return da - db
    if (a < b) return -1
    return a > b ? 1 : 0
  })
  return order
}
