// Factory design (SPEC §5.5 goal graph, §5.8): from a stage target ("labs consume R red packs/s") to the module
// instances and flows that make it, and the diff against what the faction has. Pure: no Factorio globals.
//
// 1. The ratio solver (solver.ts, D21) walks the recipe graph down to raw resources; its consumers-first item order
//    drives the module walk below, and it reports locked recipes (what research must unblock).
// 2. Module selection (generators first, D34 / LayoutPolicy.moduleSelection): each demanded item gets a producer from
//    an ordered list of structural rules over prototypes (resource → mining outpost; one-ingredient furnace recipe →
//    smelter column; a two-ingredient recipe with a one-ingredient intermediate → red line, or a circuit block when
//    the intermediate yields ≥ 2; otherwise an assembler row). Each module is **sized** to its demand by growing its
//    generator parameter in steps (the same quanta `ModuleDef.expand` uses) until its output covers it.
// 3. Topology (D22): point-to-point gives every consumer port its own producer; splitter-tap shares one producer per
//    item (its consumers tap its belt).
// 4. Power and fuel last: the electric demand of every module sizes the steam block; the fuel of furnaces and boilers
//    is then mined (electric drills add power: iterate to a fixed point).
// 5. Capacity (D24/D25): every flow is checked against the usable capacity of the belt it would ride. Remedies in the
//    policy's order: a faster researched tier for that edge; otherwise the whole target is split into n production
//    clusters (parallel routes need parallel port pairs, i.e. module copies). A short producer gets parallel copies
//    for its own item where the layout can merge feeds.

import { feedKey } from "./constraints"
import { CREW, CREW_PORT } from "./crew-stock"
import { ProtoFacts, RecipeFacts } from "../modules/facts"
import { encodeWells } from "../modules/generators"
import { CHEM_ROW_MAX_PLANTS, ENGINE_CELL_MAX_COUNT, GeneratorName, OIL_MAX_UNITS, smelterMaxFurnaces, solarSizes } from "../modules/generators"
import { ModuleDef, Rate } from "../modules/types"
import type { LineLink } from "../planner/layout"
import { availableTiers, BeltTier, decideOverflow, OverflowDecision, tierByBelt } from "../planner/capacity"
import { edgeByRole, FeedNext, labsStanding, LogicalGraph, LogicalNode, mineGain, nodeByRole, NodeKind, rateIn } from "../planner/logical"
import { requiredRates, SupplyEdge, SupplyNode } from "./growth-plan"
import { LayoutPolicy } from "../planner/policy"
import { familyOfRole as roleFamily, nodeServes, rolePower, stampNodeFacts } from "./node-facts"
import type { Serves } from "./node-facts"
import { solveNow, SolveResult } from "./solver"
import { addEntities, buildSeconds, BuildEstimate } from "./power-choice"
import { stockChestSlots } from "./mall-stock"
import { ROBOT_ITEMS } from "./priority-builds"

/** A module kind: a generator, or "curated" (params.id names the curated module). */
export type ModuleKind = GeneratorName | "curated"

export type MakeModule = (this: void, generator: ModuleKind, params: Record<string, unknown>) => ModuleDef

export interface DesignContext {
  /** B205 (user, 2026-11-12): the pole new modules use once it is researched (medium); unset: each generator's default. */
  pole?: string
  /** M7d.6: the entities a fluid route places (pipe, pipe-to-ground, pump), counted for the generated stock. */
  fluidParts?: string[]
  facts: ProtoFacts
  /** Module factory (runtime: the memoised library; T1: the generators with a facts table). */
  make: MakeModule
  /** Technologies researched and recipes enabled for the faction's force. */
  researched: Record<string, boolean>
  /**
   * Existing provider roles whose output cannot be expanded (B60). The design still uses their whole capacity for
   * the consumers they already serve, then plans a parallel provider for the residual; it never grows such a role to
   * an impossible rate or replaces it.
   */
  providerShort?: Record<string, boolean>
  /** B475: provider roles whose belts are not tapped again (`noTap`). */
  untappable?: Record<string, boolean>
  /**
   * D76: roles being retired. Their consumers get a replacement under a distinct parallel role whose edge merges into
   * the belt the retiring provider still feeds, so both feed the consumer until the old one goes (its belt goes with it
   * and the replacement's edge is routed again).
   */
  retiring?: Record<string, boolean>
  /**
   * B575: those of `retiring` that run out of ore. A port that takes one belt only gets their replacement's belt once they
   * are gone, so that mine is planned and built before (`FeedNext`).
   */
  runningOut?: Record<string, boolean>
  /** Actual output capacity of built provider roles by role (used only for a short provider). */
  providerCaps?: Record<string, number>
  /** B641: the most each other placed provider can be booked for (its placed size and its proven growth). */
  providerLimits?: Record<string, number>
  /** Committed draw by provider and consumer port, reserved only when that port is outside this design. */
  providerOverdraw?: Record<string, Record<string, number>>
  /** B247: labs in each built lab array, by role (a short array keeps exactly these). */
  labCounts?: Record<string, number>
  /** Pack ports of installed arrays, in generator order. */
  labPacks?: Record<string, string[]>
  /** Built steam nameplate and the portion supported by its existing fuel feeds. */
  installedSteam?: { role: string; capacity: number; usable: number; grows: boolean }[]
  /**
   * B97: the consumer ports (`role.port`) each built provider role feeds now (its belt edges). A built provider the design
   * has left out keeps them first ("Built first", user decision 2026-10-29).
   */
  providerFeeds?: Record<string, Record<string, boolean>>
  /**
   * M7 (C): items/s below which a top-up into a belt that still feeds its consumer (a merge edge: a short provider's
   * residual, a retiring provider's replacement) gets no provider. 0 = always plan one.
   */
  minTopUp?: number
  /** B71: consumer ports (`role.port`) that cannot take a merged residual: a short provider keeps them whole. */
  noMerge?: Record<string, boolean>
  /** B72: provider roles whose plan folded them into a shared mine whose route then failed: they need a site of their own. */
  ownSite?: Record<string, boolean>
  enabled: Record<string, boolean>
  /** Technologies the faction can research now or later (the research goal): designs may use what they unlock. */
  plannable?: Record<string, boolean>
  /** Resource entities the faction knows about. */
  resources: string[]
  /** D42 / D51: the chest for module buffer depots (smelter columns, assembler rows, circuit blocks), "" or absent = none. */
  buffer?: string
  /**
   * M7d.5 (user request in-session 2026-11-04): the construction-robot stock row puts its robots straight into a
   * roboport at its head, which is the network's hub (`storage` storage chests beside it); its buffer chest is the
   * crew's supply. Absent: robots are collected from the buffer chest only.
   */
  robotHub?: { robot: string; roboport: string; storageChest: string; storage: number }
  /** P136: the placed producers with a chest the crew takes from, by role. */
  chests?: Record<string, boolean>
  /**
   * B396: the usable slots of each buffer chest of a stock row (`module-buffer-slots`; D87: stock rows keep their full
   * slots). A stock row is sized to fill what its buffer chests hold in `STOCK_FILL_SECONDS` (`stockFillRate`). Absent:
   * the stock target's own rate only.
   */
  stockSlots?: number
  /**
   * P110 (`plan-for-final`; user, in-session 2026-12-24): the final target's whole demand per item (items/s, `finalTotals`),
   * the planned rate of each maker already in the graph (by role) and their sum per item. A new maker's feeds are then
   * planned for its machines' full rate, up to what the final total leaves over after the others.
   */
  horizon?: { rates: Record<string, number>; need: Record<string, number>; have: Record<string, number> }
  /** Burner fuel (coal) and entity choices (config defaults, from prototypes). */
  fuel: string
  assembler: string
  furnace: string
  electricDrill: string
  burnerDrill: string
  lab: string
  boiler: string
  engine: string
  /**
   * M7c: assemblers to choose from, best first: a row uses the first whose crafting categories include its recipe's
   * (engines need assembler 2). Absent: `assembler` only.
   */
  assemblers?: string[]
  /** M7c: most ingredients an assembler row takes (2: v1; 3: engines, advanced circuits, blue packs; 4: robot frames). Default 2. */
  rowInputs?: number
  /** M7c: fluid chains (refinery recipe making the intermediate, the machines) and the offshore-pumped fluid. */
  fluidSource?: string
  refinery?: string
  chemPlant?: string
  pumpjack?: string
  /** The fluid an offshore pump gives (water). */
  pumpedFluid?: string
  /**
   * M7d.4 (D81): once this recipe (advanced oil processing) is enabled, petroleum gas and lubricant come from one oil
   * complex per cluster (role `oil-complex`), chemistry recipes from pipe-fed chemistry rows and fluid assembler recipes
   * (electric engines) from assembler rows with a manifold. Default "advanced-oil-processing".
   */
  advancedOil?: string
  /** M7d.4: the fluids the oil complex makes (default petroleum gas and lubricant). */
  oilComplexOutputs?: string[]
  /** P143: petroleum a second each built oil complex is proven able to add by growing where it stands. */
  oilGrows?: Record<string, number>
  /** B576: what is booked of each oil complex, by fluid and consumer port (its surplus burner aside: it takes what is left). */
  oilBooked?: Record<string, Record<string, Record<string, number>>>
  /** P144: the same, planned rates only: a complex is sized for these. What a consumer is measured taking only uses up room (`oilBooked`). */
  oilPlanned?: Record<string, Record<string, Record<string, number>>>
  /**
   * B337 (user, in-session 2026-12-06: "more production", "size for crew draws"): per built module role, the items a
   * second the crew takes from its buffer chests (measured `depotDraw`), counted as one more consumer of its product.
   */
  depotDraw?: Record<string, number>
  /**
   * M7d.4: generators of the roles already in the factory graph. A built (or building) fluid chain keeps its role as
   * a fluid chain after the switch to the oil complex: only new providers and parallel ones use the new modules.
   */
  builtGenerators?: Record<string, string>
  /** B326 (D91): recipes the crew keeps hand-crafting, with their hand-craft rate (`FactoryState.handMade`). */
  handMade?: Record<string, number>
  /** P87: items a second placed of each building (`placed.ts`); it sizes the building's stock row. */
  placed?: Record<string, number>
  /** P87: buildings a wanted in-place upgrade needs: each gets a stock row at once. */
  upgradeParts?: Record<string, boolean>
  /** Science packs the labs take (one belt port each). */
  packs: string[]
  /** Seconds per research unit the lab count is sized for. */
  researchUnitTime: number
  tiers: BeltTier[]
  /** P101: the built belt lines by connection, with the lines they are tapped from and joined to. */
  lines?: Record<string, LineLink>
  policy: LayoutPolicy
  /**
   * Curated modules by the item they make (M6: the green science line). Generators come first (D34); a curated module
   * is used for an item no generator rule can make with a producible input chain.
   */
  curated?: Record<string, string>
  /**
   * B19 (M6): providers are shared through splitter taps once splitters can be built. `keep`: `item@consumer role`
   * (already fed) → its producer's role (it keeps it). New consumers of an item first tap a producer of it with spare capacity
   * (`spare`: item → producer role → planned output minus what its edges carry), else share one new producer per cluster
   * (`item*>first consumer`). Absent: point-to-point.
   * `fallback` (P36 (b), proposed): item → built producer roles, nearest first, that new consumers tap when a new producer
   * of the item could not be placed (the first one takes them all and grows). B393: `fallbackRoom` (role → items/s it
   * can still take: spare full-speed output plus growth in place) caps what each takes; absent, no cap. `blocked` is an exact
   * `provider=>consumer.port` deny-list: the historical assignment stays visible, but the design must not preserve it.
   * `idle`: the standing producers with no consumer; `feeders`: consumer port → its producers with their planned rates, for
   * ports that have several.
   * `at` (B552): where each placed module stands, by role, and `center` the base's: spare is taken from the nearest provider.
   */
  sharing?: { keep: Record<string, string>; spare: Record<string, Record<string, number>>; fallback?: Record<string, string[]>; fallbackRoom?: Record<string, number>; split?: Record<string, boolean>; blocked?: Record<string, boolean>; at?: Record<string, { x: number; y: number }>; next?: Record<string, { role: string; rate: number; built: boolean }>; center?: { x: number; y: number }; idle?: Record<string, boolean>; feeders?: Record<string, { role: string; rate: number }[]> }
  /**
   * M6: the largest share of the stage target production cluster 1 may take (0..1): some of its modules (the previous
   * stage's) can't grow far enough, so the other clusters make the rest. Absent: equal shares.
   */
  cluster1Max?: number
  /**
   * B184 (user, 2026-11-11): steam-block roles that found no shore: planned as inland blocks (`water: "pipe"`) fed by a
   * water-pump module, which needs only a small shore anywhere in reach of a pipe.
   */
  inlandPower?: Record<string, boolean>
  /**
   * B185 (user, 2026-11-11; trigger proposed): the steam blocks' fuel can't be found. Built steam blocks give
   * what their fuel supply can burn (`installedSteam`) and the rest of the power comes from solar fields.
   */
  solarPower?: boolean
  /**
   * B185 (user, 2026-11-11): tiles from the base to the nearest known coal patch no mine uses (`math.huge`: none). A new
   * power role is a solar field when that builds faster than a steam block with a mine there and a belt back
   * (`solarFaster`). Absent: never compared (steam unless `solarPower`).
   */
  coalDistance?: number
  /**
   * B443: built modules that ran dry of burner fuel with no fuel belt while a starved module waits for their product. The
   * design may have moved their demand to newer providers, so they are not among its nodes and nothing asked fuel for them.
   * B447, B563: the same for a module that lost the feed of another input (its ore, its petroleum).
   */
  feedAsks?: { to: string; toPort: string; rate: number; item: string }[]
  /** B57/B61: consumer ports proved sealed while their module waits to relocate; plan no provider for them. */
  noFeed?: Record<string, boolean>
  /**
   * M7d.5 (user, 2026-11-07): from the first blue-science stage on, every new furnace stack is planned at
   * `smelterMaxFurnaces` instead of the smallest column that covers its demand. Growth and sharing policy are unchanged.
   */
  maxSmelters?: boolean
}

export interface DesignTarget {
  /** Science pack consumed by the labs, packs/s. */
  item: string
  perSecond: number
  /** M6: more packs the labs consume at the same time (30 red + 30 green: the green pack here). */
  also?: { item: string; perSecond: number }[]
  /**
   * A mall (material supply for buildings) as a second sink: a curated module whose `chest-out` ports the crew empties,
   * planned at `utilization` of its full-speed inputs (it only runs while its chests have room).
   */
  mall?: { id: string; utilization: number }
  /**
   * M7d.5 (D77, P49): items the faction stocks rather than consumes (construction robots, roboports): each is a sink, a
   * two-machine assembler row whose buffer head collects the product for the crew, planned at `perSecond`.
   */
  stock?: StockItem[]
}

/** A stocked item and the rate its sink is planned at. `generated`: a generated-mall row (`buildStock`), planned last. */
export interface StockItem {
  item: string
  perSecond: number
  generated?: boolean
  /** P87: what is placed of it a second: its row makes at least that. */
  placed?: number
}

/** M7d.5 (P49, approved "about 50"): construction robots stocked, and the time the stock line is sized to make them in. */
export const ROBOT_STOCK = 50
/** M7d.5 (agent, proposed): roboports stocked for the first network (3 x 3 at logistic spacing covers ~210 tiles square). */
export const ROBOPORT_STOCK = 10
/** M7d.5 (agent, proposed): game seconds the stock lines are sized to fill their stock in. */
export const STOCK_FILL_SECONDS = 1800

/**
 * B396 (`rx8` seed 8646103, 13-15.5 h; user, in-session 2026-12-19, declining P75: "if everything is sized correctly
 * there shouldn't be any problems"): the rate a stock row draws its tree at while it fills, items/s of `item`. A stock
 * row's machines run until its buffer chests are full, and each chest keeps `slots` whole stacks (D87), so the row takes
 * `chests x slots x stack` items, not its stock target: ten assembling machines planned over `STOCK_FILL_SECONDS` drew
 * 2 x 50 of them. Sized to its target only, the AM2, storage-chest, pumpjack and robot rows tapped off the blue circuit
 * block (planned 0.32/s of circuits together) took most of what the block made while they filled (even splitters), and
 * the advanced-circuit block got 0.2-0.3 of its 0.55/s for 2.5 game-hours. 0 when the slots or the stack size are
 * unknown.
 */
export function stockFillRate(def: ModuleDef, item: string, slots: number | undefined, stack: number | undefined): number {
  if (slots === undefined || slots <= 0 || stack === undefined || stack <= 0) return 0
  let chests = 0
  for (const e of def.entities) if (e.buffer === true) chests++
  return (chests * slots * stack) / STOCK_FILL_SECONDS
}

/**
 * m7-b222 (user, in-session 2026-11-14: "the solution is build more storage chests"; agent value, proposed): storage
 * chests stocked for the network's depots (each 48 stacks for what the crew and the robots bring back).
 */
export const STORAGE_STOCK = 10

/**
 * M7d.5 (D77, P48): once the technology unlocking construction robots is researched, the faction stocks robots and
 * roboports (each only while its recipe is enabled), and storage chests (m7-b222). `researched` and `enabled` read the
 * force.
 */
export function robotStock(researched: (this: void, tech: string) => boolean, enabled: (this: void, recipe: string) => boolean): { item: string; perSecond: number }[] {
  if (!researched("construction-robotics")) return []
  const out: { item: string; perSecond: number }[] = []
  const count: Record<string, number> = { "construction-robot": ROBOT_STOCK, roboport: ROBOPORT_STOCK, "storage-chest": STORAGE_STOCK }
  for (const item of ROBOT_ITEMS) if (enabled(item)) out.push({ item, perSecond: count[item] / STOCK_FILL_SECONDS })
  return out
}

/** The bootstrap's shortfall action for an item it can neither craft, smelt nor mine. */
export const NO_SOURCE = "no source"

/**
 * m7-b222 (user, in-session 2026-11-14: "add a plastic supply point"): an item the crew needs and has no source for
 * (plastic: a chemical plant's product, no patch, no hand recipe) gets a stock row, whose buffer chest is a supply
 * point. `unsourced` keeps the largest demand seen per item (`noteUnsourced`); the row is sized to make it in
 * `STOCK_FILL_SECONDS`. Only while the item's recipe is enabled.
 */
export function supplyStock(unsourced: Record<string, number> | undefined, enabled: (this: void, recipe: string) => boolean): { item: string; perSecond: number }[] {
  const out: { item: string; perSecond: number }[] = []
  for (const [item, demand] of pairs(unsourced ?? {})) if (enabled(item as string)) out.push({ item: item as string, perSecond: (demand as number) / STOCK_FILL_SECONDS })
  out.sort((a, b) => (a.item < b.item ? -1 : 1))
  return out
}

/**
 * Records the bootstrap's no-source shortfalls in `unsourced` (largest demand per item); true when it changed. P76:
 * `materials` (building materials made in a furnace: stone-brick) are recorded whatever the crew does about them, so
 * the factory makes them too; the crew's own brick site covers the shortfall until the row is built.
 */
export function noteUnsourced(unsourced: Record<string, number>, shortfalls: Record<string, { demand: number; action: string }> | undefined, materials?: Record<string, string>): boolean {
  let changed = false
  for (const [item, f] of pairs(shortfalls ?? {})) {
    if ((f.action !== NO_SOURCE && materials?.[item as string] === undefined) || f.demand <= (unsourced[item as string] ?? 0)) continue
    unsourced[item as string] = f.demand
    changed = true
  }
  return changed
}

/** B205 (agent, proposed): of each building the generated stock makes (`buildStock`), how many the factory keeps. */
export const BUILD_STOCK = 10
/**
 * B205 (agent, proposed): a building gets a stock row once the design places at least this many. M7d.6 (user,
 * in-session 2026-11-16: widen the generated stock): 1, every building the factory builds with (D79).
 */
export const BUILD_STOCK_MIN = 1

/**
 * B326 (D91, agent, proposed): before robots come, a building gets a generated stock row once the crew has hand-crafted
 * this many of it (afterwards every building does, B205).
 */
export const BUILD_STOCK_HAND_MIN = 10

/**
 * B205 (user, in-session 2026-11-12: "try and get the rest higher up so we can have bots actually building"; D79's
 * generated mall): once the mall is in the design, every building the design's modules place at least
 * `BUILD_STOCK_MIN` times that neither the mall nor another stock row makes gets a stock row of its own (labs, stone
 * furnaces, steam engines and boilers, medium poles...), while its recipe is enabled and machines can make its chain.
 * Its buffer head is a passive provider once researched, so robots build from it. `have`: items already stocked.
 * Only once the faction has robots coming (a built robot-cell or roboport module): before that nothing builds from the
 * stock, and its rows (each with feeder rows, at a few hundredths a second) joined the robot chain's cluster, which then
 * took ~40 game min to plan and failed (b205-222, min 300-420: still no robots).
 */
export function buildStock(ctx: DesignContext, d: Design, target: DesignTarget, have: Record<string, boolean>): StockItem[] {
  if (target.mall === undefined) return []
  let robots = false
  for (const [, gen] of pairs(ctx.builtGenerators ?? {})) if (gen === "robot-cell" || gen === "roboport") robots = true
  // B326 (D91): before robots, only the buildings the crew keeps hand-crafting (B205 waited for robots because the rows
  // joined the robot chain's cluster; since B211 each row plans as its own goal, after the production layers).
  if (!robots && ctx.handMade === undefined && ctx.upgradeParts === undefined) return []
  const made: Record<string, boolean> = { ...have }
  const [ok, mall] = pcall(ctx.make, "curated", { id: target.mall.id })
  if (ok) for (const p of (mall as ModuleDef).ports) if (p.kind === "chest-out" && p.item !== undefined) made[p.item] = true
  const count: Record<string, number> = {}
  const items: string[] = []
  const place = (entity: string): void => {
    const item = ctx.facts.itemToPlace(entity) ?? entity
    if (count[item] === undefined) items.push(item)
    count[item] = (count[item] ?? 0) + 1
  }
  for (const n of d.nodes) for (const e of n.def.entities) place(e.name)
  // M7d.6: the routes between modules too: each belt edge's belt, each fluid edge's pipe parts (pumps on a long line),
  // and the poles of the pole lines (one per edge stands in for the line).
  for (const e of d.edges) {
    if (ctx.facts.isFluid?.(e.item) === true) for (const part of ctx.fluidParts ?? []) place(part)
    else place(e.belt)
    place(ctx.pole ?? "small-electric-pole")
  }
  // P91 (user, in-session 2026-12-23; B482): the route planner raises routes a belt tier after the design, so the design's
  // own edges miss the belts the crew then makes by hand all game.
  const handPlaced = (entity: string): void => {
    const r = ctx.facts.recipeForItem(ctx.facts.itemToPlace(entity) ?? entity)
    if (r !== undefined && ctx.handMade?.[r] !== undefined) place(entity)
  }
  // P121 (user, in-session 2026-12-27: "have machine for underground belts and splitters"): no design edge names them.
  for (const t of ctx.tiers) for (const part of [t.belt, t.underground, t.splitter]) handPlaced(part)
  // P135 (user, in-session 2026-12-28: "everything else used commonly should also go in the mall"): the design names
  // stone furnaces, plain inserters and assembler 1s; the crew upgrades them in place, and made every upgrade by hand.
  const seen: Record<string, boolean> = {}
  for (const n of d.nodes) for (const e of n.def.entities) {
    let next = ctx.facts.entity(e.name)?.nextUpgrade
    while (next !== undefined && seen[next] !== true) {
      seen[next] = true
      handPlaced(next)
      next = ctx.facts.entity(next)?.nextUpgrade
    }
  }
  for (const [item] of pairs(ctx.upgradeParts ?? {})) if (count[item] === undefined) {
    items.push(item)
    count[item] = 1
  }
  items.sort()
  const out: StockItem[] = []
  for (const item of items) {
    if (made[item] || count[item] < BUILD_STOCK_MIN) continue
    const recipe = ctx.facts.recipeForItem(item)
    if (recipe === undefined || ctx.enabled[recipe] !== true) continue
    const crafts = ctx.handMade?.[recipe]
    if (!robots && crafts === undefined && ctx.upgradeParts?.[item] !== true) continue
    // `handMade` counts crafts: the row's rate is in items.
    let per = 0
    for (const p of ctx.facts.recipe(recipe)?.products ?? []) if (p.name === item) per += p.amount
    const hand = crafts !== undefined ? crafts * math.max(1, per) : undefined
    if (!makeable(ctx, item, false)) continue
    // B326: at least the rate the crew hand-crafted it at, so the row takes over that work.
    const placed = ctx.placed?.[item]
    out.push({ item, perSecond: math.max(BUILD_STOCK / STOCK_FILL_SECONDS, placed ?? hand ?? 0), generated: true, placed })
  }
  return out
}

/** B185 (agent, proposed): of each solar-field building, how many the factory keeps stocked. */
export const POWER_STOCK = 25

/**
 * B194 (`m7-b193` seed 3333, min ~170): whether machines can make a solar-field building down to raw resources. A stock
 * row for one they can't make failed the whole design ("no module makes wood": the field had small poles then; it has
 * medium poles since the user's 2026-11-12 decision).
 */
function machineMade(ctx: DesignContext, entity: string): boolean {
  return makeable(ctx, ctx.facts.itemToPlace(entity) ?? entity, false)
}

/**
 * B194: whether machines can make every solar-field building (the design researches what is missing). Forced solar
 * (`solarPower`) waited forever on an accumulator stock row the design could not plan (its batteries need advanced oil
 * processing); while this is false, new power stays steam and the coal search goes on.
 */
export function solarBuildable(ctx: DesignContext): boolean {
  const [ok, made] = pcall(ctx.make, "solar-field", { units: 1 })
  if (!ok) return false
  for (const e of (made as ModuleDef).entities) if (!machineMade(ctx, e.name)) return false
  return true
}

/**
 * B185 (user, 2026-11-11: "all stuff for the solar fields should also be crafted automatically"): once a design has a
 * solar field, every building of one (panels, accumulators, poles) is made by machines and stocked like robots: an assembler row
 * with a buffer head, its inputs from the design. Each only while its recipe is enabled.
 */
export function powerStock(ctx: DesignContext, enabled: (this: void, recipe: string) => boolean): { item: string; perSecond: number }[] {
  const [ok, made] = pcall(ctx.make, "solar-field", { units: 1 })
  if (!ok) return []
  const out: { item: string; perSecond: number }[] = []
  const seen: Record<string, boolean> = {}
  for (const e of (made as ModuleDef).entities) {
    const item = ctx.facts.itemToPlace(e.name) ?? e.name
    if (seen[item]) continue
    seen[item] = true
    const recipe = ctx.facts.recipeForItem(item)
    if (recipe === undefined || !enabled(recipe)) continue
    if (!machineMade(ctx, e.name)) continue
    out.push({ item, perSecond: POWER_STOCK / STOCK_FILL_SECONDS })
  }
  out.sort((a, b) => (a.item < b.item ? -1 : 1))
  return out
}

/**
 * B228 (user, in-session 2026-11-17: "medium once steel flows"): the late pole (B205: medium poles once researched) is
 * the default only while every ingredient of its recipe the crew cannot hand-craft has a built producer. `b227-fresh`
 * seed 222 (min 155-959): every layout switched to medium poles at research, while steel came only from rows that
 * needed medium poles (and a steam growth that re-laid its lines with them); nothing was built for 13 game-hours.
 */
export function latePoleSourced(ingredients: string[], handCraftable: (this: void, item: string) => boolean, built: (this: void, item: string) => boolean): boolean {
  for (const item of ingredients) if (!handCraftable(item) && !built(item)) return false
  return true
}

/**
 * B236 (`b235b-222`, min 245-470): the items the crew has a built source for, for `latePoleSourced`: a built stock row
 * (`stock:<item>`) or a producer that keeps the crew's stock (P136, `crew`), whose chest is a supply point. Another
 * production module making the item is not one: its output goes to its consumer's belt (the steel column fed every plate to its engine row, 0.03-0.08/s, then starved), so a
 * power goal planned with medium poles waited 220 game-min on 12 steel while every production goal waited on power.
 */
export function crewSourced(nodes: { role: string; lifecycle: string; item?: string; crew?: number }[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const n of nodes) {
    if (n.lifecycle !== "built") continue
    if ((n.crew ?? 0) > 0 && n.item !== undefined) out[n.item] = true
    const [item] = string.match(n.role, "^stock:([^~]+)")
    if (item !== undefined) out[item] = true
  }
  return out
}

/** M7d.5: the graph role of the row built for the crew's stock of `item`. */
export function stockRole(item: string): string {
  return `stock:${item}`
}

/**
 * P136: whether `d` is the crew's stock (`crew-stock.ts`). It goes to a producer with a chest: the one that has it already,
 * else one with output free, else a new one (`stock:<item>`), which later consumers may join.
 */
function isCrew(d: { to: string }): boolean {
  return d.to === CREW
}

/** The generators that assemble the same item from different inputs: a built one keeps its kind (`addProducer`). */
const ASSEMBLED: Record<string, boolean> = { "assembler-row": true, "red-line": true, "circuit-block": true, "engine-cell": true, "robot-cell": true }

/** The generators whose solid product passes a chest the crew takes from (`chestFor`). */
const CHESTED: Record<string, boolean> = { "smelter-column": true, "red-line": true, "circuit-block": true, "engine-cell": true, "assembler-row": true, "chem-row": true }

/**
 * P136: the chest a new row of `item` gets: every one but a science pack's. The crew needs no packs, and the two slots took
 * 400 of a starved row's packs before the labs saw one (M7c.8, seed 11).
 */
function chestFor(ctx: DesignContext, item: string): string {
  return ctx.packs.indexOf(item) >= 0 ? "" : ctx.buffer ?? ""
}

/** The role of a new producer of `item` for `first` alone, or for a group it leads (`*`). */
function newRole(item: string, first: { to: string }, group = false): string {
  return isCrew(first) ? stockRole(item) : `${item}${group ? "*" : ""}>${first.to}`
}

export interface DesignPort {
  port: string
  item: string
  /** Planned items/s through the port. */
  rate: number
}

export interface DesignNode {
  role: string
  kind: NodeKind
  generator: ModuleKind
  params: Record<string, unknown>
  def: ModuleDef
  /** Main product and its planned rate (packs/s for labs, W for power). */
  item: string
  need: number
  /** Output capacity for `item` at full speed. */
  capacity: number
  inputs: DesignPort[]
  /** Electric demand at full speed (W); power nodes: supply. */
  powerW: number
  /** Production cluster (1-based) when the target is split. */
  cluster: number
  /** A route-infeasible provider split must use an independent site, not complete the old provider's mine. */
  newSite?: boolean
  /** M7d.6: a generated-mall stock row (`buildStock`): planned in the last production layer. */
  generatedStock?: boolean
  /** P136: what of its output is planned for the crew's chest (items/s). */
  crew?: number
  /** B575: the ports this mine is for once the one it replaces is gone. */
  feedsNext?: FeedNext[]
  /** D69: facts minted with the role (`node-facts.ts`), set once the design is complete. */
  homeCluster?: number
  family?: string
  serves?: Serves
}

export interface DesignEdge {
  /** An existing physical connection whose belt network needs promotion. */
  upgrade?: boolean
  role: string
  item: string
  from: string
  fromPort: string
  to: string
  toPort: string
  rate: number
  /** Rate at the next stage target (policy headroom, D27). */
  headroomRate: number
  belt: string
  decision: OverflowDecision
  /** B60: this edge feeds a consumer already fed by another provider; the router side-loads it into that route. */
  merge?: boolean
}

export interface Design {
  /** Belt capacities used for this design, also used to compare installed tiers. */
  tiers?: BeltTier[]
  target: DesignTarget
  nodes: DesignNode[]
  edges: DesignEdge[]
  electricW: number
  clusters: number
  /** Technologies the design's modules need that are not researched (research unblocks these first). */
  techs: string[]
  /** B647: the belt a built line without an edge here needs for the lines that run over it (edge role → belt). */
  trunks?: Record<string, string>
  /** D24 remedies applied (edge role → what). */
  overflow: Record<string, string>
  errors: string[]
  /**
   * B594: steam blocks whose coal does not cover what they are asked for. Not an error: the plan is complete and its rates
   * hold (`norep9b1` 1459426, 600 min: 17.6 of 17.8 MW kept every belt of the factory at its old rate).
   */
  powerShort: string[]
  solve: SolveResult
  /** B211: items of the generated build stock (`buildStock`): each plans as its own goal, after the production layers. */
  buildStock?: string[]
}

const EPS = 1e-9
/** B185 (proposed): most solar fields one design adds (each up to `SOLAR_MAX_UNITS` units). */
const MAX_SOLAR_FIELDS = 8

// ---------------------------------------------------------------------------------------------------------
// Module rules (generators first)

/**
 * Electric drills for mining outposts: enabled now, or unlockable by research the faction will do (`plannable`), so
 * production designs don't change once the research is done.
 */
function electricDrills(ctx: DesignContext): boolean {
  const recipe = ctx.facts.recipeForItem(ctx.electricDrill) ?? ctx.electricDrill
  if (ctx.enabled[recipe]) return true
  const tech = ctx.facts.unlockedBy(recipe)
  return tech !== undefined && ctx.plannable?.[tech] === true
}

/** Electric drills can be built now (their recipe is enabled), not only planned for. */
function electricDrillsNow(ctx: DesignContext): boolean {
  return ctx.enabled[ctx.facts.recipeForItem(ctx.electricDrill) ?? ctx.electricDrill] === true
}

function resourceFor(ctx: DesignContext, item: string): string | undefined {
  for (const res of ctx.resources) if (ctx.facts.resourceProduct(res) === item) return res
  return undefined
}

/** The generator that makes `item`, by structure of its recipe. */
export function generatorFor(ctx: DesignContext, item: string): GeneratorName | undefined {
  return generatorRule(ctx, item)
}

/**
 * The module that makes `item`: a generator whose inputs can all be made (recursively), else a curated module that
 * makes it (generators first, D34; the green line is curated because an inserter has three ingredients).
 */
export function producerFor(ctx: DesignContext, item: string): ModuleKind | undefined {
  const gen = generatorRule(ctx, item)
  const curated = ctx.curated?.[item]
  // M7c: judged with two-ingredient rows, so a validated curated module (v1's green line) keeps its item even when
  // three-ingredient rows are on; those serve only items no curated module covers. The first M7 soak (`m7x-11`) replaced
  // the green line with a generated inserter row whose circuit route could not be placed.
  if (gen !== undefined && (curated === undefined || makeable({ ...ctx, rowInputs: 2 }, item, false))) return gen
  return curated !== undefined ? "curated" : gen
}

/**
 * B582 (user, in-session 2026-12-27: "Yes on 14, 15, 22"): whether modules can make `item` down to raw resources, the one check for
 * production and stock rows. A water pump needs nothing; the oil complex takes crude oil and water, and a fluid chain
 * makes its own petroleum (B194, B334: neither's fluids have a producer of their own). `curated`: a hand-made module
 * counts as able to make its item; not when asking whether generators can replace it.
 */
function makeable(ctx: DesignContext, item: string, curated: boolean, depth = 0): boolean {
  if (depth > 8) return false
  if (resourceFor(ctx, item) !== undefined) return true
  const gen = curated ? producerFor(ctx, item) : generatorRule(ctx, item)
  if (gen === undefined) return false
  if (gen === "curated" || gen === "fluid-chain" || gen === "water-pump" || gen === "oil-complex") return true
  const inputs = CELLS[item]?.inputs ?? recipeOf(ctx, item)?.ingredients.map((g) => g.name)
  return inputs !== undefined && inputs.every((ing) => makeable(ctx, ing, curated, depth + 1))
}

/**
 * M7d.5: self-contained production cells and the only inputs that cross their boundary. The intermediate (copper
 * cable, gears, pipes, robot frames) is made and consumed inside one module; the design graph sees one provider and
 * no intermediate route.
 */
const CELLS: Record<string, { generator: GeneratorName; inputs: string[] }> = {
  "advanced-circuit": { generator: "circuit-block", inputs: ["electronic-circuit", "plastic-bar", "copper-plate"] },
  "engine-unit": { generator: "engine-cell", inputs: ["steel-plate", "iron-plate"] },
  "construction-robot": { generator: "robot-cell", inputs: ["electric-engine-unit", "battery", "steel-plate", "electronic-circuit"] },
}

function generatorRule(ctx: DesignContext, item: string): GeneratorName | undefined {
  const cell = CELLS[item]
  if (cell !== undefined) return cell.generator
  const fluid = ctx.facts.isFluid?.(item) === true
  // M7c: a fluid resource is pumped (pumpjack field), the offshore-pumped fluid comes from a water pump, and other fluids
  // are made and used inside a module (a fluid chain's petroleum): no producer of their own.
  if (resourceFor(ctx, item) !== undefined) return fluid ? "pumpjack-field" : "mining-outpost"
  const adv = advancedOil(ctx)
  if (fluid) {
    if (item === (ctx.pumpedFluid ?? "water")) return "water-pump"
    if (!adv) return undefined
    if ((ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS).indexOf(item) >= 0) return "oil-complex"
    // M7d.4: a chemistry fluid (sulfuric acid) comes from a chemistry row's manifold.
    const fr = recipeOf(ctx, item)
    return fr !== undefined && chemRowFits(ctx, fr) ? "chem-row" : undefined
  }
  const r = recipeOf(ctx, item)
  if (r === undefined) return undefined
  if (r.ingredients.some((i) => i.fluid === true)) {
    if (adv) {
      // M7d.4: fluids by pipe from their own providers (the oil complex, a water pump, an acid row).
      if (chemRowFits(ctx, r)) return "chem-row"
      const fluids = r.ingredients.filter((i) => i.fluid === true).length
      const solids = r.ingredients.length - fluids
      if (fluids === 1 && solids >= 1 && solids <= 2 && machineFor(ctx, r.category) !== undefined) return "assembler-row"
    }
    return fluidSourceFor(ctx, r) !== undefined ? "fluid-chain" : undefined
  }
  const furnaceCats = ctx.facts.entity(ctx.furnace)?.craftingCategories ?? []
  if (furnaceCats.indexOf(r.category) >= 0 && r.ingredients.length === 1) return "smelter-column"
  if (r.ingredients.length === 2) {
    for (const ing of r.ingredients) {
      const sn = ctx.facts.recipeForItem(ing.name)
      const sub = sn !== undefined ? ctx.facts.recipe(sn) : undefined
      if (sub === undefined || sub.category !== r.category || sub.ingredients.length !== 1) continue
      let amount = 1
      for (const p of sub.products) if (p.name === ing.name) amount = p.amount
      return amount >= 2 ? "circuit-block" : "red-line"
    }
  }
  if (r.ingredients.length >= 1 && r.ingredients.length <= (ctx.rowInputs ?? 2) && machineFor(ctx, r.category) !== undefined) return "assembler-row"
  return undefined
}

/** M7d.4: the fluids the oil complex makes, by default. */
const OIL_COMPLEX_OUTPUTS = ["petroleum-gas", "lubricant"]

function advancedOil(ctx: DesignContext): boolean {
  return ctx.enabled[ctx.advancedOil ?? "advanced-oil-processing"] === true
}

function recipeOf(ctx: DesignContext, item: string): RecipeFacts | undefined {
  const rn = ctx.facts.recipeForItem(item)
  return rn !== undefined ? ctx.facts.recipe(rn) : undefined
}

/** M7d.4: a chemical-plant recipe a chemistry row takes (1–2 fluids, at most 2 solids, one product). */
function chemRowFits(ctx: DesignContext, r: RecipeFacts): boolean {
  if ((ctx.facts.entity(ctx.chemPlant ?? "chemical-plant")?.craftingCategories ?? []).indexOf(r.category) < 0) return false
  const fluids = r.ingredients.filter((i) => i.fluid === true).length
  return fluids >= 1 && fluids <= 2 && r.ingredients.length - fluids <= 2 && r.products.length === 1
}

/** M7c: the first assembler whose crafting categories include `category`. */
function machineFor(ctx: DesignContext, category: string): string | undefined {
  for (const m of ctx.assemblers ?? [ctx.assembler]) if ((ctx.facts.entity(m)?.craftingCategories ?? []).indexOf(category) >= 0) return m
  return undefined
}

/** M7c: the refinery recipe making the fluid a chemistry recipe uses, from a fluid it does not (crude oil → petroleum). */
function fluidSourceFor(ctx: DesignContext, r: RecipeFacts): RecipeFacts | undefined {
  const src = ctx.facts.recipe(ctx.fluidSource ?? "basic-oil-processing")
  if (src === undefined) return undefined
  for (const p of src.products) if (p.fluid === true && r.ingredients.some((i) => i.name === p.name)) return src
  return undefined
}

/** M7c: crude per second of a nominal well (100% yield) when a pumpjack field is sized before its field is known. */
const NOMINAL_WELL = 10

/** Candidate parameter sets for a generator, smallest first. */
function sizes(ctx: DesignContext, gen: GeneratorName, item: string, need: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (gen === "mining-outpost") {
    const resource = resourceFor(ctx, item)!
    const electric = electricDrills(ctx)
    const drill = electric ? ctx.electricDrill : ctx.burnerDrill
    const speed = (ctx.facts.entity(drill)?.miningSpeed ?? 0.5) / (ctx.facts.resourceMiningTime(resource) ?? 1)
    const rowsPerUnit = electric ? 2 : 1
    const maxRows = electric ? 24 : 16
    const perSide = speed * rowsPerUnit
    let belt = ctx.tiers[0]?.belt ?? "transport-belt"
    let maxUnits = maxRows / rowsPerUnit
    for (const tier of [ctx.tiers[0], ...availableTiers(ctx.tiers, ctx.researched)]) {
      if (tier === undefined) continue
      belt = tier.belt
      maxUnits = math.min(maxRows / rowsPerUnit, math.floor(tier.laneCapacity / perSide + EPS))
      if (maxUnits * perSide * 2 + EPS >= need) break
    }
    if (electric) out.push({ resource, rows: 2, sides: 1, drill, belt })
    for (let u = 1; u <= maxUnits; u++) out.push({ resource, rows: u * rowsPerUnit, sides: 2, drill, belt })
  } else if (gen === "smelter-column") {
    const recipe = ctx.facts.recipeForItem(item)!
    const facts = ctx.facts.recipe(recipe)
    const product = facts?.products.find((p) => p.name === item)
    const perFurnace = facts !== undefined && product !== undefined
      ? (ctx.facts.entity(ctx.furnace)?.craftingSpeed ?? 1) * product.amount / facts.energy
      : 0
    let belt = ctx.tiers[0]?.belt ?? "transport-belt"
    let max = smelterMaxFurnaces(ctx.facts, recipe, ctx.furnace, belt)
    // Keep the least expensive belt that can feed a column large enough for its assigned demand.
    for (const tier of availableTiers(ctx.tiers, ctx.researched)) {
      if (max * perFurnace + EPS >= need) break
      const fit = smelterMaxFurnaces(ctx.facts, recipe, ctx.furnace, tier.belt)
      if (fit <= max) continue
      belt = tier.belt
      max = fit
    }
    // M7d.5 (user, 2026-11-07): from the first blue stage on, a furnace stack is always planned at its maximum feasible
    // size. The stage target still decides how many stacks exist; it no longer decides how tall each one is.
    // B175 (user, 2026-11-09): only a stack fed by ore (the size is the ore lane's); steel from plates is sized to need.
    const fromOre = (facts?.ingredients ?? []).some((i) => resourceFor(ctx, i.name) !== undefined)
    const first = ctx.maxSmelters === true && fromOre ? max : 4
    for (let n = first; n <= max; n += 4) out.push({ recipe, furnaces: n, furnace: ctx.furnace, belt, fuel: ctx.fuel, buffer: ctx.buffer ?? "" })
  } else if (gen === "red-line") {
    const buffer = chestFor(ctx, item)
    for (let u = 1; u <= 12; u++) out.push({ recipe: ctx.facts.recipeForItem(item), units: u, machine: ctx.assembler, ...(buffer !== "" ? { buffer } : {}) })
  } else if (gen === "circuit-block") {
    for (let u = 1; u <= 8; u++) out.push({ recipe: ctx.facts.recipeForItem(item), units: u, machine: ctx.assembler, buffer: ctx.buffer ?? "" })
  } else if (gen === "engine-cell") {
    const recipe = ctx.facts.recipeForItem(item)!
    const machine = machineFor(ctx, ctx.facts.recipe(recipe)?.category ?? "crafting") ?? "assembling-machine-2"
    for (let n = 2; n <= ENGINE_CELL_MAX_COUNT; n += 2) out.push({ count: n, machine, buffer: ctx.buffer ?? "iron-chest" })
  } else if (gen === "robot-cell") {
    const recipe = ctx.facts.recipeForItem(item)!
    const machine = machineFor(ctx, ctx.facts.recipe(recipe)?.category ?? "crafting") ?? ctx.assembler
    for (let n = 2; n <= 24; n += 2) out.push({ count: n, machine, buffer: ctx.buffer ?? "iron-chest" })
  } else if (gen === "assembler-row") {
    const recipe = ctx.facts.recipeForItem(item)!
    const machine = machineFor(ctx, ctx.facts.recipe(recipe)?.category ?? "crafting") ?? ctx.assembler
    const buffer = chestFor(ctx, item)
    for (let n = 2; n <= 24; n += 2) out.push({ recipe, count: n, machine, buffer })
  } else if (gen === "fluid-chain") {
    // Fewest machines first: plants, then refineries for them.
    const recipe = ctx.facts.recipeForItem(item)!
    for (let c = 1; c <= 8; c++) for (let r = 1; r <= 2 * c + 1; r++) out.push({ recipe, chemPlants: c, refineries: r, source: ctx.fluidSource ?? "basic-oil-processing", refinery: ctx.refinery ?? "oil-refinery", chemPlant: ctx.chemPlant ?? "chemical-plant" })
  } else if (gen === "chem-row") {
    const recipe = ctx.facts.recipeForItem(item)!
    const buffer = ctx.facts.isFluid?.(item) === true ? "" : chestFor(ctx, item)
    for (let c = 1; c <= CHEM_ROW_MAX_PLANTS; c++) out.push({ recipe, chemPlants: c, chemPlant: ctx.chemPlant ?? "chemical-plant", ...(buffer !== "" ? { buffer } : {}) })
  } else if (gen === "oil-complex") {
    for (let u = 1; u <= OIL_MAX_UNITS; u++) out.push({ units: u, refinery: ctx.refinery ?? "oil-refinery", chemPlant: ctx.chemPlant ?? "chemical-plant" })
  } else if (gen === "pumpjack-field") {
    // Sized on nominal wells (100%, in a row 7 tiles apart): the runtime generates the module from a real field when it
    // plans it, and that field must yield at least this much.
    const resource = resourceFor(ctx, item)!
    for (let n = 1; n <= 16; n++) {
      const wells: { x: number; y: number; perSecond: number }[] = []
      for (let i = 0; i < n; i++) wells.push({ x: 7 * i, y: 0, perSecond: NOMINAL_WELL })
      out.push({ wells: encodeWells(wells), resource, pumpjack: ctx.pumpjack ?? "pumpjack" })
    }
  } else if (gen === "water-pump") {
    out.push({})
  } else if (gen === "steam-block") {
    for (let b = 1; b <= 10; b++) out.push({ boilers: b, fuel: ctx.fuel, boiler: ctx.boiler, engine: ctx.engine })
  } else if (gen === "solar-field") {
    for (const s of solarSizes()) out.push({ ...s })
  }
  // B205 (user, 2026-11-12): medium poles everywhere once researched (a solar field has them anyway).
  if (ctx.pole !== undefined && gen !== "solar-field") for (const p of out) p.pole = ctx.pole
  return out
}

/**
 * B393 (user direction in-session 2026-12-18: "393, can fall back to multiple mines that merge together"): the smaller
 * sizes of a mining outpost, largest first, in the steps `sizes` offers (electric drills: two rows at a time, then one
 * side; burner drills: a row at a time). The planner tries them when no known patch holds the designed size (fx8 seed
 * 222 g107: a 24-drill mine fitted on neither patch's remains while 12-drill mines did); the design then plans a
 * parallel provider for what the smaller mine cannot make, which merges into the same consumers (B60).
 */
export function mineFallbackParams(facts: ProtoFacts, generator: string, params: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (generator !== "mining-outpost" || typeof params.rows !== "number") return out
  const rows = params.rows
  const sides = typeof params.sides === "number" ? params.sides : 2
  if (sides !== 2) return out
  const drill = typeof params.drill === "string" ? params.drill : "electric-mining-drill"
  const big = facts.entity(drill)?.tileW === 3
  const step = big ? 2 : 1
  for (let r = rows - step; r >= step; r -= step) out.push({ ...params, rows: r })
  if (big && rows >= 2) out.push({ ...params, rows: 2, sides: 1 })
  return out
}

function kindOf(gen: ModuleKind): NodeKind {
  if (gen === "mining-outpost") return "outpost"
  if (gen === "steam-block" || gen === "solar-field") return "power"
  if (gen === "lab-array") return "labs"
  return "module"
}

function outputRate(def: ModuleDef, item: string): number {
  let v = 0
  for (const r of def.rates.outputs) if (r.item === item) v += r.perSecond
  return v
}

function powerOf(rates: Rate[]): number {
  let w = 0
  for (const r of rates) if (r.kind === "power" || r.item === "electricity") w += r.perSecond
  return w
}

interface Sized {
  params: Record<string, unknown>
  def: ModuleDef
  capacity: number
  /** Even the biggest size is short of the need. */
  short: boolean
}

/** The smallest size of `gen` whose output of `item` covers `need`. */
function sizeModule(ctx: DesignContext, gen: ModuleKind, item: string, need: number, extra?: Record<string, unknown>): Sized | undefined {
  if (gen === "curated") {
    const id = ctx.curated?.[item]
    if (id === undefined) return undefined
    const [ok, def] = pcall(ctx.make, "curated", { id })
    if (!ok) return undefined
    const d = def as ModuleDef
    const capacity = outputRate(d, item)
    // A curated module has one size and cannot grow.
    return { params: { id }, def: d, capacity, short: capacity + EPS < need }
  }
  let last: Sized | undefined
  for (const base of sizes(ctx, gen, item, need)) {
    const params = extra !== undefined ? { ...base, ...extra } : base
    const [ok, def] = pcall(ctx.make, gen, params)
    if (!ok) break
    const d = def as ModuleDef
    const capacity = outputRate(d, item)
    last = { params, def: d, capacity, short: capacity + EPS < need }
    if (!last.short) return last
    // At its expansion cap: bigger sizes do not exist for this layout (belt lane limits). A solar field has them, in more rows.
    if (gen !== "solar-field" && d.expand !== undefined && d.expand.maxUnits <= 0) break
  }
  return last
}

/** Nameplate ceiling of an available generator, using the same size catalogue as the design. */
export function maximumModuleRate(ctx: DesignContext, gen: ModuleKind, item: string): number {
  return sizeModule(ctx, gen, item, math.huge)?.capacity ?? 0
}

/** P110: whether a generator's machines make something from fed inputs (not mines, wells, pumps, power, labs or curated lines). */
export function isMaker(generator: string | undefined): boolean {
  return generator === "smelter-column" || generator === "assembler-row" || generator === "circuit-block" || generator === "engine-cell" || generator === "red-line" || generator === "chem-row" || generator === "fluid-chain"
}

/**
 * P110: every item's whole demand once `target` runs, from a design on an empty map with every recipe of `recipes` enabled.
 * Undefined when that design has errors.
 */
export function finalTotals(ctx: DesignContext, target: DesignTarget, recipes: Record<string, boolean>): Record<string, number> | undefined {
  // Tables spread in Lua keep a key set to undefined: copy, then clear what the map and the built factory add.
  const c: DesignContext = { ...ctx, enabled: recipes, sharing: ctx.sharing !== undefined ? { keep: {}, spare: {} } : undefined }
  for (const k of ["horizon", "providerShort", "untappable", "retiring", "runningOut", "providerCaps", "providerLimits", "providerOverdraw", "labCounts", "labPacks", "installedSteam",
    "providerFeeds", "noMerge", "ownSite", "oilGrows", "oilBooked", "oilPlanned", "depotDraw", "builtGenerators", "cluster1Max", "inlandPower", "solarPower",
    "coalDistance", "feedAsks", "noFeed", "chests"]) (c as unknown as Record<string, undefined>)[k] = undefined
  const d = design(c, target)
  if (d.errors.length > 0 || d.powerShort.length > 0) return undefined
  const rates: Record<string, number> = {}
  for (const e of d.edges) rates[e.item] = (rates[e.item] ?? 0) + e.rate
  for (const n of d.nodes) if (n.crew !== undefined && n.item !== undefined) rates[n.item] = (rates[n.item] ?? 0) + n.crew
  return rates
}

/** P110: what a maker at `role` is planned for beyond `rate`, items/s: a planned one keeps its rate; a new one takes what is left of the total. */
function planAhead(w: Walk, item: string, role: string, rate: number, booked: number): number {
  const h = w.ctx.horizon
  if (h === undefined) return 0
  const before = h.need[role]
  if (before !== undefined) return math.max(0, before - rate - booked)
  return math.max(0, (h.rates[item] ?? 0) - (h.have[item] ?? 0) - (w.bookedRates[aheadKey(item)] ?? 0) - rate)
}

/**
 * B552: a producer's inputs. Made items follow what is `planned` of it, so only real need calls for new modules. What a
 * mine, field or pump brings follows its machines' full rate (user, in-session 2026-12-27: "the entire ore provider should
 * also be planned for the entire amount"): nothing is upstream of those, so the extra cannot add up along a chain.
 * `full`: its whole rate (the built size for one that stands), `asked`: all that is booked of it, `made`: the rate of `def`.
 * Every cluster walk books the same producer: each asks for the part of the full feed not asked for yet.
 */
function feedPorts(w: Walk, role: string, def: ModuleDef, made: number, planned: number, full: number, asked: number): DesignPort[] {
  const before = w.bookedRates[wholeKey(role)] ?? 0
  const more = math.max(0, math.max(w.ctx.providerCaps?.[role] ?? full, asked) - before)
  w.bookedRates[wholeKey(role)] = before + more
  const share = (rate: number): number => (made > EPS ? math.min(1, rate / made) : 1)
  const raw = inputPorts(def, share(more))
  return inputPorts(def, share(planned)).map((p, i) => (resourceFor(w.ctx, p.item) !== undefined ? raw[i] : p))
}

/** `bookedRates` key of the rate a producer's raw feeds are planned for so far in this design (prefixed: never a role). */
function wholeKey(role: string): string {
  return `whole:${role}`
}

function aheadKey(item: string): string {
  return `ahead:${item}`
}

/** Input ports of a module with their planned rates at `utilization` of full speed. */
/**
 * M7d.5: what keeps `st.item` in stock for the crew: a share of a producer with a chest (P136), but for the robots, whose
 * cell fills its own roboport, and an item whose producer has no chest (`buffer-sink`).
 */
function addStock(ctx: DesignContext, w: Walk, st: StockItem, cluster: number): void {
  const recipe = ctx.facts.recipeForItem(st.item)
  const r = recipe !== undefined ? ctx.facts.recipe(recipe) : undefined
  if (r === undefined) {
    w.errors.push(`stock ${st.item}: no recipe`)
    return
  }
  const hub = ctx.robotHub !== undefined && ctx.robotHub.robot === st.item ? ctx.robotHub : undefined
  // M7d.5 (user, 2026-11-07): the construction-robot stock is one self-contained cell: frames, robots and the first
  // roboport. The cell's first buffer chest fills the roboport, so the stock becomes an active network.
  const stockRoleName = stockRole(st.item)
  const builtStock = ctx.builtGenerators?.[stockRoleName]
  const cell = producerFor(ctx, st.item) === "robot-cell" && (builtStock === undefined || builtStock === "robot-cell")
  const buffer = ctx.buffer !== undefined && ctx.buffer !== "" ? ctx.buffer : "iron-chest"
  const machine = machineFor(ctx, r.category)
  const gen = producerFor(ctx, st.item) ?? (machine !== undefined ? "assembler-row" : undefined)
  // P136: a producer's chest holds it. The least that is asked: what fills the chest (B396), up to the smallest row's rate,
  // or what is placed of it (P87), however many machines that takes.
  if (!cell && builtStock !== "buffer-sink" && gen !== undefined && CHESTED[gen] === true) {
    const least = sizeModule(ctx, gen, st.item, EPS, { buffer })
    if (least !== undefined && least.capacity > EPS) {
      const fill = stockFillRate(least.def, st.item, ctx.stockSlots === undefined ? undefined : stockChestSlots(st.item, ctx.stockSlots), ctx.facts.stackSize?.(st.item))
      w.demands.push({ item: st.item, rate: math.max(st.placed ?? 0, math.min(least.capacity, math.max(st.perSecond, fill))), to: CREW, toPort: CREW_PORT })
      return
    }
  }
  // B334 (user, 2026-12-05: "stock from the oil chain"): an item whose producer has no chest (plastic from the basic-oil
  // fluid chain before advanced oil processing) is stocked by a buffer sink fed from it like any consumer. Codex review: a
  // built buffer sink stays one.
  if (!cell) {
    if (builtStock !== "buffer-sink" && producerFor(ctx, st.item) === undefined) {
      w.errors.push(`stock ${st.item}: no machine for ${r.category}`)
      return
    }
    const sinkParams: Record<string, unknown> = { item: st.item, buffer }
    const [sok, sdef] = pcall(ctx.make, "buffer-sink", sinkParams)
    if (!sok) {
      w.errors.push(`stock ${st.item}: ${tostring(sdef)}`)
      return
    }
    const sd = sdef as ModuleDef
    const srole = stockRole(st.item)
    // B396: its chest fills from its producer's belt like a stock row's.
    const srate = math.max(st.perSecond, stockFillRate(sd, st.item, ctx.stockSlots === undefined ? undefined : stockChestSlots(st.item, ctx.stockSlots), ctx.facts.stackSize?.(st.item)))
    const sinputs: DesignPort[] = [{ port: `in-${st.item}`, item: st.item, rate: srate }]
    const snode: DesignNode = { role: srole, kind: "sink", generator: "buffer-sink", params: sinkParams, def: sd, item: st.item, need: 1, capacity: 1, inputs: sinputs, powerW: powerOf(sd.rates.inputs), cluster }
    if (st.generated === true) snode.generatedStock = true
    w.nodes.push(snode)
    w.demands.push({ item: st.item, rate: srate, to: srole, toPort: `in-${st.item}` })
    return
  }
  const generator = "robot-cell"
  const params: Record<string, unknown> = { count: 2, machine: machine ?? ctx.assembler, buffer, roboport: hub?.roboport ?? "roboport" }
  // P53: the hub's storage chests go with its roboport, in the row's head or the robot cell (D84 had dropped them from
  // the cell: m7-b219 seed 222's network had no storage, so robots had nothing to build from).
  if (hub !== undefined) {
    params.roboport = hub.roboport
    params.storageChest = hub.storageChest
    params.storage = hub.storage
  }
  const [ok, made] = pcall(ctx.make, generator, params)
  if (!ok) {
    w.errors.push(`stock ${st.item}: ${tostring(made)}`)
    return
  }
  const def = made as ModuleDef
  const full = outputRate(def, st.item)
  if (full <= EPS) return
  // B396: sized to fill its buffer chests, not only to make its stock target (a row never draws more than full speed).
  const rate = math.max(st.perSecond, stockFillRate(def, st.item, ctx.stockSlots === undefined ? undefined : stockChestSlots(st.item, ctx.stockSlots), ctx.facts.stackSize?.(st.item)))
  const utilization = math.min(1, rate / full)
  const role = stockRole(st.item)
  const inputs = inputPorts(def, utilization)
  const node: DesignNode = { role, kind: "sink", generator, params, def, item: st.item, need: utilization, capacity: 1, inputs, powerW: powerOf(def.rates.inputs) * utilization, cluster }
  if (st.generated === true) node.generatedStock = true
  w.nodes.push(node)
  for (const p of inputs) if (p.rate > EPS) w.demands.push({ item: p.item, rate: p.rate, to: role, toPort: p.port })
}

/** Adds a demand unless a sealed port is waiting for its consumer's relocation (B57/B61). */
function addDemand(w: Walk, item: string, rate: number, to: string, toPort: string): void {
  if (w.ctx.noFeed?.[`${to}.${toPort}`] === true) return
  w.demands.push({ item, rate, to, toPort })
}

function inputPorts(def: ModuleDef, utilization: number): DesignPort[] {
  const out: DesignPort[] = []
  const count: Record<string, number> = {}
  // M7c: fluid inputs (`pipe-in`) are demands too.
  const isIn = (k: string): boolean => k === "belt-in" || k === "pipe-in"
  for (const p of def.ports) if (isIn(p.kind) && p.item !== undefined) count[p.item] = (count[p.item] ?? 0) + 1
  for (const p of def.ports) {
    if (!isIn(p.kind) || p.item === undefined) continue
    let rate = 0
    for (const r of def.rates.inputs) if (r.item === p.item) rate += r.perSecond
    out.push({ port: p.id, item: p.item, rate: (rate * utilization) / count[p.item] })
  }
  return out
}

function outPort(def: ModuleDef, item: string): string {
  for (const p of def.ports) if ((p.kind === "belt-out" || p.kind === "pipe-out") && p.item === item) return p.id
  return "out"
}

// ---------------------------------------------------------------------------------------------------------
// The walk

export interface Demand {
  item: string
  rate: number
  to: string
  toPort: string
  /** This port is fed by another provider already: the new belt joins that one. */
  merge?: boolean
}

interface Walk {
  ctx: DesignContext
  cluster: number
  suffix: string
  nodes: DesignNode[]
  edges: DesignEdge[]
  demands: Demand[]
  errors: string[]
  /** `Design.powerShort`. */
  powerShort: string[]
  /** A module could not be sized big enough. */
  short: boolean
  /**
   * Output booked against each built or new producer role, shared by all walks. Separate keys track spare taps and
   * cumulative planned demand at a port with measured draw. Power iteration restores the ledger before rebooking fuel.
   */
  bookedRates: Record<string, number>
}

/**
 * The built roles (`providerCaps` keys) of each provider family, each list sorted. Built once per `design` call for its
 * `providerCaps` table (never kept across calls: `design` clears it on entry), so it matches sorting the keys and
 * filtering by family on every call, which cost most of a large base's design.
 */
let familyIndex: { caps: Record<string, number> | undefined; byFamily: Record<string, string[]> } | undefined

function familyRoles(ctx: DesignContext, family: string): string[] {
  if (familyIndex === undefined || familyIndex.caps !== ctx.providerCaps) {
    const roles: string[] = []
    for (const [r] of pairs(ctx.providerCaps ?? {})) roles.push(r as string)
    roles.sort()
    const byFamily: Record<string, string[]> = {}
    for (const r of roles) (byFamily[roleFamily(r)] ??= []).push(r)
    familyIndex = { caps: ctx.providerCaps, byFamily }
  }
  return familyIndex.byFamily[family] ?? []
}

/**
 * B386 (`fx5` seed 3333, 8.7-10.2 h): whether a retiring parallel member of `role`'s family (`role~2`, ...) feeds one of
 * `consumers`' ports. The copper mine `~2` of the red-science line was worked out; only a retiring first member got a
 * replacement (D76), so its share fell back on the first mine, which had no ore left to grow over. No replacement was
 * planned until that mine retired as well, 1.4 game-hours later, and science stopped. Such a member's consumers get a
 * replacement as for the first member; the family's healthy built members keep what they feed (B97). Returns the ports
 * of `consumers` that retiring members feed (the replacement merges there), or undefined when none does.
 */
function retiringFamilyFeeds(ctx: DesignContext, role: string, consumers: Demand[]): Record<string, boolean> | undefined {
  if (ctx.retiring === undefined || ctx.providerFeeds === undefined) return undefined
  let out: Record<string, boolean> | undefined
  for (const r of familyRoles(ctx, roleFamily(role))) {
    if (r === role || ctx.retiring[r] !== true) continue
    const feeds = ctx.providerFeeds[r]
    if (feeds === undefined) continue
    for (const c of consumers) if (feeds[`${c.to}.${c.toPort}`] === true) (out ??= {})[`${c.to}.${c.toPort}`] = true
  }
  return out
}

/** B199: what is left of a built provider's capacity after the walks so far. */
function builtLeft(w: Walk, role: string): number | undefined {
  const cap = w.ctx.providerCaps?.[role]
  return cap === undefined ? undefined : math.max(0, cap - (w.bookedRates[role] ?? 0))
}

/** B641: what a placed provider can still be booked for after the walks so far; undefined for one with no known limit. */
function holdsLeft(w: Walk, role: string): number | undefined {
  if (w.ctx.providerShort?.[role] === true) return builtLeft(w, role)
  const limit = w.ctx.providerLimits?.[role]
  return limit === undefined ? undefined : math.max(0, limit - (w.bookedRates[role] ?? 0))
}

/**
 * Splits a provider's consumers into the part its existing capacity keeps and the residual that needs a parallel
 * provider. A consumer that straddles the capacity is split into two demands on the same port; the residual edge is
 * marked `merge`, so the router side-loads it into the existing route instead of competing for the input port.
 */
/**
 * B60: how the demand on a built provider that cannot grow divides, or undefined when it needs no parallel provider: the
 * consumers it feeds already (`feeds`) come first, then the new ones that fit whole in what is left of its capacity; the rest
 * goes to the parallel provider. B599: before (B301), every new consumer went there, however much the provider had free.
 * `untappable` (`noTap`: its port is walled in, B475) with a belt on that port: it can serve no one new.
 */
export function shortSplit(consumers: Demand[], capacity: number, feeds: Record<string, boolean> | undefined, untappable = false): { keep: Demand[]; rest: Demand[] } | undefined {
  let rate = 0
  for (const c of consumers) rate += c.rate
  const isNew = (c: Demand): boolean => feeds !== undefined && feeds[`${c.to}.${c.toPort}`] !== true
  const fresh = consumers.filter((c) => isNew(c))
  // `fa60` seed 11 (3.6 h): the plastic row fed only its stock chest, which is no consumer in this list, over a belt with
  // no room for a splitter; the circuit row was given to it again after every "no start" (8 in a row, fail fast).
  const closed = untappable && feeds !== undefined && next(feeds)[0] !== undefined
  if (rate <= capacity + EPS && !(closed && fresh.length > 0)) return undefined
  if (fresh.length === consumers.length && !closed) return splitDemand(consumers, capacity)
  const split = splitDemand(consumers.filter((c) => !isNew(c)), capacity)
  let left = closed ? 0 : capacity
  for (const c of split.keep) left -= c.rate
  for (const c of fresh) {
    if (c.rate > left + EPS) {
      split.rest.push(c)
      continue
    }
    split.keep.push(c)
    left -= c.rate
  }
  return split
}

function splitDemand(consumers: Demand[], capacity: number): { keep: Demand[]; rest: Demand[] } {
  const keep: Demand[] = []
  const rest: Demand[] = []
  let room = math.max(0, capacity)
  for (const c of consumers) {
    if (room <= EPS) {
      rest.push(c)
      continue
    }
    if (c.rate <= room + EPS) {
      keep.push(c)
      room -= c.rate
      continue
    }
    keep.push({ ...c, rate: room })
    // P136: the crew's chest is never filled from two rows: with less it only fills slower.
    if (!isCrew(c)) rest.push({ ...c, rate: c.rate - room })
    room = 0
  }
  return { keep, rest }
}

/** B274: roles the walk knows (its nodes and the built providers). */
function knownRole(w: Walk, role: string): boolean {
  if (w.ctx.providerCaps?.[role] !== undefined || w.bookedRates[role] !== undefined) return true
  for (const node of w.nodes) if (node.role === role) return true
  return false
}

/** B274: `candidate` is `<item>>R` for a known role R, or a known role is `<item>>candidate`. */
function collides(w: Walk, candidate: string): boolean {
  const [rest] = string.match(candidate, "^[^>]+>(.+)$")
  if (rest !== undefined && knownRole(w, rest)) return true
  const tail = `>${candidate}`
  const hit = (r: string): boolean => r.length > tail.length && string.sub(r, -tail.length) === tail && string.find(string.sub(r, 1, r.length - tail.length), ">", 1, true)[0] === undefined
  // B305 (acc12 seed 44444, 6-9 h): a role `<item>>candidate` that feeds the candidate itself is the candidate's own
  // input, not another node's provider. A built engine cell `~2` with no consumer yet has its own steel and iron rows
  // (`steel-plate>…~2`): read as a clash, every replan skipped `~2` and planned a new cell. Nine cells (54 engines/min)
  // were built and never connected.
  const prefix = `${candidate}.`
  const feedsCandidate = (r: string): boolean => {
    const feeds = w.ctx.providerFeeds?.[r]
    if (feeds !== undefined) for (const [port] of pairs(feeds)) if (string.sub(port as string, 1, prefix.length) === prefix) return true
    for (const e of w.edges) if (e.from === r && e.to === candidate) return true
    return false
  }
  for (const [r] of pairs(w.ctx.providerCaps ?? {})) if (hit(r as string) && !feedsCandidate(r as string)) return true
  for (const node of w.nodes) if (hit(node.role) && !feedsCandidate(node.role)) return true
  return false
}

/**
 * The next free provider role for a parallel provider (`coal>power`, `coal>power~2`, ...). B68: `~N`, not `#N`: `#N` is
 * also a consumer's suffix (`power#2`, `labs#2`), so `coal>power#2` was both the second coal provider of `power` and the
 * coal supply of `power#2`, and the design merged the two into one node.
 */
function parallelRole(w: Walk, role: string, avoidBuilt = false, spent = false): string {
  // TSTL wraps `string.match`'s returns in a 0-based TS array; [0] is the first capture (empty when no match).
  const m = string.match(role ?? "", "^(.*)~%d+$")
  const base = m[0] !== undefined ? m[0] : (role ?? "provider")
  let n = 2
  for (;;) {
    const candidate = `${base}~${n}`
    // A built provider may not have been emitted into this design yet (or its exact feed may have just been denied).
    // Its role is still occupied: reusing it makes diffDesign bind the replacement to the old graph node.
    let used = candidate === role || w.bookedRates[candidate] !== undefined || (avoidBuilt && w.ctx.providerCaps?.[candidate] !== undefined)
    // B199: a built provider another cluster's walk already used up.
    if (spent && (holdsLeft(w, candidate) ?? builtLeft(w, candidate) ?? 1) <= EPS) used = true
    for (const node of w.nodes) if (node.role === candidate) used = true
    // B274 (acc4 seed 44444, 10.4 h): `~N` is also the suffix of a parallel consumer, so a provider's name can be
    // `<item>><parallel consumer>`. The second steel row of the first engine row (`steel>engine…labs~2`) was the very
    // name of the second engine row's own steel row: the design bound engine row 2's steel feed to the built row that
    // fed engine row 1, its port was taken, and 8 plans failed "no start". Skip a number whose name is a known role's
    // provider name, or whose providers already exist under it.
    if (!used && collides(w, candidate)) used = true
    if (!used) return candidate
    n++
  }
}

function canMergeFeeds(ctx: DesignContext): boolean {
  const splitter = ctx.tiers[0]?.splitter
  return ctx.sharing !== undefined || ctx.policy.topology === "splitter-tap" ||
    (splitter !== undefined && ctx.enabled[ctx.facts.recipeForItem(splitter) ?? splitter] === true)
}

/**
 * Add one provider node. `fixedCapacity` is set when the node is the existing, unexpandable half of a provider group:
 * its design capacity is the real capacity, so the diff does not ask this provider to grow again.
 */
function addProducer(w: Walk, item: string, rate: number, consumers: Demand[], shared = false, sharedRole?: string, fixedCapacity?: number, mergePorts?: Record<string, boolean>, newSite = false, plannedParallel = false): void {
  const ctx = w.ctx
  const crew = consumers.some((c) => isCrew(c))
  // P136: a stock item no production rule covers (three ingredients while rows take two) is made by a row of its own.
  let gen = producerFor(ctx, item) ?? (crew ? "assembler-row" : undefined)
  // M7d.4: a fluid chain already in the factory stays one under its role after the switch to pipe-fed rows.
  const builtRole = sharedRole ?? (ctx.policy.topology === "splitter-tap" || shared ? `${item}${w.suffix}` : newRole(item, consumers[0]))
  if (gen === "chem-row" && ctx.builtGenerators?.[builtRole] === "fluid-chain") {
    const r = recipeOf(ctx, item)
    if (r !== undefined && fluidSourceFor(ctx, r) !== undefined) gen = "fluid-chain"
  }
  // M7d.5: an old save's built row keeps its generator until it is replaced. The new cell's ports (engine-cell iron
  // input, circuit-block split copper, robot-cell frame inputs) do not exist on an assembler row built before the
  // change; planning to them failed "no belt-in port". New roles still get the cell.
  const builtGen = ctx.builtGenerators?.[builtRole]
  // B604: the red line too (since P136 boilers and fast belts are stocked from one; older saves have assembler rows).
  if (builtGen !== undefined && gen !== undefined && ASSEMBLED[builtGen] === true && ASSEMBLED[gen] === true) gen = builtGen as GeneratorName
  if (gen === undefined) {
    w.errors.push(`no module makes ${item}`)
    return
  }
  // D54: a steam block only asks for coal once electric drills are enabled, so no producer here needs burner drills.
  let role = sharedRole ?? (ctx.policy.topology === "splitter-tap" || shared ? `${item}${w.suffix}` : newRole(item, consumers[0]))
  if (role === undefined || role === "") role = `${item}${w.suffix}`
  // D76: the retiring provider's role is still in the graph, so reusing it would make the diff think its replacement
  // already exists. Plan the replacement under a fresh parallel role, merging into the belt the old provider still feeds.
  const familyPorts = sharedRole === undefined && ctx.retiring !== undefined && ctx.retiring[role] !== true ? retiringFamilyFeeds(ctx, role, consumers) : undefined
  if (sharedRole === undefined && ctx.retiring !== undefined && (ctx.retiring[role] === true || familyPorts !== undefined)) {
    // B386 (review): for a retiring later member, only the ports it fed; the healthy members keep theirs (B97 below).
    let ports: Record<string, boolean> | undefined = familyPorts
    if (ports === undefined) {
      ports = {}
      for (const c of consumers) ports[`${c.to}.${c.toPort}`] = true
    }
    mergePorts = mergePorts ?? ports
    role = parallelRole(w, role, true)
    // B81: a replacement never shares the provider it replaces. Folded into the retiring whole-patch mine (D52), it was
    // an alias of that mine and was dropped with it (vps-d68a 5480563 n18).
    newSite = true
  }
  // B97 (user decision in-session 2026-10-29, "Built first"; sweep 3e1c4d7 seed 7625436): built providers of this role's
  // family (`role`, `role~2`, ...) that the design has not used keep the consumers they feed, at their real capacity and
  // under their own roles; only the rest is this role's. Parallel roles are numbered as the design walks, so when a
  // group changed (its first provider gone) a built `~2` dropped out of the design and starved with nothing planning
  // its inputs.
  // Also on the sharing path (a shared role chosen for these consumers, `sharedRole`): sweep 3e1c4d7 seed 7625436's
  // group was planned there, all three consumers on `~3`, and the built `~2` feeding the same ports was left out.
  if (fixedCapacity === undefined && ctx.providerFeeds !== undefined) {
    const family = roleFamily(role)
    const joins: Record<string, boolean> = { ...(mergePorts ?? {}) }
    for (const r of familyRoles(ctx, family)) {
      const cap = builtLeft(w, r)!
      const feeds = ctx.providerFeeds[r]
      if (r === role || cap <= EPS || feeds === undefined || ctx.retiring?.[r] === true) continue
      // Both checks are pure: the consumer test first, it is the cheap one that usually fails.
      const kept = consumers.filter((c) => feeds[`${c.to}.${c.toPort}`] === true)
      if (kept.length === 0) continue
      if (w.nodes.some((n) => n.role === r)) continue
      consumers = consumers.filter((c) => feeds[`${c.to}.${c.toPort}`] !== true)
      const split = splitDemand(kept, cap)
      let keptRate = 0
      for (const c of split.keep) keptRate += c.rate
      addProducer(w, item, keptRate, split.keep, shared, r, cap)
      rate -= keptRate
      // What it can't carry joins its belt from the provider this role plans.
      for (const c of split.rest) {
        joins[`${c.to}.${c.toPort}`] = true
        consumers.push(c)
      }
    }
    if (consumers.length === 0 || rate <= EPS) return
    if (next(joins)[0] !== undefined) mergePorts = joins
  }
  // M7 (C, user request in-session 2026-11-03): a top-up into a belt that still feeds its consumer (a merge edge) below
  // `factory-min-top-up` items/s gets no provider: seed 11 g111 planned a coal mine and a 550-tile belt for 0.004/s.
  // Labs as well (audit 27; user, in-session 2026-12-28: "1, 2, are good").
  const minTopUp = ctx.minTopUp ?? 0
  if (fixedCapacity === undefined && !plannedParallel && minTopUp > 0 && mergePorts !== undefined) {
    const kept = consumers.filter((c) => mergePorts![`${c.to}.${c.toPort}`] !== true || c.rate >= minTopUp - EPS)
    if (kept.length < consumers.length) {
      for (const c of consumers) if (kept.indexOf(c) < 0) rate -= c.rate
      consumers = kept
      if (consumers.length === 0 || rate <= EPS) return
    }
  }
  if (consumers.length === 0 || rate <= EPS) return
  const booked = w.bookedRates[role] ?? 0
  if (gen === "pumpjack-field" && fixedCapacity === undefined && ctx.providerShort?.[role] !== true &&
      (builtLeft(w, role) ?? 0) >= rate - EPS) fixedCapacity = builtLeft(w, role)
  const capacity = fixedCapacity ?? holdsLeft(w, role)
  // B60, B641: a placed provider keeps its existing consumers up to what it can make where it stands. The residual gets a
  // distinct parallel role, rather than one oversized node that can never be satisfied.
  // B199: another cluster's walk may have used all of it; then everything goes to the parallel role, merging into the
  // belts the provider feeds.
  // B599: a new consumer goes to the parallel one only when it does not fit, or when nothing can start at this one's port.
  const feeds = ctx.providerFeeds?.[role]
  const short = fixedCapacity === undefined && capacity !== undefined
  const split = short ? shortSplit(consumers, capacity!, feeds, ctx.providerShort?.[role] === true && ctx.untappable?.[role] === true) : undefined
  if (split !== undefined) {
    const mergePorts: Record<string, boolean> = {}
    for (const c of split.keep) mergePorts[`${c.to}.${c.toPort}`] = true
    if (feeds !== undefined) for (const c of split.rest) if (feeds[`${c.to}.${c.toPort}`] === true) mergePorts[`${c.to}.${c.toPort}`] = true
    // B71: the residual of a straddled port that takes no merge is dropped; that consumer gets what this provider makes.
    // B80: keep the existing connection to a sealed consumer, with the rate the provider can actually supply.
    if (ctx.noMerge !== undefined) {
      const noMerge = ctx.noMerge
      const rest: Demand[] = []
      for (const c of split.rest) {
        const port = `${c.to}.${c.toPort}`
        if (!noMerge[port]) rest.push(c)
        else if (!mergePorts[port]) split.keep.push({ ...c, rate: 0 })
      }
      split.rest = rest
    }
    let restRate = 0
    for (const c of split.rest) restRate += c.rate
    if (split.keep.length > 0) addProducer(w, item, split.keep.reduce((sum, d) => sum + d.rate, 0), split.keep, shared, role, capacity!)
    if (split.rest.length > 0) addProducer(w, item, restRate, split.rest, shared, parallelRole(w, role, false, true), undefined, mergePorts)
    return
  }
  const s = sizeModule(ctx, gen, item, rate + booked, crew && (ctx.buffer ?? "") === "" && CHESTED[gen] === true ? { buffer: "iron-chest" } : undefined)
  if (s === undefined) {
    w.errors.push(`${gen} for ${item}: no valid size`)
    return
  }
  let residual: Demand[] | undefined
  let residualMerges: Record<string, boolean> | undefined
  if (s.short && fixedCapacity === undefined) {
    const room = math.max(0, s.capacity - booked)
    if (canMergeFeeds(ctx) && (room > EPS || booked > EPS)) {
      const split = splitDemand(consumers, room)
      const joins = { ...mergePorts }
      for (const c of split.keep) joins[`${c.to}.${c.toPort}`] = true
      if (!split.rest.some((c) => joins[`${c.to}.${c.toPort}`] && ctx.noMerge?.[`${c.to}.${c.toPort}`] === true)) {
        consumers = split.keep
        rate = room
        residual = split.rest
        residualMerges = joins
      }
    }
    if (residual === undefined) w.short = true
  }
  if (rate <= EPS && residual !== undefined) {
    addProducer(w, item, residual.reduce((sum, d) => sum + d.rate, 0), residual, shared, parallelRole(w, role, false, true), undefined, residualMerges, newSite, true)
    return
  }
  w.bookedRates[role] = booked + rate
  const fullCapacity = fixedCapacity !== undefined ? booked + fixedCapacity : s.capacity
  const util = fullCapacity > EPS ? math.min(1, rate / fullCapacity) : 1
  // P110: its feeds are planned for what the final target still needs of the item, up to its machines' rate.
  const ahead = fixedCapacity === undefined && isMaker(gen) ? planAhead(w, item, role, rate, booked) : 0
  const planned = math.max(rate, math.min(fullCapacity - booked, rate + ahead))
  if (ctx.horizon !== undefined && isMaker(gen) && ctx.horizon.need[role] === undefined) w.bookedRates[aheadKey(item)] = (w.bookedRates[aheadKey(item)] ?? 0) + planned
  const node: DesignNode = {
    role,
    kind: kindOf(gen),
    generator: gen,
    params: s.params,
    def: s.def,
    item,
    need: planned,
    capacity: fullCapacity,
    inputs: feedPorts(w, role, s.def, s.capacity, planned, fullCapacity, booked + rate),
    // D65 (user, 2026-10-28): a module draws power in proportion to how busy it is, like its inputs. Nameplate draw
    // sized power ~7x above the measured load and, once B66 let the excess plan real steam blocks, used up coal patches.
    powerW: powerOf(s.def.rates.inputs) * util,
    cluster: w.cluster,
    newSite: newSite || ctx.ownSite?.[role] === true || undefined,
  }
  w.nodes.push(node)
  const from = outPort(s.def, item)
  // P77 (b): a demand split off a D68 fallback tap carries `merge` itself (its port is fed by the tap).
  for (const c of consumers) w.edges.push(edge(w, node.role, from, c, mergePorts?.[`${c.to}.${c.toPort}`] === true || c.merge === true))
  for (const p of node.inputs) if (p.rate > EPS) addDemand(w, p.item, p.rate, role, p.port)
  if (residual !== undefined) {
    let remaining = 0
    for (const c of residual) remaining += c.rate
    addProducer(w, item, remaining, residual, shared, parallelRole(w, role, false, true), undefined, residualMerges, newSite, true)
  }
}

function edge(w: Walk, from: string, fromPort: string, c: Demand, merge = false): DesignEdge {
  return {
    role: `${from}=>${c.to}.${c.toPort}`,
    item: c.item,
    from,
    fromPort,
    to: c.to,
    toPort: c.toPort,
    rate: c.rate,
    headroomRate: c.rate * w.ctx.policy.headroom,
    belt: w.ctx.tiers[0]?.belt ?? "transport-belt",
    decision: { action: "none" },
    merge: merge || undefined,
  }
}

/**
 * D99 (user decision in-session 2026-12-07): a built provider that cannot grow (`providerShort`) keeps what its capacity
 * carries; what it can't carry goes to built providers of the item with spare first (their `spare` left after the fresh
 * consumers' taps), and only the rest to a parallel provider. `d98r44` seed 44444 (21-26 h): the sulfur row and an oil
 * complex ran on a one-pumpjack crude field while an 8-pumpjack field ~30 tiles away had half its pumpjacks stopped on
 * full outputs, and the design planned a parallel field ~1240 tiles out. A moved demand joins the port's existing belt or
 * pipe (`merge`). Returns, per receiving provider, the ports it joins.
 */
function shortToSpare(w: Walk, byProducer: Record<string, Demand[]>, producers: string[], assign: string[], left: Record<string, number>, shared: NonNullable<DesignContext["sharing"]>): Record<string, Record<string, boolean>> {
  const merge: Record<string, Record<string, boolean>> = {}
  for (const p of [...producers]) {
    const cap = holdsLeft(w, p)
    if (cap === undefined) continue
    const group = byProducer[p]
    let over = -cap
    for (const d of group) over += d.rate
    for (const q of group.length > 0 ? nearestFirst(w, group[group.length - 1], assign) : assign) {
      if (over <= EPS) break
      if (q === p || w.ctx.retiring?.[q] === true) continue
      let room = left[q] ?? 0
      // The group's last demands move first: the first ones are what the short provider keeps (`splitDemand` order).
      for (let i = group.length - 1; i >= 0 && over > EPS && room > EPS; i--) {
        const d = group[i]
        const port = `${d.to}.${d.toPort}`
        if (isCrew(d) || shared.blocked?.[`${q}=>${port}`] === true || w.ctx.noMerge?.[port] === true) continue
        const take = math.min(d.rate, room, over)
        if (take <= EPS) continue
        if (byProducer[q] === undefined) {
          byProducer[q] = []
          producers.push(q)
        }
        if (take >= d.rate - EPS) {
          group.splice(i, 1)
          byProducer[q].push(d)
        } else {
          group[i] = { ...d, rate: d.rate - take }
          byProducer[q].push({ ...d, rate: take })
        }
        merge[q] ??= {}
        merge[q][port] = true
        room -= take
        over -= take
      }
      left[q] = room
    }
  }
  return merge
}

/**
 * B552: `providers` nearest first to where demand `d` is used: its consumer, or, while that is not placed, the first placed
 * module down the chain it is planned for, else the base's center. Those not placed come last; ties by role.
 */
function nearestFirst(w: Walk, d: Demand, providers: string[]): string[] {
  const at = w.ctx.sharing?.at
  if (at === undefined || providers.length < 2) return providers
  let to: string | undefined = d.to
  for (let i = 0; i < 20 && to !== undefined && at[to] === undefined; i++) {
    const from: string = to
    to = w.edges.find((e) => e.from === from)?.to
  }
  const goal = (to !== undefined ? at[to] : undefined) ?? w.ctx.sharing?.center
  if (goal === undefined) return providers
  const away = (p: string): number => (at[p] === undefined ? math.huge : math.abs(at[p].x - goal.x) + math.abs(at[p].y - goal.y))
  return [...providers].sort((a, b) => (away(a) !== away(b) ? away(a) - away(b) : a < b ? -1 : 1))
}

/** P136: whether provider `p` can take demand `d`: the crew's only with a chest. */
function servesCrew(w: Walk, p: string, d: Demand): boolean {
  return !isCrew(d) || w.ctx.chests?.[p] === true
}

/**
 * Demand `d`, kept by `p`, in one part for each producer that feeds its port: `p` and those of other families (P77 (b), D99,
 * B515), each of these its planned rate, or less when less is asked than all were planned for; `p` the rest. Without them the
 * whole demand fell to `p`, which then was too small and got a parallel mine. `p`'s own family is told apart in
 * `addProducer` (B97). Each part follows the rules for its own producer: one that retires gets its share replaced.
 */
function feederParts(d: Demand, p: string | undefined, feeders: { role: string; rate: number }[] | undefined): { d: Demand; from: string | undefined }[] {
  if (p === undefined || feeders === undefined) return [{ d, from: p }]
  let planned = 0
  for (const x of feeders) planned += x.rate
  const scale = planned > d.rate ? d.rate / planned : 1
  const out: { d: Demand; from: string | undefined }[] = []
  let rest = d.rate
  for (const x of feeders) {
    if (roleFamily(x.role) === roleFamily(p) || x.rate * scale <= EPS) continue
    out.push({ d: { ...d, rate: x.rate * scale, merge: true }, from: x.role })
    rest -= x.rate * scale
  }
  if (rest > EPS) out.unshift({ d: { ...d, rate: rest }, from: p })
  return out
}

/** `bookedRates` key of what this design already tapped of provider `p`'s spare `item` (prefixed: never a role). */
function spareKey(item: string, p: string): string {
  return `spare:${item}:${p}`
}

/**
 * B19: consumers already fed keep their producer (grouped by it, under its role); new consumers tap a producer of the
 * item with spare capacity, else share one new producer (`item*>first consumer`); a lone new consumer gets its own.
 * The steam block never waits for production: its fuel demand is never a new shared consumer.
 */
function expandShared(w: Walk, item: string, mine: Demand[], shared: NonNullable<DesignContext["sharing"]>): void {
  const byProducer: Record<string, Demand[]> = {}
  const producers: string[] = []
  const fresh: Demand[] = []
  const alone: Demand[] = []
  // Consumer ports whose existing belt a retiring provider's replacement must side-load into (D76).
  const mergePorts: Record<string, boolean> = {}
  // M7 (B, user request in-session 2026-11-03): which retiring provider fed each such port.
  const heirOf: Record<string, string> = {}
  const waiting: { d: Demand; from: string }[] = []
  const give = (p: string, d: Demand): void => {
    if (byProducer[p] === undefined) {
      byProducer[p] = []
      producers.push(p)
    }
    byProducer[p].push(d)
  }
  const parts: { d: Demand; from: string | undefined }[] = []
  for (const d of mine) {
    // B575: a port without a feed belongs to the mine built for it.
    const p: string | undefined = shared.keep[`${item}@${d.to}@${d.toPort}`] ?? shared.next?.[`${d.to}.${d.toPort}`]?.role ?? shared.keep[`${item}@${d.to}`]
    for (const x of feederParts(d, p, shared.feeders?.[`${d.to}.${d.toPort}`])) parts.push(x)
  }
  for (const part of parts) {
    const d = part.d
    let p = part.from
    if (p !== undefined && shared.blocked?.[`${p}=>${d.to}.${d.toPort}`] === true) p = undefined
    // D76: the provider is retiring. Its consumer needs a replacement that side-loads into the belt it still feeds.
    if (p !== undefined && w.ctx.retiring?.[p] === true) {
      // B260 (bench19 seed 3333): a port that takes no merge keeps the retiring provider's belt until that provider
      // is gone (see the heirs below). Dropped here, before the spare taps and the fallback: handed to a built
      // provider's spare, the sealed port got parallel mines routed into it, and every plan failed "no path".
      if (w.ctx.noMerge?.[`${d.to}.${d.toPort}`] === true) {
        if (w.ctx.runningOut?.[p] === true) waiting.push({ d, from: p })
        continue
      }
      // B575: a mine built for a port that takes a second belt after all (a new stage forgets what failed) joins it now.
      const own = shared.next?.[`${d.to}.${d.toPort}`]?.role
      if (own !== undefined) {
        if (byProducer[own] === undefined) {
          byProducer[own] = []
          producers.push(own)
        }
        byProducer[own].push({ ...d, merge: true })
        continue
      }
      mergePorts[`${d.to}.${d.toPort}`] = true
      heirOf[`${d.to}.${d.toPort}`] = p
      p = undefined
    }
    if (p !== undefined) give(p, d)
    else fresh.push(d)
  }
  producers.sort()
  const spare = shared.spare[item] ?? {}
  // M7d.5: a provider with spare but **no consumer in this walk** is still a valid tap. Its old consumer may sit in a
  // different goal (the water line feeding an older sulfur row). Without this, every new fluid consumer got a new
  // provider and its line was planned through the built base, while a same-fluid line with room ran beside the port.
  const assign = producers.slice()
  for (const [p] of pairs(spare)) if (assign.indexOf(p as string) < 0) assign.push(p as string)
  assign.sort()
  // D99: what each provider's spare still holds after the fresh consumers' taps (read by the short providers below).
  const left: Record<string, number> = {}
  // Codex review (D99): the spare snapshot is shared by every cluster of the design; what earlier clusters tapped of it
  // is booked in `bookedRates` (which the power redo restores with the rest), so two clusters never claim the same room.
  const startRoom: Record<string, number> = {}
  for (const p of assign) {
    const room = math.max(0, (spare[p] ?? 0) - (w.bookedRates[spareKey(item, p)] ?? 0))
    startRoom[p] = room
    left[p] = room
    if (room > EPS && byProducer[p] === undefined) {
      byProducer[p] = []
      producers.push(p)
    }
  }
  const early = waiting.filter((x) => shared.next?.[`${x.d.to}.${x.d.toPort}`] !== undefined || !bookAhead(w, x.d, assign, left, shared))
  const rest: Demand[] = []
  for (const d of fresh) {
    let taken = false
    for (const p of nearestFirst(w, d, assign)) {
      // B235: a feed a failed plan blocked (`providerNoTap`) is not offered again as a tap of the same provider's spare.
      // Only kept consumers were checked, so a new consumer was handed straight back to the provider whose route had
      // failed, and every replan repeated it (b233 seed 222, g17-g20: labs~2 from the mall's boxed-in iron smelter).
      if (left[p] <= EPS || d.rate > left[p] + EPS || !servesCrew(w, p, d) || shared.blocked?.[`${p}=>${d.to}.${d.toPort}`] === true) continue
      left[p] -= d.rate
      byProducer[p].push(d)
      taken = true
      break
    }
    if (!taken) rest.push(d)
  }
  // B515 / P124 (user, in-session 2026-12-30: "they should only be reassigned if the plan says there is capacity"): what no
  // producer holds whole, those that stand with no consumer supply in part, as far as their room goes (P77 (b)'s rule).
  // In `need9` 14 of 17 idle mines had lost the smelter they were built for and gave less than another one's whole draw, so
  // a further mine was built each time (7718665: 4.2 and 4.8/s idle for 11 h beside a new mine for 12.5/s).
  fresh.length = 0
  const minPart = math.max(w.ctx.minTopUp ?? 0, EPS)
  for (const d of rest) {
    const port = `${d.to}.${d.toPort}`
    let need = d
    if (!isCrew(d) && w.ctx.noMerge?.[port] !== true) {
      for (const p of nearestFirst(w, d, assign)) {
        const take = math.min(left[p], need.rate)
        if (shared.idle?.[p] !== true || shared.blocked?.[`${p}=>${port}`] === true || take < minPart - EPS) continue
        left[p] -= take
        byProducer[p].push({ ...need, rate: take, merge: need.merge === true || mergePorts[port] === true })
        need = { ...need, rate: need.rate - take, merge: true }
        if (need.rate <= EPS) break
      }
    }
    // A rest too small for a belt of its own gets no producer, as for any other top-up (`minTopUp`).
    if (need === d || need.rate >= minPart - EPS) fresh.push(need)
  }
  const shortMerge = shortToSpare(w, byProducer, producers, assign, left, shared)
  for (const p of assign) {
    const took = startRoom[p] - (left[p] ?? 0)
    if (took > EPS) w.bookedRates[spareKey(item, p)] = (w.bookedRates[spareKey(item, p)] ?? 0) + took
  }
  producers.sort()
  // P36 (b): no room for a new producer of this item: the nearest built one takes the new consumers (and grows),
  // a steam block too (a built producer never makes it wait).
  // B393 (fx8 seed 222, 2171 s): only what fits its capacity (D68: "tap first is best as long as there is capacity").
  // A 3.5/s mine with ~1.3/s spare took the mall's whole 12.5/s and starved everything it fed; a demand that fits no
  // fallback producer stays fresh: its new producer is planned, and when that cannot be placed either, D62 explores.
  const fallbacks = shared.fallback?.[item] ?? []
  const fb = fallbacks[0]
  const tapTo = (p: string, d: Demand): void => {
    if (byProducer[p] === undefined) {
      byProducer[p] = []
      producers.push(p)
    }
    byProducer[p].push(d)
  }
  // P77 (b) (user-approved in-session 2026-12-19, "p77 sure"): a demand no fallback producer holds whole is split: the
  // fallback producers take what their room holds (nearest first, each part at least `factory-min-top-up`), and the
  // rest (returned) stays a demand for a new producer, whose belt merges into the tap's (B60). Before, a built producer
  // with spare below the demand was skipped and its capacity idled. A port that takes no merge is never split.
  const fallbackTake = (d: Demand): Demand | undefined => {
    // B601: not one whose feed to this port failed (`providerNoTap`): it was handed straight back and failed again.
    const open = fallbacks.filter((p) => shared.blocked?.[`${p}=>${d.to}.${d.toPort}`] !== true && servesCrew(w, p, d))
    for (const p of open) {
      const cap = shared.fallbackRoom?.[p]
      const booked = w.bookedRates[spareKey(item, p)] ?? 0
      if (cap !== undefined && d.rate > cap - booked + EPS) continue
      tapTo(p, d)
      if (cap !== undefined) w.bookedRates[spareKey(item, p)] = booked + d.rate
      return undefined
    }
    if (isCrew(d) || w.ctx.noMerge?.[`${d.to}.${d.toPort}`] === true) return d
    const minPart = math.max(w.ctx.minTopUp ?? 0, EPS)
    let rest = d
    for (const p of open) {
      const cap = shared.fallbackRoom?.[p]
      if (cap === undefined) continue
      const booked = w.bookedRates[spareKey(item, p)] ?? 0
      const take = math.min(cap - booked, rest.rate)
      if (take <= EPS || take < minPart - EPS) continue
      // The first part is the port's trunk; every later part and the rest side-load into it. Review: a later producer
      // whose room holds the whole rest takes it.
      w.bookedRates[spareKey(item, p)] = booked + take
      if (take >= rest.rate - EPS) {
        tapTo(p, rest)
        return undefined
      }
      tapTo(p, { ...rest, rate: take })
      rest = { ...rest, rate: rest.rate - take, merge: true }
    }
    return rest
  }
  if (fb !== undefined && fresh.length > 0) {
    const rest: Demand[] = []
    for (const d of fresh) {
      const left = fallbackTake(d)
      if (left !== undefined) rest.push(left)
    }
    fresh.length = 0
    for (const d of rest) fresh.push(d)
  }
  // D68 (user, 2026-10-28): the consumers of a group split into parallel providers (B61) tap the fallback producer too,
  // instead of a parallel provider per consumer that may find no free patch at all (vps-b80d 1264816). B393: as far as
  // its capacity goes; the rest stay with their split provider (P77 (b): merging into the tap).
  if (fb !== undefined) {
    for (const p of [...producers]) {
      if (p === fb || shared.split?.[p] !== true) continue
      const keep: Demand[] = []
      for (const d of byProducer[p]) {
        const left = fallbackTake(d)
        if (left !== undefined) keep.push(left)
      }
      byProducer[p] = keep
    }
  }
  // New steam blocks can share one outpost without waiting on production. Existing feeds retain their fallback.
  const power: Demand[] = []
  for (let i = fresh.length - 1; i >= 0; i--) {
    const d = fresh[i]
    if (!isPowerRole(d.to)) continue
    if (mergePorts[`${d.to}.${d.toPort}`] === true) alone.push(d)
    else power.unshift(d)
    fresh.splice(i, 1)
  }
  if (power.length > 1) {
    const role = newRole(item, power[0], true)
    if (shared.split?.[role] === true || power.some((d) => shared.blocked?.[`${role}=>${d.to}.${d.toPort}`] === true)) {
      for (const d of power) alone.push(d)
    } else addProducer(w, item, power.reduce((sum, d) => sum + d.rate, 0), power, true, role)
  } else if (power.length === 1) alone.push(power[0])
  // M7 (B, user request in-session 2026-11-03; seed 11 g108/g111): the consumers a retiring provider still feeds get
  // one replacement group per retiring provider, apart from the new consumers. Mixed into the blue line's new fuel
  // group, the coal tap tree of a worked-out base mine could not be reached from one site with the blue line 500 tiles
  // away; the group was split per consumer and g111 planned eight coal mines, one per smelter top-up.
  const heirs: Record<string, Demand[]> = {}
  const heirRoles: string[] = []
  for (let i = 0; i < fresh.length; i++) {
    const p = heirOf[`${fresh[i].to}.${fresh[i].toPort}`]
    if (p === undefined) continue
    if (heirs[p] === undefined) {
      heirs[p] = []
      heirRoles.push(p)
    }
    heirs[p].push(fresh[i])
    fresh.splice(i, 1)
    i--
  }
  heirRoles.sort()
  for (const p of producers) {
    // A shared provider planned for several consumers can be route-infeasible: no one site reaches all of them.
    // After such a plan failure the factory marks the role; give each consumer its own parallel provider instead.
    if (shared.split?.[p] === true) {
      for (const d of byProducer[p]) addProducer(w, item, d.rate, [d], true, parallelRole(w, p, true), undefined, mergePorts, true)
      continue
    }
    let total = 0
    for (const d of byProducer[p]) total += d.rate
    addProducer(w, item, total, byProducer[p], true, p, undefined, shortMerge[p])
  }
  for (const p of heirRoles) {
    const group = heirs[p]
    if (group.length < 2) {
      for (const d of group) alone.push(d)
      continue
    }
    const role = parallelRole(w, p, true)
    if (shared.split?.[role] === true) {
      for (const d of group) addProducer(w, item, d.rate, [d], true, parallelRole(w, role, true), undefined, mergePorts, true)
      continue
    }
    let total = 0
    for (const d of group) total += d.rate
    addProducer(w, item, total, group, true, role, undefined, mergePorts, true)
  }
  // B235: a fresh group is named after its first consumer, so it can be the very provider a failed plan blocked for
  // another member (b233 seed 222: the mall's iron smelter, pulled forward and built before the mall, named the group
  // of {mall, labs~2} again after labs~2's feed from it had no path). Such a member gets a provider of its own.
  // The rest keep the group's name even alone: it is the provider already built for them.
  let splitOff = false
  if (fresh.length >= 2) {
    const named = newRole(item, fresh[0], true)
    for (let i = fresh.length - 1; i >= 1; i--) {
      if (shared.blocked?.[`${named}=>${fresh[i].to}.${fresh[i].toPort}`] !== true) continue
      alone.push(fresh[i])
      fresh.splice(i, 1)
      splitOff = true
    }
  }
  if (fresh.length >= 2 || (splitOff && fresh.length === 1)) {
    const role = newRole(item, fresh[0], true)
    if (shared.split?.[role] === true) {
      // The previous plan could not reach every consumer from one site. One parallel provider per consumer.
      // M7 (seed 11 g78): each still side-loads into the belt a retiring provider feeds (D76). Without `mergePorts` the
      // three coal replacements of a dry mine each routed onto a smelter's fuel port that the old belt still held: every
      // plan failed "no path" after a full search, at 26 ms a tick for over an hour of game time.
      for (const d of fresh) addProducer(w, item, d.rate, [d], true, parallelRole(w, role, true), undefined, mergePorts, true)
    } else {
      let total = 0
      let replacing = false
      for (const d of fresh) {
        total += d.rate
        if (mergePorts[`${d.to}.${d.toPort}`]) replacing = true
      }
      // B81: a group that replaces a retiring provider never shares it (see addProducer).
      addProducer(w, item, total, fresh, true, role, undefined, mergePorts, replacing)
    }
  } else for (const d of fresh) alone.push(d)
  for (const d of alone) addProducer(w, item, d.rate, [d], false, undefined, undefined, mergePorts, mergePorts[`${d.to}.${d.toPort}`] === true)
  addEarly(w, item, early, shared)
}

/**
 * B575: whether what stands covers `d`, whose port takes one belt only and gets a new one when the mine that feeds it is
 * gone. Books it if so, before any new consumer. Several may cover it together, as in `takeOver` (retire.ts), which lets
 * the old mine go.
 */
function bookAhead(w: Walk, d: Demand, assign: string[], left: Record<string, number>, shared: NonNullable<DesignContext["sharing"]>): boolean {
  const from = nearestFirst(w, d, assign).filter((p) => w.ctx.retiring?.[p] !== true && shared.blocked?.[`${p}=>${d.to}.${d.toPort}`] !== true)
  let room = 0
  for (const p of from) room += left[p]
  if (room < d.rate - EPS) return false
  // One that holds all of it first: the port takes one belt.
  const whole = from.find((p) => left[p] >= d.rate - EPS)
  let need = d.rate
  for (const p of whole !== undefined ? [whole] : from) {
    const take = math.min(need, left[p])
    left[p] -= take
    need -= take
  }
  return true
}

/**
 * B575 (user, in-session 2026-12-27: "Yes, ordering a replacement is fine"): the mines that take over the ports of `early`
 * from the ones that run out of ore. Such a port takes one belt only, so they are built without; the first design after the
 * old mine is gone connects them (`sharing.next`). Before, nothing was planned until then: of 71 such mines in recorded
 * games, 31 had less free capacity elsewhere than they still made, and B574 keeps those standing. One mine for all the
 * ports an old one held, as far as it can make enough; one under way keeps its role and its ports.
 */
function addEarly(w: Walk, item: string, early: { d: Demand; from: string }[], shared: NonNullable<DesignContext["sharing"]>): void {
  const gen = producerFor(w.ctx, item)
  if (gen === undefined || early.length === 0) return
  const most = maximumModuleRate(w.ctx, gen, item)
  const groups: { from: string; role?: string; rate: number; list: Demand[] }[] = []
  for (const x of early) {
    const next = shared.next?.[`${x.d.to}.${x.d.toPort}`]
    let g = groups.find((o) => o.role === next?.role && o.from === x.from && (next !== undefined || o.rate + x.d.rate <= most + EPS))
    if (g === undefined) {
      g = { from: x.from, role: next?.role, rate: 0, list: [] }
      groups.push(g)
    }
    g.rate += x.d.rate
    g.list.push(x.d)
  }
  // Those under way first: a new one must not take their names.
  for (const g of [...groups.filter((o) => o.role !== undefined), ...groups.filter((o) => o.role === undefined)]) {
    // One that stands is only asked for again when it must grow.
    if (g.role !== undefined && (w.ctx.providerCaps?.[g.role] ?? 0) >= g.rate - EPS) continue
    const edges = w.edges.length
    addProducer(w, item, g.rate, g.list, true, g.role ?? parallelRole(w, g.from, true), undefined, undefined, true)
    w.edges = w.edges.filter((e, i) => {
      if (i < edges || !g.list.some((d) => d.to === e.to && d.toPort === e.toPort)) return true
      const n = w.nodes.find((x) => x.role === e.from)
      if (n !== undefined) (n.feedsNext ??= []).push({ port: e.fromPort, to: e.to, toPort: e.toPort, rate: e.rate })
      return false
    })
  }
}

/** Expands every pending demand for `item` (point-to-point: one producer each; splitter-tap: one for all). */
/**
 * M7d.4 (D81), P143: every petroleum and lubricant demand pending in the walk (they are fluids, expanded together in the walk's
 * leftover passes). One rule for both, as for every other shared supply: a consumer keeps the complex that feeds it; another
 * goes to the nearest complex with room, counting what that one is proven able to grow by; the rest gets one new complex.
 */
function expandOilComplex(w: Walk): void {
  const ctx = w.ctx
  const outs = ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS
  const mine: Demand[] = []
  const rest: Demand[] = []
  for (const d of w.demands) (outs.indexOf(d.item) < 0 ? rest : mine).push(d)
  w.demands = rest
  if (mine.length === 0) return
  const share = oilShare(ctx)
  if (share === undefined) {
    w.errors.push("oil-complex: no valid size")
    return
  }
  const port = (d: Demand): string => `${d.to}.${d.toPort}`
  const given: Record<string, Demand[]> = {}
  // All this design has given of a complex, over its walks.
  const gave = (role: string, item: string): string => `oil-given:${role}:${item}`
  const give = (role: string, d: Demand): void => {
    ;(given[role] ??= []).push(d)
    takeOil(w, role, d, d.rate)
    w.bookedRates[gave(role, d.item)] = (w.bookedRates[gave(role, d.item)] ?? 0) + d.rate
  }
  const fresh: Demand[] = []
  for (const d of mine) {
    const kept = ctx.sharing?.keep[`${d.item}@${d.to}@${d.toPort}`] ?? ctx.sharing?.keep[`${d.item}@${d.to}`]
    if (kept === undefined || !isOilComplexRole(kept) || ctx.sharing?.blocked?.[`${kept}=>${port(d)}`] === true) {
      fresh.push(d)
      continue
    }
    const closed = ctx.noMerge?.[port(d)] === true
    if (ctx.retiring?.[kept] === true) {
      if (!closed) fresh.push({ ...d, merge: true })
      continue
    }
    // One that cannot grow (`providerShort`, B60) keeps what it can feed; another joins the same port for the rest.
    let rate = d.rate
    if (ctx.providerShort?.[kept] === true) {
      rate = math.min(d.rate, math.max(0, oilMakes(ctx, share, kept, d.item) - oilOutside(w, kept, d.item, mine) - (w.bookedRates[gave(kept, d.item)] ?? 0)))
      if (d.rate > rate + EPS && !closed) fresh.push({ ...d, rate: d.rate - rate, merge: true })
    }
    give(kept, { ...d, rate })
  }
  // B576: each on its own, the largest first: a small one finds room where a large one no longer does. B359: only complexes
  // (`oil-complex~3>burner` is a steam block: 3.6 MW once read as petroleum capacity).
  const family: string[] = []
  for (const [r] of pairs(ctx.providerCaps ?? {})) if (isOilComplexRole(r as string)) family.push(r as string)
  family.sort()
  const left: Demand[] = []
  for (const d of [...fresh].sort((a, b) => (a.rate !== b.rate ? b.rate - a.rate : port(a) < port(b) ? -1 : port(a) > port(b) ? 1 : 0))) {
    // One that feeds this port already comes first: its booking is there.
    const near = nearestFirst(w, d, family)
    const order = [...near.filter((p) => oilAsked(w, p, d) > EPS), ...near.filter((p) => oilAsked(w, p, d) <= EPS)]
    const r = order.find((p) => oilFits(w, share, p, d) && ctx.sharing?.blocked?.[`${p}=>${port(d)}`] !== true)
    if (r === undefined) left.push(d)
    else give(r, d)
  }
  // One new complex for the rest. B193: a built complex holds the base role even when this walk has not emitted it: reusing
  // the role bound the new complex to it.
  if (left.length > 0) {
    const role = `oil-complex${w.suffix}`
    const taken = given[role] !== undefined || w.nodes.some((n) => n.role === role) || ctx.providerCaps?.[role] !== undefined
    const target = taken ? parallelRole(w, role, true) : role
    for (const d of left) give(target, d)
  }
  for (const role of Object.keys(given).sort()) addOilComplex(w, share, role, given[role])
}

/** P143: what a complex makes of each fluid for one petroleum: every block makes both, so one number sizes it for all its consumers. */
function oilShare(ctx: DesignContext): Record<string, number> | undefined {
  const outs = ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS
  const one = sizeModule(ctx, "oil-complex", outs[0], EPS)
  if (one === undefined || one.capacity <= EPS) return undefined
  const share: Record<string, number> = {}
  for (const o of outs) share[o] = outputRate(one.def, o) / one.capacity
  return share
}

/** P143: the petroleum complex `role` must be sized for so that it makes all that is asked of it, of either fluid. */
function oilNeed(ctx: DesignContext, share: Record<string, number>, bookedRates: Record<string, number>, role: string): number {
  let need = 0
  for (const [item, per] of pairs(share)) {
    if (per <= EPS) continue
    let asked = bookedRates[`oil-plan:${role}:${item}`] ?? 0
    for (const [, rate] of pairs(ctx.oilPlanned?.[role]?.[item as string] ?? {})) asked += rate
    need = math.max(need, asked / per)
  }
  return need
}

/** B576: what is asked of oil complex `role` for `d`'s port: its booking, or what this design asks for it if that is more. */
function oilAsked(w: Walk, role: string, d: Demand): number {
  return math.max(w.ctx.oilBooked?.[role]?.[d.item]?.[`${d.to}.${d.toPort}`] ?? 0, w.bookedRates[`oil-port:${role}:${d.item}:${d.to}.${d.toPort}`] ?? 0)
}

/** B576: count `rate` more for `d`'s port on complex `role`; only what exceeds the port's booking is new to the complex. */
function takeOil(w: Walk, role: string, d: Demand, rate: number): void {
  const before = oilAsked(w, role, d)
  const key = `oil-port:${role}:${d.item}:${d.to}.${d.toPort}`
  const asked = w.bookedRates[key] ?? 0
  w.bookedRates[key] = asked + rate
  // P144: what is planned for it, apart from what it is measured giving.
  const plan = w.ctx.oilPlanned?.[role]?.[d.item]?.[`${d.to}.${d.toPort}`] ?? 0
  const planned = `oil-plan:${role}:${d.item}`
  w.bookedRates[planned] = (w.bookedRates[planned] ?? 0) + math.max(plan, asked + rate) - math.max(plan, asked)
  const total = `oil:${role}:${d.item}`
  w.bookedRates[total] = (w.bookedRates[total] ?? 0) + oilAsked(w, role, d) - before
}

/** B576: all that is asked of complex `role` for `item`: consumers in this design and outside it, each port once. */
function oilUsed(ctx: DesignContext, bookedRates: Record<string, number>, role: string, item: string): number {
  let used = bookedRates[`oil:${role}:${item}`] ?? 0
  for (const [, rate] of pairs(ctx.oilBooked?.[role]?.[item] ?? {})) used += rate
  return used
}

/** B576: what complex `role` is booked for by ports this design has not asked anything for (`mine`: this walk's demands). */
function oilOutside(w: Walk, role: string, item: string, mine: Demand[]): number {
  let sum = 0
  for (const [port, rate] of pairs(w.ctx.oilBooked?.[role]?.[item] ?? {})) {
    if (w.bookedRates[`oil-port:${role}:${item}:${port}`] === undefined && !mine.some((d) => d.item === item && `${d.to}.${d.toPort}` === port)) sum += rate
  }
  return sum
}

/** What built complex `role` makes of `item`; one capped by a sealed crude input (B262, B601) makes that share of each fluid. */
function oilMakes(ctx: DesignContext, share: Record<string, number>, role: string, item: string): number {
  return (ctx.providerCaps?.[role] ?? 0) * (share[item] ?? 0)
}

/**
 * B576: whether built complex `role` can take `d`: what it makes of the fluid, and can grow by where it stands (P143), less all
 * that is asked of it. Never one that is making way or whose port is walled in (`noTap`).
 */
function oilFits(w: Walk, share: Record<string, number>, role: string, d: Demand): boolean {
  const ctx = w.ctx
  if (ctx.retiring?.[role] === true || ctx.untappable?.[role] === true) return false
  const grows = ctx.providerShort?.[role] === true ? 0 : (ctx.oilGrows?.[role] ?? 0) * (share[d.item] ?? 0)
  const asked = w.bookedRates[`oil-port:${role}:${d.item}:${d.to}.${d.toPort}`] ?? 0
  const more = math.max(0, asked + d.rate - oilAsked(w, role, d))
  return oilMakes(ctx, share, role, d.item) + grows - oilUsed(ctx, w.bookedRates, role, d.item) >= more - EPS
}

/** Whether `role` is a member of an oil family: the base complex or a cluster/parallel one (`#2`, `~2`). */
export function isOilComplexRole(role: string): boolean {
  // B359: the whole role is the base and cluster/parallel suffixes. A prefix match also took the roles named after a
  // complex (its surplus burner `oil-complex~3>burner` and that burner's fuel row).
  return string.match(role, "^oil%-complex[~#%d]*$")[0] !== undefined
}

/**
 * Complex `role` in the design, sized for all that is asked of it; `consumers`: those of this walk. A built one too small for
 * that is grown like every other module (`diffDesign`). A complex of several walks: each adds what it needs on top (`mergeShared`).
 */
function addOilComplex(w: Walk, share: Record<string, number>, role: string, consumers: Demand[]): void {
  const ctx = w.ctx
  const pet = (ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS)[0]
  const built = ctx.providerCaps?.[role]
  const need = oilNeed(ctx, share, w.bookedRates, role)
  const s = sizeModule(ctx, "oil-complex", pet, math.max(need, built ?? 0))!
  const fixed = ctx.providerShort?.[role] === true
  if (s.short && !fixed) w.short = true
  const full = fixed && built !== undefined ? built : s.capacity
  const key = `oil-need:${role}`
  const before = w.bookedRates[key] ?? 0
  const planned = math.max(0, (fixed ? math.min(need, full) : need) - before)
  w.bookedRates[key] = before + planned
  const node: DesignNode = {
    role,
    kind: "module",
    generator: "oil-complex",
    params: s.params,
    def: s.def,
    item: pet,
    need: planned,
    capacity: full,
    inputs: feedPorts(w, role, s.def, s.capacity, planned, full, before + planned),
    powerW: s.capacity > EPS ? powerOf(s.def.rates.inputs) * math.min(1, planned / s.capacity) : 0,
    cluster: w.cluster,
  }
  w.nodes.push(node)
  for (const c of consumers) w.edges.push(edge(w, role, outPort(s.def, c.item), c, c.merge === true))
  for (const p of node.inputs) if (p.rate > EPS) addDemand(w, p.item, p.rate, role, p.port)
}

/** B336: surplus petroleum per second below which a complex counts as balanced (rounding only: any surplus backs up). */
const OIL_SURPLUS_MIN = 1e-3

/** B336: a surplus burner's steam block (`<complex>>burner`). */
function burnerRole(role: string): boolean {
  return string.sub(role, -7) === ">burner"
}

/**
 * B336 (user, in-session 2026-12-06, D95: "solid fuel to boilers", in "its own steam block"): an oil complex run for
 * another output (lubricant) makes petroleum no consumer takes. Backed up, it blocks the refineries and the other output
 * stops (`b335v` seed 44444: a lubricant-only complex made no lubricant). Each complex whose petroleum need is below what
 * it makes at the rate its other outputs are needed burns the surplus. Needs add up over the cluster walks (one complex
 * may feed several); a built complex this design does not use still gets its burner, or a pending burner would leave the
 * design and its goal be dropped.
 */
function oilBurners(ctx: DesignContext, walks: Walk[]): void {
  const outs = ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS
  const pet = outs[0]
  const share = oilShare(ctx)
  const need: Record<string, Record<string, number>> = {}
  const home: Record<string, Walk> = {}
  const roles: string[] = []
  const note = (w: Walk, role: string): Record<string, number> => {
    if (need[role] === undefined) {
      need[role] = {}
      home[role] = w
      roles.push(role)
    }
    return need[role]
  }
  for (const w of walks) {
    for (const n of w.nodes) if (n.generator === "oil-complex") note(w, n.role)
    for (const e of w.edges) {
      if (!isOilComplexRole(e.from) || outs.indexOf(e.item) < 0) continue
      const m = note(w, e.from)
      m[e.item] = (m[e.item] ?? 0) + e.rate
    }
  }
  // B576 review: one that only feeds consumers outside this design keeps its burner too.
  for (const [role] of pairs(ctx.oilBooked ?? {})) if (walks.length > 0) note(walks[0], role as string)
  roles.sort()
  for (const role of roles) {
    // Second review: only a built complex. A burner plans in the power goal, which goes
    // before the production goal of a new complex: its petroleum edge would wait on a complex not yet built.
    if (share === undefined || ctx.providerCaps?.[role] === undefined) continue
    const m = need[role]
    // B576: consumers outside this design take their share too.
    for (const o of outs) m[o] = math.max(m[o] ?? 0, oilUsed(ctx, home[role].bookedRates, role, o))
    let runs = 0
    for (const o of outs) if ((share[o] ?? 0) > EPS) runs = math.max(runs, (m[o] ?? 0) / share[o])
    const surplus = math.min(ctx.providerCaps[role], runs) - (m[pet] ?? 0)
    if (surplus > OIL_SURPLUS_MIN && outs.some((o) => o !== pet && (m[o] ?? 0) > EPS)) addSurplusBurner(home[role], role, `out-${pet}`, pet, surplus)
  }
}
/**
 * B336 (agent guess): the grid load a surplus burner is sized for. Steam engines share the grid's load evenly, so a block
 * sized to burn the surplus at full load burns only this share of it and backs up when the grid runs below it.
 */
const BURNER_LOAD = 0.5

/**
 * B336: a chemistry row turning `rate`/s of an oil complex's surplus `fluid` into a fuel item (an enabled one-fluid
 * chemistry recipe whose product burns), and a steam block burning only that fuel (one item per belt, D23). Edges come
 * straight from the complex, which is already sized: the surplus is not a demand on any oil complex. The block is
 * outside the power pool (need 0, no `powerW`, its capacity left out of `diffDesign`'s pool): it makes only what its fuel
 * sustains, at the grid's load, so other power is sized as if it were not there.
 */
function addSurplusBurner(w: Walk, oilRole: string, fromPort: string, fluid: string, rate: number): void {
  const ctx = w.ctx
  let recipe: RecipeFacts | undefined
  for (const [name, on] of pairs(ctx.enabled)) {
    const r = on === true ? ctx.facts.recipe(name as string) : undefined
    if (r === undefined || !chemRowFits(ctx, r) || r.ingredients.length !== 1 || r.ingredients[0].name !== fluid) continue
    if (r.products[0].fluid === true || ctx.facts.fuelValue(r.products[0].name) <= 0) continue
    if (recipe === undefined || r.name < recipe.name) recipe = r
  }
  if (recipe === undefined) return
  const fuel = recipe.products[0].name
  const fuelRate = (rate * recipe.products[0].amount) / recipe.ingredients[0].amount
  const steamRole = `${oilRole}>burner`
  const chemRole = `${fuel}>${steamRole}`
  let chem: Sized | undefined
  for (let c = 1; c <= 12 && (chem === undefined || chem.short); c++) {
    const params: Record<string, unknown> = { recipe: recipe.name, chemPlants: c, chemPlant: ctx.chemPlant ?? "chemical-plant" }
    if (ctx.pole !== undefined) params.pole = ctx.pole
    const [ok, def] = pcall(ctx.make, "chem-row", params)
    if (!ok) break
    const d = def as ModuleDef
    const capacity = outputRate(d, fuel)
    chem = { params, def: d, capacity, short: capacity + EPS < fuelRate }
  }
  // B336 (user, in-session 2026-12-06: "burner + overflow chest"): at a low grid load (18% on `b336v`) the boilers burn
  // less than the surplus; what they let pass goes into a chest at the end of their fuel belt, so the row never blocks
  // until the chest is full.
  const chest = ctx.enabled["steel-chest"] === true ? "steel-chest" : "iron-chest"
  // Sized here, not by `sizeModule`: an overflow block does not expand, which `sizeModule` reads as its largest size.
  const want = (fuelRate * ctx.facts.fuelValue(fuel)) / BURNER_LOAD
  let steam: Sized | undefined
  for (let b = 1; b <= 10 && (steam === undefined || steam.short); b++) {
    const params: Record<string, unknown> = { boilers: b, fuel, boiler: ctx.boiler, engine: ctx.engine, overflow: chest, ...(steamExtra(ctx, steamRole) ?? {}) }
    if (ctx.pole !== undefined) params.pole = ctx.pole
    const [ok, def] = pcall(ctx.make, "steam-block", params)
    if (!ok) break
    const d = def as ModuleDef
    const capacity = outputRate(d, "electricity")
    steam = { params, def: d, capacity, short: capacity + EPS < want }
  }
  if (chem === undefined || steam === undefined) {
    w.errors.push(`${steamRole}: no valid size`)
    return
  }
  // Never `w.short`: an undersized burner only burns less, and a short walk splits the whole target into clusters.
  const chemUtil = chem.capacity > EPS ? math.min(1, fuelRate / chem.capacity) : 1
  const chemInputs = inputPorts(chem.def, chemUtil)
  // B659: no other supplier can take the surplus of this complex; without a way out for its pipe there is no burner.
  const shared = ctx.sharing
  for (const p of chemInputs) {
    if (p.item === fluid && shared?.blocked?.[feedKey(oilRole, chemRole, p.port)] === true && shared.keep[`${fluid}@${chemRole}@${p.port}`] !== oilRole) return
  }
  w.nodes.push({ role: chemRole, kind: "module", generator: "chem-row", params: chem.params, def: chem.def, item: fuel, need: fuelRate, capacity: chem.capacity, inputs: chemInputs, powerW: powerOf(chem.def.rates.inputs) * chemUtil, cluster: w.cluster })
  for (const p of chemInputs) if (p.item === fluid) w.edges.push(edge(w, oilRole, fromPort, { item: fluid, rate, to: chemRole, toPort: p.port }))
  let burn = 0
  for (const r of steam.def.rates.inputs) if (r.item === fuel) burn += r.perSecond
  const steamInputs = inputPorts(steam.def, burn > EPS ? math.min(1, fuelRate / burn) : 1)
  w.nodes.push({ role: steamRole, kind: "power", generator: "steam-block", params: steam.params, def: steam.def, item: "electricity", need: 0, capacity: steam.capacity, inputs: steamInputs, powerW: 0, cluster: w.cluster })
  for (const p of steamInputs) {
    if (p.item === fuel) w.edges.push(edge(w, chemRole, outPort(chem.def, fuel), { item: fuel, rate: fuelRate, to: steamRole, toPort: p.port }))
    else if (ctx.facts.isFluid?.(p.item) === true && p.rate > EPS) {
      w.demands.push({ item: p.item, rate: p.rate, to: steamRole, toPort: p.port })
      expandItem(w, p.item)
    }
  }
}

function expandItem(w: Walk, item: string): void {
  // Petroleum/lubricant are expanded once, after all other consumers are known (see `designCluster`).
  if (producerFor(w.ctx, item) === "oil-complex") return
  const mine: Demand[] = []
  const rest: Demand[] = []
  for (const d of w.demands) {
    if (d.item !== item) rest.push(d)
    else mine.push(d)
  }
  w.demands = rest
  if (mine.length === 0) return
  if (w.ctx.policy.topology === "splitter-tap") {
    let total = 0
    for (const d of mine) total += d.rate
    addProducer(w, item, total, mine)
    return
  }
  const shared = w.ctx.sharing
  if (shared !== undefined) {
    expandShared(w, item, mine, shared)
    return
  }
  for (const d of mine) addProducer(w, item, d.rate, [d])
}

/** Every pack of a target with its rate (packs/s). */
export function targetItems(target: DesignTarget): { item: string; perSecond: number }[] {
  return [{ item: target.item, perSecond: target.perSecond }, ...(target.also ?? [])]
}

/** B247 (agent guess): lab arrays one cluster may split into when the earlier ones cannot grow. */
const MAX_LAB_ARRAYS = 4

/**
 * Role suffix of production cluster `c` of `clusters`. Cluster 1 keeps the plain roles, so a stage that splits its
 * target into clusters (M6: two green lines) reuses and grows the modules the previous stage built as its first cluster.
 */
export function clusterSuffix(c: number, clusters: number): string {
  return clusters > 1 && c > 1 ? `#${c}` : ""
}

/** The share of the stage target cluster `c` of `n` makes: equal, unless cluster 1 is capped (`cluster1Max`). */
export function clusterFraction(ctx: DesignContext, c: number, n: number): number {
  const cap = ctx.cluster1Max
  if (cap === undefined || cap >= 1 / n || n < 2) return 1 / n
  return c === 1 ? cap : (1 - cap) / (n - 1)
}

function labAccepts(ctx: DesignContext, role: string, packs: string[]): boolean {
  const installed = ctx.labPacks?.[role]
  return installed === undefined || packs.every((pack) => installed.indexOf(pack) >= 0)
}

interface LabPart {
  role: string
  rate: number
  labs?: number
}

/** Existing lab arrays can share a production walk. Keep their ports in use before asking for a larger array. */
function reuseLabArrays(ctx: DesignContext, rate: number, speed: number, packs: string[]): LabPart[] {
  const counts = ctx.labCounts ?? {}
  const roles = Object.keys(counts).filter((role) => labAccepts(ctx, role, packs)).sort((a, b) => {
    // The primary array and its local extensions precede arrays from previous production clusters.
    const clusterA = string.find(a, "#", 1, true)[0] !== undefined ? 1 : 0
    const clusterB = string.find(b, "#", 1, true)[0] !== undefined ? 1 : 0
    return clusterA - clusterB || (a < b ? -1 : a > b ? 1 : 0)
  })
  if (roles.length < 2 && (roles.length === 0 || roles[0] === "labs") && labAccepts(ctx, "labs", packs)) return []
  let installed = 0
  for (const role of roles) installed += counts[role] * speed / ctx.researchUnitTime
  const utilization = installed > EPS ? math.min(1, rate / installed) : 1
  const parts: LabPart[] = []
  let left = rate
  for (const role of roles) {
    const labs = counts[role]
    const take = math.min(left, utilization * labs * speed / ctx.researchUnitTime)
    if (take <= EPS) continue
    parts.push({ role, rate: take, labs })
    left -= take
    if (left <= EPS) return parts
  }
  // Fill every built array first, then grow a built array that still has room or add a new local array.
  for (const part of parts) {
    if (ctx.providerShort?.[part.role] === true) continue
    part.rate += left
    part.labs = undefined
    return parts
  }
  for (let k = 2; ; k++) {
    const role = `labs/${k}`
    if (counts[role] !== undefined) continue
    parts.push({ role, rate: left })
    return parts
  }
}

function designCluster(ctx: DesignContext, target: DesignTarget, order: string[], cluster: number, clusters: number, bookedRates: Record<string, number>): Walk {
  const suffix = clusterSuffix(cluster, clusters)
  const w: Walk = { ctx, cluster, suffix, nodes: [], edges: [], demands: [], errors: [], powerShort: [], short: false, bookedRates }
  const items = targetItems(target)
  const frac = clusterFraction(ctx, cluster, clusters)
  // Labs consume one of each pack per research unit: sized for the fastest pack rate at the configured unit time.
  let rate = 0
  for (const t of items) rate = math.max(rate, t.perSecond * frac)
  const speed = ctx.facts.entity(ctx.lab)?.researchSpeed ?? 1
  const neededPacks = items.map((t) => t.item)
  const packs = neededPacks.every((pack) => ctx.packs.indexOf(pack) >= 0) ? ctx.packs : neededPacks
  // The rows go by the same list: a pack's row has no chest (`chestFor`).
  if (packs !== ctx.packs) w.ctx = { ...ctx, packs }
  // B247 (bench7 seed 44444): a built lab array that cannot grow (its expansions failed: `providerShort`) capped research
  // at 6 of 18 labs, and every science line backed up behind it. Like a short provider (B60), it keeps its built labs
  // and a parallel lab array takes the rest of the packs: `labs/2`, then `labs/3` if that one is short too. Codex
  // review: `/N`, not `~N` (a pack provider of `labs~2` would be named like a parallel provider of `labs`).
  const base = `labs${suffix}`
  const parts = clusters === 1 && canMergeFeeds(ctx) ? reuseLabArrays(ctx, rate, speed, neededPacks) : []
  let left = rate
  const reuse = parts.length > 0
  for (let k = 1; !reuse && parts.length < MAX_LAB_ARRAYS; k++) {
    const role = k === 1 ? base : `${base}/${k}`
    if (!labAccepts(ctx, role, neededPacks)) continue
    const built = ctx.providerShort?.[role] === true ? ctx.labCounts?.[role] : undefined
    const builtRate = built !== undefined ? (built * speed) / ctx.researchUnitTime : undefined
    if (built === undefined || builtRate === undefined || builtRate + EPS >= left || parts.length === MAX_LAB_ARRAYS - 1) {
      parts.push({ role, rate: left, labs: built !== undefined && builtRate !== undefined && builtRate + EPS >= left ? built : undefined })
      break
    }
    parts.push({ role, rate: builtRate, labs: built })
    left -= builtRate
  }
  for (const part of parts) {
    const share = rate > EPS ? part.rate / rate : 1
    const labs = part.labs ?? math.max(2, 2 * math.ceil((part.rate * ctx.researchUnitTime) / speed / 2 - EPS))
    const labParams = { labs, packs: ctx.labPacks?.[part.role] ?? packs, lab: ctx.lab, unitTime: ctx.researchUnitTime, pole: ctx.pole }
    const labDef = ctx.make("lab-array", labParams)
    const labNode: DesignNode = { role: part.role, kind: "labs", generator: "lab-array", params: labParams, def: labDef, item: "research-unit", need: part.rate, capacity: part.rate, inputs: [], powerW: powerOf(labDef.rates.inputs), cluster }
    w.nodes.push(labNode)
    for (const t of items) {
      let port: string | undefined
      for (const p of labDef.ports) if (p.kind === "belt-in" && p.item === t.item) port = p.id
      const r = t.perSecond * frac * share
      labNode.inputs.push({ port: port ?? `in-${t.item}`, item: t.item, rate: r })
      w.demands.push({ item: t.item, rate: r, to: part.role, toPort: port ?? `in-${t.item}` })
    }
  }
  if (target.mall !== undefined && cluster === 1) {
    const def = ctx.make("curated", { id: target.mall.id })
    const inputs = inputPorts(def, target.mall.utilization)
    w.nodes.push({ role: "mall", kind: "sink", generator: "curated", params: { id: target.mall.id }, def, item: "mall", need: target.mall.utilization, capacity: 1, inputs, powerW: powerOf(def.rates.inputs) * target.mall.utilization, cluster })
    for (const p of inputs) if (p.rate > EPS) w.demands.push({ item: p.item, rate: p.rate, to: "mall", toPort: p.port })
  }
  if (cluster === 1) for (const st of target.stock ?? []) addStock(ctx, w, st, cluster)
  const oilOuts = ctx.oilComplexOutputs ?? OIL_COMPLEX_OUTPUTS
  // Sources have no recipe inputs. Collect the oil complex's draws before booking them, along with the other
  // consumers in this walk. This lets them share a source through the regular placement fallback.
  const source = (item: string): boolean => resourceFor(ctx, item) !== undefined || item === (ctx.pumpedFluid ?? "water")
  for (const item of order) if (item !== ctx.fuel && oilOuts.indexOf(item) < 0 && !source(item)) expandItem(w, item)
  // The selected layouts can introduce ingredients that are absent from the ratio solver's recipe order.
  for (let pass = 0; pass < 4; pass++) {
    const left: string[] = []
    for (const d of w.demands) if (d.item !== ctx.fuel && oilOuts.indexOf(d.item) < 0 && !source(d.item) && left.indexOf(d.item) < 0) left.push(d.item)
    if (left.length === 0) break
    for (const item of left) expandItem(w, item)
  }
  // One oil family decision for the whole stage: all petroleum and lubricant demands are known here.
  if (w.demands.some((d) => oilOuts.indexOf(d.item) >= 0)) expandOilComplex(w)
  // The oil complex's own inputs (crude, water, ...) may not have been expanded yet.
  for (let pass = 0; pass < 4; pass++) {
    const left: string[] = []
    for (const d of w.demands) if (d.item !== ctx.fuel && oilOuts.indexOf(d.item) < 0 && left.indexOf(d.item) < 0) left.push(d.item)
    if (left.length === 0) break
    for (const item of left) expandItem(w, item)
  }
  for (const d of w.demands) if (d.item !== ctx.fuel) w.errors.push(`unplanned demand for ${d.item}`)
  return w
}

/**
 * B65 (phase 2, prototype): re-size every producer from the demand its final edges actually carry.
 *
 * The walk sizes a producer when it creates it, from the consumers known at that moment, and attaches later consumers to
 * its *nameplate* spare. The provider's own inputs are never re-sized, so a node can end up carrying more edges than
 * its feed supplies (seed 3891760: a copper smelter planned 0.183/s carrying 0.827/s for 270 game-min). `requiredRates`
 * propagates the edges' demand up the input ratios to a fixpoint; raising each node's `need` to that value makes the
 * plan and the diff see the truth, so `diffDesign` asks a short provider to grow (or it stays within its module's
 * capacity and simply runs at the rate its consumers asked for).
 *
 * Growth by expansion units and forking a new module are still decided by `diffDesign`; this pass only removes the
 * stale sizing that kept those decisions from being made at all.
 *
 * B609 (user, in-session 2026-12-28): the belts rise with the row. Before, the raised rates of its feeds were worked out
 * here and dropped, so the plan asked a row for more than it planned to bring it: in 11 of 12 recorded designs, up to 19
 * inputs each. Returns the raised belts, whose load was checked before.
 */
function supplyPass(ctx: DesignContext, all: DesignNode[], allEdges: DesignEdge[]): DesignEdge[] {
  const nodes: SupplyNode[] = []
  const edges: SupplyEdge[] = []
  const brought: Record<string, Record<string, number>> = {}
  for (const e of allEdges) {
    const by = (brought[e.to] ??= {})
    by[e.item] = (by[e.item] ?? 0) + e.rate
  }
  for (const n of all) {
    if (n.kind === "sink") continue
    const out = rateIn(n.def.rates.outputs, n.item)
    // B609: what the plan leaves out of a row's feeds as it stands stays out: a consumer a built complex keeps has no edge
    // for that part (B60), one at a port that takes no merge was cut (B71). Only what the row is raised by is new.
    const elsewhere: Record<string, number> = {}
    for (const p of n.inputs) elsewhere[p.item] = (elsewhere[p.item] ?? 0) + p.rate
    for (const [item, rate] of pairs(elsewhere)) elsewhere[item as string] = math.max(0, (rate as number) - (brought[n.role]?.[item as string] ?? 0))
    const inputs: { item: string; perOutput: number }[] = []
    if (out > EPS) for (const r of n.def.rates.inputs) if (r.item !== "electricity" && r.perSecond > EPS) inputs.push({ item: r.item, perOutput: r.perSecond / out })
    // B464: an oil complex's lubricant is made alongside its petroleum, not out of the same output.
    let alongside: Record<string, number> | undefined
    if (out > EPS) for (const r of n.def.rates.outputs) if (r.item !== n.item && r.perSecond > EPS) (alongside ??= {})[r.item] = out / r.perSecond
    // B199: a built provider that cannot grow stays at its real capacity (B60); what its consumers lack beyond it was
    // dropped on purpose (B71: a port that takes no merge). Raised, it only became a grow spec nothing could meet.
    const cap = ctx.providerShort?.[n.role] === true ? ctx.providerCaps?.[n.role] : undefined
    const limit = cap !== undefined ? math.max(n.need, cap) : undefined
    nodes.push({ role: n.role, item: n.item, inputs, alongside, limit, elsewhere })
  }
  if (nodes.length === 0) return []
  for (const e of allEdges) edges.push({ from: e.from, to: e.to, item: e.item, rate: e.rate })
  // B337: the crew's measured draw from a module's depot is one more consumer of its product (to a virtual "crew" node),
  // so the module is sized for it and its inputs' providers with it. The draw takes the product ahead of every consumer
  // (the depot inserter is upstream of the port), so while a rollout lasts the draw is the module's whole output.
  if (ctx.depotDraw !== undefined) {
    for (const n of all) {
      const d = ctx.depotDraw[n.role]
      if (d === undefined || n.kind === "sink") continue
      // P136: what is planned for the crew's chest counts already (`CREW` edges).
      let planned = 0
      for (const e of allEdges) if (e.from === n.role && isCrew(e)) planned += e.rate
      if (d > planned + EPS) edges.push({ from: n.role, to: CREW, item: n.item, rate: d - planned })
    }
  }
  const req = requiredRates(nodes, edges)
  for (const n of all) {
    if (n.kind === "sink") continue
    const want = req[n.role] ?? 0
    if (want <= n.need + EPS) continue
    n.need = want
    const full = rateIn(n.def.rates.outputs, n.item)
    // For the size it grows to, as its belts are. A raw feed is planned for the whole provider already (`feedPorts`).
    n.inputs = inputPorts(n.def, full > EPS ? want / full : 1).map((p) => ({ ...p, rate: math.max(p.rate, n.inputs.find((o) => o.port === p.port)?.rate ?? 0) }))
  }
  const raised: DesignEdge[] = []
  for (let i = 0; i < allEdges.length; i++) {
    const e = allEdges[i]
    if (edges[i].rate <= e.rate + EPS) continue
    e.headroomRate += (edges[i].rate - e.rate) * ctx.policy.headroom
    e.rate = edges[i].rate
    raised.push(e)
  }
  return raised
}

/** Whether a role is the power node or a fuel supply of it, while the design walks (graph nodes: `nodeServes`). */
const isPowerRole = rolePower

/**
 * Power and fuel for everything designed so far: the steam block sized to the electric demand, then every fuel
 * demand (furnaces and boilers). Electric fuel drills add demand, so this iterates to a fixed point. D54 (user,
 * 2026-10-19): until electric drills are enabled now, the steam block has no fuel supply (no burner mine, no belt): the
 * crew hand-feeds its boilers (upkeep.ts). Once they are, its coal comes from an electric mine that can grow.
 */
function designPower(ctx: DesignContext, w: Walk, extraW = 0, report?: { short: boolean }, pooled = false): number {
  const core = [...w.nodes]
  const coreEdges = [...w.edges]
  const fuelDemands = [...w.demands]
  const coreUsed = { ...w.bookedRates }
  const coreErrors = w.errors.length
  w.powerShort = []
  const coreShort = w.short
  let estimate = extraW
  for (const n of core) estimate += n.powerW
  const feedLimits: Record<string, number> = {}
  for (let iter = 0; iter < 5; iter++) {
    w.nodes = [...core]
    w.edges = [...coreEdges]
    w.demands = [...fuelDemands]
    for (const [r] of pairs(w.bookedRates)) w.bookedRates[r as string] = coreUsed[r as string]
    for (const [r, used] of pairs(coreUsed)) w.bookedRates[r as string] = used
    w.errors.splice(coreErrors)
    w.short = coreShort
    if (estimate <= EPS) {
      expandItem(w, ctx.fuel)
      return 0
    }
    let legacySteam: DesignNode | undefined
    if (pooled) allocatePowerPool(ctx, w, estimate, feedLimits)
    else {
      // B185: in solar mode the built steam block stays at what its fuel gives; solar fields make the rest.
      const role = `power${w.suffix}`
      const cap = ctx.solarPower === true ? steamCap(ctx, role) : undefined
      const capped = cap !== undefined ? math.min(estimate, cap) : estimate
      const s = sizeModule(ctx, "steam-block", "electricity", capped, steamExtra(ctx, role))
      if (s === undefined) {
        w.errors.push("steam-block: no valid size")
        return estimate
      }
      if (s.short) {
        if (report !== undefined) report.short = true
        else w.short = true
      }
      const util = s.capacity > EPS ? math.min(1, capped / s.capacity) : 1
      const steam: DesignNode = {
        role,
        kind: "power",
        generator: "steam-block",
        params: s.params,
        def: s.def,
        item: "electricity",
        need: estimate,
        capacity: s.capacity,
        inputs: inputPorts(s.def, util),
        powerW: s.capacity,
        cluster: w.cluster,
      }
      w.nodes.push(steam)
      steamDemands(ctx, w, steam.role, steam.inputs)
      legacySteam = steam
    }
    if (pooled) {
      // Book spare and built capacity against every power consumer together.
      const items = new Set(w.demands.map((d) => d.item))
      for (const item of items) expandItem(w, item)
    }
    let total = extraW
    for (const n of w.nodes) if (n.kind !== "power") total += n.powerW
    let fuelShort = false
    if (pooled && electricDrillsNow(ctx)) {
      const supplied: Record<string, number> = {}
      for (const e of w.edges) {
        if (e.item === ctx.fuel) supplied[e.to] = (supplied[e.to] ?? 0) + e.rate
      }
      for (const n of w.nodes) {
        if (n.generator !== "steam-block" || n.kind !== "power") continue
        const required = n.inputs.find((p) => p.item === ctx.fuel)?.rate ?? 0
        const booked = supplied[n.role] ?? 0
        if (booked + EPS >= required) continue
        const usable = n.need * booked / required
        if (iter < 4) {
          feedLimits[n.role] = usable
          fuelShort = true
        } else {
          w.powerShort.push(`${n.role}: fuel provides ${usable} W of ${n.need} W`)
          n.need = usable
        }
      }
    }
    if (!pooled && legacySteam !== undefined) legacySteam.need = total
    if ((!pooled && legacySteam !== undefined && total <= legacySteam.capacity + EPS) || (!fuelShort && math.abs(total - estimate) < EPS)) return total
    estimate = total
  }
  return estimate
}

/** Use installed, fuelled generation first, then restore or expand installed blocks before adding sites. */
function allocatePowerPool(ctx: DesignContext, w: Walk, electric: number, feedLimits: Record<string, number>): void {
  const installed = ctx.installedSteam ?? []
  const assigned: Record<string, number> = {}
  let rest = electric
  for (const b of installed) {
    const take = math.min(rest, b.usable, feedLimits[b.role] ?? math.huge)
    assigned[b.role] = take
    rest -= take
  }
  for (const role of Object.keys(ctx.providerCaps ?? {}).sort()) {
    if (rest <= EPS) break
    if (!isPowerRole(role) || ctx.builtGenerators?.[role] !== "solar-field") continue
    rest -= addSolarField(ctx, w, role, rest, ctx.providerCaps![role])
  }
  for (const b of installed) {
    if (rest <= EPS || ctx.solarPower === true) break
    const take = math.min(rest, math.min(b.capacity, feedLimits[b.role] ?? math.huge) - assigned[b.role])
    assigned[b.role] += take
    rest -= take
  }
  for (const b of installed) {
    const take = assigned[b.role]
    if (take <= EPS && (rest <= EPS || feedLimits[b.role] !== undefined)) continue
    if (rest <= EPS || !b.grows || feedLimits[b.role] !== undefined || ctx.solarPower === true) addSteam(ctx, w, b.role, take, b.capacity, true)
    else {
      const allocated = addSteam(ctx, w, b.role, take + rest, undefined, true)
      rest -= math.max(0, allocated - take)
    }
  }
  for (let i = 1; rest > EPS; i++) {
    const role = i === 1 ? "power" : `power#${i}`
    const generator = ctx.builtGenerators?.[role]
    if (installed.some((b) => b.role === role) || (generator !== undefined && generator !== "steam-block")) continue
    if (i > 1 && (ctx.solarPower === true || solarFaster(ctx, w, role, rest))) {
      addSolar(ctx, w, i, rest, true)
      return
    }
    const maximum = feedLimits[role] ?? math.huge
    if (maximum <= EPS) continue
    const take = addSteam(ctx, w, role, math.min(rest, maximum), undefined, true)
    if (take <= EPS) return
    rest -= take
  }
}

/** What steam block `role` is held to (`installedSteam`): in solar mode what its fuel gives, else its size once it cannot grow. */
function steamCap(ctx: DesignContext, role: string): number | undefined {
  const b = ctx.installedSteam?.find((x) => x.role === role)
  if (b === undefined) return undefined
  return ctx.solarPower === true ? b.usable : b.grows ? undefined : b.capacity
}

/**
 * M6/B66: before power is one pool (no splitters yet), the steam blocks after `power` for what it can't supply (`cap`).
 * Each one held to a capacity (`steamCap`) carries at most that, so the diff never asks it to grow; the rest goes to the
 * next role. Before B66 the excess always went to `power#2`, so once it could not grow either nothing planned a third.
 */
function extraSteam(ctx: DesignContext, w: Walk, electric: number, cap: number): void {
  let rest = electric - cap
  // B185, B200 (`m7-b199` seed 3333, min 117-194): the held block is not asked to grow past it: it kept the whole need
  // while the next block carried the excess as well, and was grown forever (3 failed expansions, no other goal).
  for (const n of w.nodes) if (n.role === "power") n.need = math.min(n.need, cap)
  for (let i = 2; rest > EPS; i++) {
    const role = `power#${i}`
    const limit = steamCap(ctx, role)
    if (limit === undefined && (ctx.solarPower === true || solarFaster(ctx, w, role, rest))) {
      addSolar(ctx, w, i, rest)
      return
    }
    const take = addSteam(ctx, w, role, rest, limit)
    if (take <= EPS && limit === undefined) return
    rest -= take
  }
}

/** B286 (agent guess): new steam blocks one design may add for the per-cluster blocks that cannot grow. */
const MAX_EXTRA_STEAM = 8

/**
 * B286 (`acc9` seed 44444, 12 h): per-cluster steam blocks (`power`, `power#2`, ... when no single block is big enough)
 * that cannot grow keep their real capacity (`steamCap`); the rest goes to new blocks in cluster 1 after the last
 * cluster's role (`power#<clusters+1>`, ...), each as big as one block can be. Before, the three blocks were asked to
 * grow forever (3 failed expansions each) and no other block was planned: power stayed 14 MW short.
 */
function extraClusterSteam(ctx: DesignContext, walks: Walk[]): void {
  let rest = 0
  for (const w of walks) {
    for (const n of w.nodes) {
      const cap = steamCap(ctx, n.role)
      if (n.kind !== "power" || cap === undefined || n.need <= cap + EPS) continue
      rest += n.need - cap
      n.need = cap
    }
  }
  for (let i = walks.length + 1; rest > EPS && i <= walks.length + MAX_EXTRA_STEAM; i++) {
    const role = `power#${i}`
    const cap = steamCap(ctx, role)
    if (cap === undefined && ctx.solarPower === true) return addSolar(ctx, walks[0], i, rest)
    let take = rest
    if (cap !== undefined) take = math.min(rest, cap)
    else {
      const s = sizeModule(ctx, "steam-block", "electricity", rest, steamExtra(ctx, role))
      if (s !== undefined && s.capacity > EPS) take = math.min(rest, s.capacity)
    }
    addSteam(ctx, walks[0], role, take, cap)
    rest -= take
  }
}

/**
 * B185: solar fields for `need` W, from role `power#first` on: each as big as needed up to `SOLAR_MAX_UNITS`, the rest
 * in the next. Nothing to feed: no fuel, no water.
 */
function addSolar(ctx: DesignContext, w: Walk, first: number, need: number, skipOccupied = false): void {
  let rest = need
  let placed = 0
  for (let i = first; rest > EPS && placed < MAX_SOLAR_FIELDS; i++) {
    const role = `power#${i}`
    const generator = ctx.builtGenerators?.[role]
    if (skipOccupied && ((generator !== undefined && generator !== "solar-field") || w.nodes.some((n) => n.role === role))) continue
    const take = addSolarField(ctx, w, role, rest)
    if (take <= EPS) return
    rest -= take
    placed++
  }
}

function addSolarField(ctx: DesignContext, w: Walk, role: string, need: number, fixed?: number): number {
  const s = sizeModule(ctx, "solar-field", "electricity", math.min(need, fixed ?? need))
  if (s === undefined || s.capacity <= EPS) {
    w.errors.push(`${role} solar-field: no valid size`)
    return 0
  }
  const capacity = fixed ?? s.capacity
  const take = math.min(need, capacity)
  w.nodes.push({ role, kind: "power", generator: "solar-field", params: s.params, def: s.def, item: "electricity", need: take, capacity, inputs: [], powerW: capacity, cluster: w.cluster })
  return take
}

/**
 * B185 (user, 2026-11-11): whether solar fields for `need` W build faster than a steam block with its own coal mine on
 * the nearest free coal patch (`coalDistance`) and a belt and pole line back. Solar only counts when every one of its
 * buildings has an enabled recipe; materials come at the plate rate of the design's smelter columns.
 */
function solarFaster(ctx: DesignContext, w: Walk, role: string, need: number): boolean {
  if (ctx.coalDistance === undefined) return false
  const solar = sizeModule(ctx, "solar-field", "electricity", need)
  if (solar === undefined || solar.capacity <= EPS) return false
  for (const e of solar.def.entities) {
    const recipe = ctx.facts.recipeForItem(ctx.facts.itemToPlace(e.name) ?? e.name)
    if (recipe === undefined || ctx.enabled[recipe] !== true) return false
  }
  if (!solarBuildable(ctx)) return false
  if (ctx.coalDistance === math.huge) return true
  const steam = sizeModule(ctx, "steam-block", "electricity", need, steamExtra(ctx, role))
  if (steam === undefined) return true
  let plates = 0
  for (const n of w.nodes) if (n.generator === "smelter-column") plates += n.capacity
  const fields = need / solar.capacity
  const sun: BuildEstimate = { entities: [], walkTiles: 0 }
  for (const e of solar.def.entities) addEntities(sun.entities, e.name, fields)
  const coal: BuildEstimate = { entities: [], walkTiles: 2 * ctx.coalDistance }
  let pole: string | undefined
  for (const e of steam.def.entities) {
    addEntities(coal.entities, e.name, 1)
    if (pole === undefined && ctx.facts.entity(e.name)?.wireReach !== undefined) pole = e.name
  }
  const drill = ctx.facts.entity(ctx.electricDrill)
  let ore: string | undefined
  for (const r of ctx.resources) if (ctx.facts.resourceProduct(r) === ctx.fuel) ore = r
  const time = ore !== undefined ? ctx.facts.resourceMiningTime(ore) : undefined
  const fuelJ = ctx.facts.fuelValue(ctx.fuel)
  if (drill?.miningSpeed !== undefined && time !== undefined && fuelJ > 0) addEntities(coal.entities, ctx.electricDrill, math.ceil(need / fuelJ / (drill.miningSpeed / time)))
  const belt = ctx.tiers[0]?.belt
  if (belt !== undefined) addEntities(coal.entities, belt, ctx.coalDistance)
  const reach = pole !== undefined ? ctx.facts.entity(pole)?.wireReach ?? 0 : 0
  if (pole !== undefined && reach > 0) addEntities(coal.entities, pole, math.ceil(ctx.coalDistance / reach))
  return buildSeconds(ctx.facts, sun, plates) < buildSeconds(ctx.facts, coal, plates)
}

/** One steam block after the first, with its own fuel supply; `fixedCapacity` for a built block that can't grow. */
function addSteam(ctx: DesignContext, w: Walk, role: string, extraW: number, fixedCapacity?: number, deferInputs = false): number {
  const s = sizeModule(ctx, "steam-block", "electricity", math.min(extraW, fixedCapacity ?? extraW), steamExtra(ctx, role))
  if (s === undefined) {
    w.errors.push(`${role} steam-block: no valid size`)
    return 0
  }
  const capacity = fixedCapacity ?? s.capacity
  const need = math.min(extraW, capacity)
  const util = s.capacity > EPS ? math.min(1, need / s.capacity) : 1
  const inputs = inputPorts(s.def, util)
  w.nodes.push({ role, kind: "power", generator: "steam-block", params: s.params, def: s.def, item: "electricity", need, capacity, inputs, powerW: capacity, cluster: w.cluster })
  steamDemands(ctx, w, role, inputs, deferInputs)
  return need
}

/** B184: the inland variant's params for a steam-block role that found no shore. */
function steamExtra(ctx: DesignContext, role: string): Record<string, unknown> | undefined {
  return ctx.inlandPower?.[role] === true ? { water: "pipe" } : undefined
}

/**
 * A steam block's input demands: its fuel once electric drills mine it (before that the crew feeds it), and an inland
 * block's water (B184) always.
 */
function steamDemands(ctx: DesignContext, w: Walk, role: string, inputs: DesignPort[], deferInputs = false): void {
  const drills = electricDrillsNow(ctx)
  let water: string | undefined
  for (const p of inputs) {
    if (p.rate <= EPS) continue
    const fluid = ctx.facts.isFluid?.(p.item) === true
    if (!fluid && !drills) continue
    w.demands.push({ item: p.item, rate: p.rate, to: role, toPort: p.port })
    if (fluid) water = p.item
  }
  if (!deferInputs) {
    expandItem(w, ctx.fuel)
    if (water !== undefined) expandItem(w, water)
  }
}

/** B552: per producer, the part of its full rate its consumers ask for. The rest of its raw feed is no reason to split the target or to lay faster belts. */
function askedShares(bookedRates: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  const prefix = wholeKey("")
  for (const [k, whole] of pairs(bookedRates)) {
    const key = k as string
    if (string.sub(key, 1, prefix.length) !== prefix || (whole as number) <= EPS) continue
    const role = string.sub(key, prefix.length + 1)
    out[role] = math.min(1, (bookedRates[role] ?? 0) / (whole as number))
  }
  return out
}

/** What `e` is really asked to carry: a raw feed is planned at its consumer's full rate. */
function askedRate(ctx: DesignContext, e: DesignEdge, asked: Record<string, number> | undefined): number {
  return resourceFor(ctx, e.item) !== undefined ? e.rate * (asked?.[e.to] ?? 1) : e.rate
}

/**
 * What a belt asked to carry `demand` calls for: one rule for every item (user, 2026-12-27). B559: belts were held to 99%
 * of their capacity on top of the design's own margin, so a smelter at its full 15/s took its lines to fast belt; B555
 * had lifted that for raw feeds only.
 */
function beltDecision(ctx: DesignContext, tier: BeltTier, lanes: number, demand: number, available: BeltTier[]): OverflowDecision {
  return decideOverflow({ demand, edge: { tier, lanes, utilization: ctx.policy.utilization }, available, order: ctx.policy.overflow.order, maxParallel: ctx.policy.overflow.maxParallel })
}

export function checkEdges(ctx: DesignContext, w: Walk, overflow: Record<string, string>, sharedPower = false, splitRates: Record<string, number> = {}, prevRates: Record<string, number> = {}, asked?: Record<string, number>): number {
  const available = availableTiers(ctx.tiers, ctx.researched)
  let split = 1
  for (const e of w.edges) {
    // P136: the crew's share leaves by the chest, before the port: no belt carries it.
    if (isCrew(e)) continue
    const demand = askedRate(ctx, e, asked)
    // M7c.9: a fluid edge is a pipe, not a belt (a pipe carries ~1000/s within the pipeline extent, M7b finding): belt
    // capacity never limits it. Seed 11 split a 54/s crude edge into ×4 clusters per attempt (2 → 1250 clusters).
    if (ctx.facts.isFluid?.(e.item) === true) continue
    if (sharedPower && isPowerRole(e.to)) {
      // Still a faster tier when researched; never a cluster split.
      const tier = ctx.tiers[0]
      if (tier === undefined) continue
      const d = beltDecision(ctx, tier, 2, demand, available)
      e.decision = d.action === "upgrade-tier" ? d : { action: "none" }
      if (d.action === "upgrade-tier") {
        e.belt = d.belt
        overflow[e.role] = `upgrade-tier → ${d.belt}`
      } else if (d.action !== "none") overflow[e.role] = `shared power fuel over capacity (${d.action} not applied)`
      continue
    }
    const tier = ctx.tiers[0]
    if (tier === undefined) break
    const d = beltDecision(ctx, tier, 2, demand, available)
    e.decision = d
    if (d.action === "upgrade-tier") {
      e.belt = d.belt
      overflow[e.role] = `upgrade-tier → ${d.belt}`
    } else if (d.action === "parallel-route" || d.action === "new-producer-cluster") {
      // M7c.9: more clusters only help an edge whose rate they split. One that did not shrink since the previous
      // attempt (cluster 1 capped by cluster1Max, a provider shared by every cluster) stays as it is.
      const prev = prevRates[e.role]
      if (prev !== undefined && demand >= prev - EPS) {
        overflow[e.role] = `${d.action}: more clusters do not split it (${string.format("%.4g", demand)}/s)`
        continue
      }
      splitRates[e.role] = demand
      if (d.action === "parallel-route") {
        split = math.max(split, d.routes)
        overflow[e.role] = `parallel-route × ${d.routes} (as production clusters)`
      } else {
        const usable = tier.laneCapacity * 2 * ctx.policy.utilization
        split = math.max(split, math.ceil(demand / usable - EPS))
        overflow[e.role] = `new-producer-cluster: ${d.reason}`
      }
    }
  }
  return split
}

/**
 * What several providers of one port bring together. They join by splitters, which fill both lanes; a side join is offered
 * only while the port takes less than a lane (P44). `checkLines` raises the lines that carry it.
 */
export function checkMergeLoads(ctx: DesignContext, edges: DesignEdge[], overflow: Record<string, string>, splitRates: Record<string, number>, prevRates: Record<string, number>, asked?: Record<string, number>): number {
  const tier = ctx.tiers[0]
  if (tier === undefined) return 1
  const groups: Record<string, DesignEdge[]> = {}
  for (const e of edges) if (!isCrew(e) && ctx.facts.isFluid?.(e.item) !== true) (groups[`${e.to}.${e.toPort}`] ??= []).push(e)
  const available = availableTiers(ctx.tiers, ctx.researched)
  let split = 1
  for (const key of Object.keys(groups).sort()) {
    const group = groups[key]
    if (!group.some((e) => e.from !== group[0].from)) continue
    const demand = group.reduce((sum, e) => sum + askedRate(ctx, e, asked), 0)
    const d = beltDecision(ctx, tier, 2, demand, available)
    if (d.action === "none" || d.action === "upgrade-tier") continue
    const id = `merge:${key}`
    overflow[id] = `${d.action}: ${demand}/s on a merged line`
    if (isPowerRole(group[0].to) || demand >= (prevRates[id] ?? math.huge) - EPS) continue
    splitRates[id] = demand
    split = math.max(split, math.ceil(demand / (tier.laneCapacity * 2 * ctx.policy.utilization) - EPS))
  }
  return split
}

/**
 * P101: the most each line carries anywhere on its way, by edge. A built line (`ctx.lines`): its own load, that of every
 * line tapped from it, and what others bring onto it. A side join fills one lane only, so it counts twice there. A line
 * still to be laid may start or end anywhere on the built ones of its port: the line at the port itself counts it. Where
 * none is built, the first laid takes the port's whole load, and which one that is, is not known here. A built line the
 * design books nothing on is there too, with what hangs on it (B647).
 */
export function lineLoads(ctx: DesignContext, edges: DesignEdge[], asked?: Record<string, number>): Record<string, number> {
  const lines = ctx.lines ?? {}
  const own: Record<string, number> = {}
  const outputs: Record<string, DesignEdge[]> = {}
  const inputs: Record<string, DesignEdge[]> = {}
  for (const e of edges) {
    if (isCrew(e) || ctx.facts.isFluid?.(e.item) === true) continue
    own[e.role] = (own[e.role] ?? 0) + askedRate(ctx, e, asked)
    ;(outputs[`${e.from}.${e.fromPort}`] ??= []).push(e)
    ;(inputs[`${e.to}.${e.toPort}`] ??= []).push(e)
  }
  const taps: Record<string, string[]> = {}
  const joins: Record<string, string[]> = {}
  for (const role of Object.keys(lines).sort()) {
    const l = lines[role]
    if (l.tapOf !== undefined) (taps[l.tapOf] ??= []).push(role)
    if (l.joins !== undefined) (joins[l.joins] ??= []).push(role)
  }
  // `seen`: a line met again on the way down counts once.
  const drawn = (role: string, seen: Record<string, boolean>): number => {
    if (seen[role]) return 0
    seen[role] = true
    let sum = own[role] ?? 0
    for (const t of taps[role] ?? []) sum += drawn(t, seen)
    return sum
  }
  const brought = (role: string, seen: Record<string, boolean>): number => {
    if (seen[role]) return 0
    seen[role] = true
    let sum = own[role] ?? 0
    for (const j of joins[role] ?? []) sum += brought(j, seen)
    return sum
  }
  const out: Record<string, number> = {}
  for (const role of Object.keys({ ...lines, ...own }).sort()) {
    out[role] = drawn(role, {})
    const seen: Record<string, boolean> = { [role]: true }
    for (const j of joins[role] ?? []) out[role] += brought(j, seen) * (lines[j].side === true ? 2 : 1)
  }
  const isNew = (e: DesignEdge): boolean => lines[e.role] === undefined
  const sum = (group: DesignEdge[]): number => group.reduce((n, e) => n + own[e.role], 0)
  for (const key of Object.keys(outputs).sort()) {
    const group = outputs[key]
    const fresh = group.filter((e) => isNew(e))
    if (fresh.length === 0) continue
    if (fresh.length === group.length) for (const e of group) out[e.role] = math.max(out[e.role], sum(group))
    else for (const e of group) if (!isNew(e) && !group.some((o) => o.role === lines[e.role].tapOf)) out[e.role] += sum(fresh)
  }
  for (const key of Object.keys(inputs).sort()) {
    const group = inputs[key]
    const fresh = group.filter((e) => isNew(e))
    if (fresh.length === 0) continue
    const main = group.filter((e) => !isNew(e) && !group.some((o) => o.role === lines[e.role].joins))
    for (const e of main) out[e.role] += sum(fresh)
    if (main.length === 0) for (const e of fresh) if (e.merge !== true) out[e.role] = math.max(out[e.role], sum(group))
  }
  return out
}

/** P101: each line gets the tier its own load calls for, whatever the lines beside it need. */
function checkLines(ctx: DesignContext, edges: DesignEdge[], overflow: Record<string, string>, asked?: Record<string, number>): void {
  const tier = ctx.tiers[0]
  if (tier === undefined) return
  const available = availableTiers(ctx.tiers, ctx.researched)
  const loads = lineLoads(ctx, edges, asked)
  for (const e of edges) {
    const load = loads[e.role]
    if (load === undefined || isCrew(e) || ctx.facts.isFluid?.(e.item) === true) continue
    const d = beltDecision(ctx, tier, 2, load, available)
    if (d.action !== "upgrade-tier") continue
    promoteEdge(ctx, e, d.belt)
    overflow[e.role] = `line of ${string.format("%.4g", load)}/s → ${e.belt}`
  }
}

/**
 * B647 (`mine644` seed 1212121: 21.9/s booked on a 15/s belt for two hours): the belts asked for on built lines the design
 * books nothing on, by connection. `checkLines` sees the design's own edges only, and other lines still run over these.
 */
export function trunkBelts(ctx: DesignContext, edges: DesignEdge[], overflow: Record<string, string>, asked?: Record<string, number>): Record<string, string> {
  const out: Record<string, string> = {}
  const tier = ctx.tiers[0]
  if (tier === undefined) return out
  const available = availableTiers(ctx.tiers, ctx.researched)
  const loads = lineLoads(ctx, edges, asked)
  for (const role of Object.keys(ctx.lines ?? {}).sort()) {
    if (edges.some((e) => e.role === role)) continue
    const d = beltDecision(ctx, tier, 2, loads[role], available)
    if (d.action !== "upgrade-tier") continue
    out[role] = d.belt
    overflow[role] = `line of ${string.format("%.4g", loads[role])}/s for other connections → ${d.belt}`
  }
  return out
}

function promoteEdge(ctx: DesignContext, e: DesignEdge, belt: string): void {
  const speed = (name: string): number => tierByBelt(ctx.tiers, name)?.laneCapacity ?? 0
  if (speed(belt) <= speed(e.belt)) return
  e.belt = belt
  e.decision = { action: "upgrade-tier", belt, usable: 2 * speed(belt) * ctx.policy.utilization }
}

/** B609: the belts `supplyPass` raised are checked as the design's own were: a faster tier where the load asks for one. */
function checkRaised(ctx: DesignContext, nodes: DesignNode[], edges: DesignEdge[], raised: DesignEdge[], overflow: Record<string, string>, asked?: Record<string, number>): void {
  const tier = ctx.tiers[0]
  if (tier === undefined || raised.length === 0) return
  // A raw feed is laid for its consumer's full rate and asked for in part: a larger part of a raised consumer's, all of it at most.
  asked = { ...(asked ?? {}) }
  for (const n of nodes) {
    const part = asked[n.role]
    if (part !== undefined && n.capacity > EPS) asked[n.role] = math.max(part, math.min(1, n.need / n.capacity))
  }
  const available = availableTiers(ctx.tiers, ctx.researched)
  for (const e of raised) {
    if (isCrew(e) || ctx.facts.isFluid?.(e.item) === true) continue
    const d = beltDecision(ctx, tier, 2, askedRate(ctx, e, asked), available)
    if (d.action === "upgrade-tier") promoteEdge(ctx, e, d.belt)
    if (d.action !== "none") overflow[e.role] = `${d.action}: raised to ${string.format("%.4g", e.rate)}/s`
  }
  checkMergeLoads(ctx, edges, overflow, {}, {}, asked)
  checkSharedLoads(ctx, edges, overflow, {}, {}, asked)
}

/** The common output of a port several lines leave from, then the tier of every line (`checkLines`). */
export function checkSharedLoads(ctx: DesignContext, edges: DesignEdge[], overflow: Record<string, string>, prevRates: Record<string, number>, splitRates: Record<string, number>, asked?: Record<string, number>): number {
  const tier = ctx.tiers[0]
  if (tier === undefined) return 1
  const outputs: Record<string, DesignEdge[]> = {}
  for (const e of edges) if (!isCrew(e) && ctx.facts.isFluid?.(e.item) !== true) (outputs[`${e.from}.${e.fromPort}`] ??= []).push(e)
  const available = availableTiers(ctx.tiers, ctx.researched)
  let split = 1
  for (const key of Object.keys(outputs).sort()) {
    const group = outputs[key]
    if (group.length < 2) continue
    const demand = group.reduce((sum, e) => sum + askedRate(ctx, e, asked), 0)
    const d = beltDecision(ctx, tier, 2, demand, available)
    if (d.action === "none" || d.action === "upgrade-tier") continue
    const id = `tap:${key}`
    overflow[id] = `${d.action}: ${demand}/s on a common output`
    if (demand >= (prevRates[id] ?? math.huge) - EPS) continue
    splitRates[id] = demand
    split = math.max(split, math.ceil(demand / (tier.laneCapacity * 2 * ctx.policy.utilization) - EPS))
  }
  checkLines(ctx, edges, overflow, asked)
  return split
}

/**
 * A built producer shared by consumers in several clusters (B19 keep, P36 (b) fallback) is designed once per cluster
 * walk: merge those copies into the first (needs, input rates and electric demand add up), so the diff sees the whole
 * demand on the one graph node and grows it.
 */
export function mergeShared(nodes: DesignNode[]): void {
  const first: Record<string, DesignNode> = {}
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    const f = first[n.role]
    if (f === undefined) {
      first[n.role] = n
      continue
    }
    if (n.capacity > f.capacity + EPS) {
      f.capacity = n.capacity
      f.def = n.def
      f.params = n.params
    }
    f.need += n.need
    f.powerW += n.powerW
    for (const p of n.inputs) {
      let hit = false
      for (const q of f.inputs) if (q.port === p.port) {
        q.rate += p.rate
        hit = true
      }
      if (!hit) f.inputs.push({ ...p })
    }
    nodes.splice(i, 1)
    i--
  }
}

/**
 * B189 (`m7-solar` seed 222, g191/g195/g197): the edges of a node designed once per cluster walk come out once per walk
 * too, under one role. `mergeShared` merged the nodes but the copies stayed: goal g191 asked the planner for 16
 * connections, 12 of them repeats, and each repeat of a crude line found the first copy's pipe on its port's outside
 * tile ("no pipe path", sealed start 0 tiles) on every attempt. Merge them like the nodes: the rates add up, and a
 * copy's overflow decision (a faster belt) is kept.
 */
export function mergeSharedEdges(edges: DesignEdge[]): void {
  const first: Record<string, DesignEdge> = {}
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]
    const f = first[e.role]
    if (f === undefined) {
      first[e.role] = e
      continue
    }
    f.rate += e.rate
    f.headroomRate += e.headroomRate
    if (f.decision.action === "none" && e.decision.action !== "none") {
      f.decision = e.decision
      f.belt = e.belt
    }
    if (e.merge === true) f.merge = true
    edges.splice(i, 1)
    i--
  }
}

/**
 * B401: whether the design can plan `item`'s stock row now: a built stock module, a generator for the item, or an
 * assembler for its recipe (`addStock`'s cases). False where `addStock` would fail the design ("no recipe", "no machine"; review).
 */
export function stockMakeable(ctx: DesignContext, item: string): boolean {
  if (ctx.builtGenerators?.[stockRole(item)] !== undefined) return true
  if (producerFor(ctx, item) !== undefined) return makeable(ctx, item, true)
  const r = recipeOf(ctx, item)
  // B405: and its ingredients (an accumulator row has its assembler long before batteries can be made).
  return r !== undefined && machineFor(ctx, r.category) !== undefined && r.ingredients.every((g) => makeable(ctx, g.name, true))
}

/** Solves and designs the factory for a stage target. */
export function design(ctx: DesignContext, target: DesignTarget): Design {
  familyIndex = undefined
  // B194: forced solar whose buildings machines can't make yet (no batteries without crude oil) stays steam for now.
  if (ctx.solarPower === true && !solarBuildable(ctx)) {
    ctx = { ...ctx, solarPower: false }
  }
  // B401 (`fx10` seed 555555 from 8.5 h, `rx10` seed 7718665 from 7 h): the crew's "no source" battery got a stock row
  // (m7-b222) after the labs researched battery but before advanced oil processing, when no generator makes sulfuric
  // acid: "stock battery: no machine for chemistry" failed the whole design, and every factory goal waited on it until
  // the run failed fast. A stock row its machines cannot make yet waits, like the generated and power stocks (B194).
  const makeable = (target.stock ?? []).filter((st) => stockMakeable(ctx, st.item))
  if (makeable.length !== (target.stock ?? []).length) target = { ...target, stock: makeable }
  const d = designWithReservations(ctx, target)
  const have: Record<string, boolean> = {}
  for (const st of target.stock ?? []) have[st.item] = true
  const extra: StockItem[] = []
  // B185 (user, 2026-11-11): a design with a solar field stocks its buildings, made by machines.
  const solar = (from: Design): boolean => from.nodes.some((n) => n.generator === "solar-field")
  const solarRows = powerStock(ctx, (r) => ctx.enabled[r] === true).filter((st) => have[st.item] !== true)
  let stocksSolar = solar(d)
  const other: StockItem[] = []
  if (stocksSolar) for (const st of solarRows) {
    have[st.item] = true
    extra.push(st)
  }
  // B205: and every building its modules place in numbers (the generated stock); once more with those rows.
  const generated = buildStock(ctx, d, target, have)
  for (const st of generated) {
    extra.push(st)
    other.push(st)
  }
  if (extra.length === 0) return d
  const withRows = (c: DesignContext, rows: StockItem[]): Design => designWithReservations(c, { ...target, stock: [...(target.stock ?? []), ...rows] })
  let out = withRows(ctx, extra)
  // B450 (`uf27` seed 3333, 5.2 h to the end): the extra rows' own power can be what brings the solar field in. Its
  // buildings then had no rows, so its goal did not wait for them (B185) and stopped for good at five accumulators.
  if (!stocksSolar && solar(out)) {
    for (const st of solarRows) if (have[st.item] !== true) extra.push(st)
    stocksSolar = true
    out = withRows(ctx, extra)
  }
  // With those rows' power a steam block can be the faster choice again: then steam, and no rows for solar.
  if (stocksSolar && !solar(out)) {
    const steam = { ...ctx }
    steam.coalDistance = undefined
    out = withRows(steam, other)
  }
  if (generated.length > 0) out.buildStock = generated.map((st) => st.item)
  return out
}

function designWithReservations(ctx: DesignContext, target: DesignTarget): Design {
  if (next(ctx.providerOverdraw ?? {})[0] === undefined) return designOnce(ctx, target)
  const accounted: Record<string, boolean> = {}
  const probe = designOnce(ctx, target, accounted)
  const caps = { ...ctx.providerCaps }
  let reserved = false
  for (const role of Object.keys(ctx.providerOverdraw!).sort()) {
    const draws = ctx.providerOverdraw![role]
    let reserve = 0
    for (const key of Object.keys(draws).sort()) if (accounted[`${role}|${key}`] !== true) reserve += draws[key]
    if (reserve <= EPS || caps[role] === undefined) continue
    caps[role] = math.max(0, caps[role] - reserve)
    reserved = true
  }
  return reserved ? designOnce({ ...ctx, providerCaps: caps }, target) : probe
}

/** P136: the crew's share is no belt: it moves from the edges to its producer's node (`crew`). */
function takeCrewEdges(target: DesignTarget, nodes: DesignNode[], edges: DesignEdge[]): void {
  const crew: Record<string, number> = {}
  const others: Record<string, boolean> = {}
  for (let i = edges.length - 1; i >= 0; i--) {
    const e = edges[i]
    if (!isCrew(e)) {
      others[e.from] = true
      continue
    }
    crew[e.from] = (crew[e.from] ?? 0) + e.rate
    edges.splice(i, 1)
  }
  const generated: Record<string, boolean> = {}
  for (const st of target.stock ?? []) if (st.generated === true) generated[stockRole(st.item)] = true
  for (const n of nodes) {
    n.crew = crew[n.role]
    // M7d.6: a generated row is planned in the last layer; not once something waits for its product.
    if (n.crew !== undefined && generated[n.role] === true && others[n.role] !== true) n.generatedStock = true
  }
}

function designOnce(ctx: DesignContext, target: DesignTarget, accountedDraw?: Record<string, boolean>): Design {
  const solveJob = solveNow(
    {
      // M7d.5: stock items are roots of the item order too (not lab packs: `targetItems` sizes the labs).
      targets: [...targetItems(target), ...(target.stock ?? [])],
      machines: [ctx.assembler, ctx.furnace],
      drills: [electricDrills(ctx) ? ctx.electricDrill : ctx.burnerDrill],
      resources: ctx.resources,
      fuel: ctx.fuel,
      boiler: ctx.boiler,
      engine: ctx.engine,
      enabled: ctx.enabled,
    },
    ctx.facts,
  )
  const order = solveJob.order
  const overflow: Record<string, string> = {}
  let clusters = ctx.cluster1Max !== undefined && ctx.cluster1Max < 1 ? 2 : 1
  let walks: Walk[] = []
  let electric = 0
  let prevRates: Record<string, number> = {}
  let asked: Record<string, number> = {}
  const pooled = canMergeFeeds(ctx)
  for (let attemptsLeft = 4; attemptsLeft > 0; attemptsLeft--) {
    walks = []
    electric = 0
    let split = clusters
    const splitRates: Record<string, number> = {}
    let short = false
    const bookedRates: Record<string, number> = {}
    for (let c = 1; c <= clusters; c++) walks.push(designCluster(ctx, target, order, c, clusters, bookedRates))
    // B443: a module the design does run asks for its own inputs.
    for (const a of ctx.feedAsks ?? []) {
      if (!walks.some((w) => w.nodes.some((n) => n.role === a.to))) addDemand(walks[0], a.item, a.rate, a.to, a.toPort)
    }
    oilBurners(ctx, walks)
    // One steam block (in cluster 1) for every cluster: the other clusters mine their own fuel (their electric coal
    // drills add demand), then cluster 1's power is sized for the whole factory.
    // With merge routing available, excess load gets parallel power blocks in the same pool.
    // Keep the early layout's per-cluster fallback before splitter routing is available.
    const snap = walks.map((w) => ({ nodes: [...w.nodes], edges: [...w.edges], demands: [...w.demands] }))
    const usedSnap = { ...bookedRates }
    let others = 0
    for (let c = 2; c <= clusters; c++) {
      const w = walks[c - 1]
      expandItem(w, ctx.fuel)
      for (const n of w.nodes) others += n.powerW
    }
    const probe = { short: false }
    electric = designPower(ctx, walks[0], others, clusters > 1 ? probe : undefined, pooled)
    const cap = pooled ? undefined : steamCap(ctx, "power")
    if (cap !== undefined && electric > cap + EPS) extraSteam(ctx, walks[0], electric, cap)
    let shared = pooled || clusters > 1
    if (probe.short) {
      shared = false
      electric = 0
      walks.forEach((w, i) => {
        w.nodes = snap[i].nodes
        w.edges = snap[i].edges
        w.demands = snap[i].demands
      })
      for (const [r] of pairs(bookedRates)) bookedRates[r as string] = usedSnap[r as string]
      for (const w of walks) electric += designPower(ctx, w)
      extraClusterSteam(ctx, walks)
    }
    asked = askedShares(bookedRates)
    for (const w of walks) {
      // A shared steam block's flows don't shrink with more clusters: they never split the target.
      split = math.max(split, clusters * checkEdges(ctx, w, overflow, shared, splitRates, prevRates, asked))
      if (w.short) short = true
    }
    const combined = walks.flatMap((w) => w.edges.map((e) => ({ ...e })))
    mergeSharedEdges(combined)
    split = math.max(split, clusters * checkMergeLoads(ctx, combined, overflow, splitRates, prevRates, asked))
    split = math.max(split, clusters * checkSharedLoads(ctx, combined, overflow, prevRates, splitRates, asked))
    if (short && split === clusters) split = clusters + 1
    if (split <= clusters || attemptsLeft === 1) break
    clusters = split
    prevRates = splitRates
  }
  const nodes: DesignNode[] = []
  const edges: DesignEdge[] = []
  const errors: string[] = []
  const powerShort: string[] = []
  for (const w of walks) {
    for (const x of w.powerShort) powerShort.push(x)
    for (const n of w.nodes) nodes.push(n)
    for (const e of w.edges) edges.push(e)
    for (const x of w.errors) errors.push(x)
  }
  mergeShared(nodes)
  mergeSharedEdges(edges)
  checkMergeLoads(ctx, edges, overflow, {}, {}, asked)
  checkSharedLoads(ctx, edges, overflow, {}, {}, asked)
  if (accountedDraw !== undefined) {
    for (const e of edges) accountedDraw[`${e.from}|${e.item}@${e.to}@${e.toPort}`] = true
  }
  const outgoing: Record<string, Record<string, number>> = {}
  for (const e of edges) {
    const rates = (outgoing[e.from] ??= {})
    rates[e.item] = (rates[e.item] ?? 0) + e.rate
  }
  for (const n of nodes) {
    for (const item of Object.keys(outgoing[n.role] ?? {}).sort()) {
      const cap = item === n.item ? n.capacity : outputRate(n.def, item)
      const rate = outgoing[n.role][item]
      if (rate > cap + EPS) errors.push(`${n.role}: ${item} outgoing ${rate}/s exceeds ${cap}/s`)
    }
  }
  checkRaised(ctx, nodes, edges, supplyPass(ctx, nodes, edges), overflow, asked)
  const trunks = trunkBelts(ctx, edges, overflow, asked)
  takeCrewEdges(target, nodes, edges)
  for (const n of nodes) stampNodeFacts(n)
  servesByFeeds(nodes, edges)
  const techs: string[] = []
  for (const n of nodes) for (const t of n.def.requiresTech) if (!ctx.researched[t] && techs.indexOf(t) < 0) techs.push(t)
  techs.sort()
  return { target, nodes, edges, electricW: electric, clusters, techs, overflow, errors, powerShort, trunks, tiers: ctx.tiers, solve: solveJob.result }
}

/**
 * B264 (bench22 seed 3333, game-hour 5.4): a supply serves power only if it feeds a power node. Named after the group
 * whose first consumer was the steam block (`coal>power`), per-consumer parallel coal mines for stock rows and smelters
 * read as power supplies: each went into a power goal, built before its consumers' production goals, so it was built
 * with no connections (an edge belongs to the later endpoint's goal); the next design planned new parallel mines for
 * the same consumers, again in a power goal, and 25 unconnected mines were built while science fell to a third.
 */
export function servesByFeeds(nodes: DesignNode[], edges: DesignEdge[]): void {
  const power: Record<string, boolean> = {}
  for (const n of nodes) if (n.kind === "power") power[n.role] = true
  const feedsPower: Record<string, boolean> = {}
  for (const e of edges) if (power[e.to] === true) feedsPower[e.from] = true
  for (const n of nodes) for (const x of n.feedsNext ?? []) if (power[x.to] === true) feedsPower[n.role] = true
  for (const n of nodes) {
    if (n.serves !== "power" || n.kind === "power" || feedsPower[n.role] === true) continue
    n.serves = undefined
  }
  // B336: a surplus burner (`<complex>>burner`, not `power#N`) and its fuel row serve power: both plan in the power goal,
  // ahead of production. Only burner roles: no other node changes goal (second review: a splitter-tap `coal` provider
  // feeding only the steam block would have moved).
  for (const n of nodes) if (burnerRole(n.role)) n.serves = "power"
  for (const e of edges) if (burnerRole(e.to) && power[e.to] === true) for (const n of nodes) if (n.role === e.from) n.serves = "power"
}

// ---------------------------------------------------------------------------------------------------------
// Goal diff

export interface Growth {
  role: string
  /** The existing graph node (module instance) to grow. */
  node: string
  units: number
  need: number
  have: number
  /** D55: a worked-out whole-patch mine moves to the next free part of its patch instead of growing. */
  reclaim?: boolean
  /**
   * D82 a (user decision in-session 2026-11-03): grow by upgrading the module in place (better entities where its
   * entities stand, `modules/upgrade.ts`) instead of by expansion units.
   */
  upgrade?: boolean
}

export interface DesignDiff {
  /** Design nodes with no node of their role in the graph. */
  missing: DesignNode[]
  /** Existing nodes short of their design need: grow them (expand-first) by this many units. */
  grow: Growth[]
  /** Design edges with no edge of their role in the graph. */
  missingEdges: DesignEdge[]
  /** B422: edges with an end that is neither built nor a node of the design: no goal can connect them. */
  danglingEdges?: DesignEdge[]
  /** B211: the design's generated build-stock items (`Design.buildStock`). */
  buildStock?: string[]
}

/** Units of `def.expand` needed to add `extra` of `item` at full speed. */
export function unitsFor(def: ModuleDef, item: string, extra: number): number | undefined {
  const e = def.expand
  if (e === undefined) return undefined
  let per = 0
  for (const r of e.perUnit.rates.outputs) if (r.item === item) per += r.perSecond
  if (per <= EPS) return undefined
  const k = math.ceil(extra / per - EPS)
  // Bench15 seed 44444: a far coal mine at 2/s asked for 4.93/s got no growth at all ("unexpandable provider") because
  // the need was more than its remaining units; three new two-drill mines were planned beside it instead. It grows as
  // far as it can; once it has no units left, the next design marks it short and a parallel provider takes the rest.
  if (k > e.maxUnits) return e.maxUnits >= 1 ? e.maxUnits : undefined
  return k
}

/**
 * B20: leftover-ghost rounds that placed nothing in a row: a round whose leftover count did not drop counts one more,
 * any progress resets it. `limit` reached (> 0) means escalate.
 */
export function stuckRounds(prev: number | undefined, lastLeft: number | undefined, left: number, limit: number): { stuck: number; escalate: boolean } {
  const stuck = lastLeft !== undefined && left >= lastLeft ? (prev ?? 0) + 1 : 0
  return limit > 0 && stuck >= limit ? { stuck: 0, escalate: true } : { stuck, escalate: false }
}

/** Labs in a module (undefined without a module). */
function labCount(def: ModuleDef | undefined, lab: string): number | undefined {
  if (def === undefined) return undefined
  let n = 0
  for (const e of def.entities) if (e.name === lab) n++
  return n
}

/** What built node `have` would make upgraded to `up`: a mine's productivity counts, up to what its new belt carries (B610). */
export function upgradedRate(tiers: BeltTier[], have: LogicalNode, def: ModuleDef | undefined, up: ModuleDef): number {
  const base = rateIn(up.rates.outputs, have.item ?? "")
  return base * mineGain(base, have.drillGain, outletAfter(tiers, have, def, up))
}

/** What the belt out of mine `have` carries once its module is `up` instead of `def`. */
export function outletAfter(tiers: BeltTier[], have: LogicalNode, def: ModuleDef | undefined, up: ModuleDef): number | undefined {
  const carries = (m: ModuleDef | undefined): number | undefined => (typeof m?.params?.belt === "string" ? tierByBelt(tiers, m.params.belt)?.laneCapacity : undefined)
  const was = carries(def)
  const now = carries(up)
  return have.outlet !== undefined && was !== undefined && now !== undefined ? (have.outlet * now) / was : have.outlet
}

export function diffDesign(d: Design, g: LogicalGraph, canonical: (this: void, node: string) => ModuleDef | undefined, upgraded?: (this: void, node: string) => ModuleDef | undefined): DesignDiff {
  const missing: DesignNode[] = []
  const grow: Growth[] = []
  // M7d.5 (user, 2026-11-08): electricity is one pool. Steam blocks feed one grid, so a cluster's block is not short
  // while the installed power capacity as a whole covers the design's total need. Without this, a blocked cluster-3
  // block (9 MW built vs 15.1 MW allocated) was grown forever although the other blocks had 17 MW of spare capacity.
  let powerNeed = 0
  let powerHave = 0
  for (const n of d.nodes) if (n.kind === "power") powerNeed += n.need
  for (const id of g.nodeOrder) {
    const n = g.nodes[id]
    // B336: a surplus burner makes only what its fuel sustains; it is outside the pool.
    if (n.kind === "power" && !burnerRole(n.role)) powerHave += rateIn(n.capacity.outputs, "electricity")
  }
  const powerPoolShort = powerNeed > powerHave + 1e-6
  for (const n of d.nodes) {
    const have = nodeByRole(g, n.role)
    if (have === undefined) {
      missing.push(n)
      continue
    }
    // A sink (the mall) has no output rate to grow: its "need" is the utilization it was planned at (M6a.2: every
    // failing seed listed "mall short (0/0.25): cannot grow").
    if (n.kind === "sink") continue
    // One power pool: while the pool covers the total need, no individual steam block is asked to grow.
    if (n.kind === "power" && !powerPoolShort) continue
    const def = canonical(have.id)
    if (n.kind === "labs") {
      // Labs by count (their declared rate depends on the unit time they were sized for): grow by pairs (expand units).
      const want = (n.params.labs as number | undefined) ?? 0
      const lab = (n.params.lab as string | undefined) ?? "lab"
      const planned = labCount(def, lab)
      if (planned === undefined) continue
      const got = labsStanding(have, planned)
      if (got >= want) continue
      const per = def?.expand !== undefined ? labCount({ ...def, entities: def.expand.unit.entities } as ModuleDef, lab) ?? 0 : 0
      const k = per > 0 ? math.ceil((want - got) / per - EPS) : -1
      grow.push({ role: n.role, node: have.id, units: def?.expand !== undefined && k >= 1 && k <= def.expand.maxUnits ? k : -1, need: want, have: got })
      continue
    }
    const cap = rateIn(have.capacity.outputs, n.item)
    if (cap + 1e-6 >= n.need) continue
    // D82 a: an upgrade is one more way to grow in place, and the first one tried: it needs no ground and moves no
    // route. What it leaves short is grown by units (of the upgraded module) on a later pass.
    const up = have.lifecycle === "built" ? upgraded?.(have.id) : undefined
    // B610: a module's rates hold no mining productivity, the built mine's capacity does.
    const gain = have.gain ?? 1
    if (up !== undefined && upgradedRate(d.tiers ?? [], have, def, up) > cap + 1e-6) {
      grow.push({ role: n.role, node: have.id, units: 0, need: n.need, have: cap, upgrade: true })
      continue
    }
    // B610: nor do more drills help a mine whose belt out is full.
    const full = have.outlet !== undefined && cap >= have.outlet - 1e-6
    const units = def !== undefined && !full ? unitsFor(def, n.item, (n.need - cap) / gain) : undefined
    // `units = -1` means this provider has no expansion unit. The caller records it as a fixed-capacity group member
    // and the design plans a parallel provider for the residual (B60); this provider is never deconstructed for it.
    grow.push({ role: n.role, node: have.id, units: units ?? -1, need: n.need, have: cap })
  }
  const missingEdges: DesignEdge[] = []
  const planned: Record<string, boolean> = {}
  for (const n of d.nodes) planned[n.role] = true
  const danglingEdges: DesignEdge[] = []
  for (const e of d.edges) {
    const installed = edgeByRole(g, e.role)
    // B422 (`fx12` seed 11, 13.9-15 h): such an edge became a `restore` goal whose one connection `planGoal` could not
    // resolve; the goal was built with nothing in it and planned again every game-second, 2,500 times.
    if ((planned[e.from] !== true && nodeByRole(g, e.from) === undefined) || (planned[e.to] !== true && nodeByRole(g, e.to) === undefined)) danglingEdges.push(e)
    else if (installed === undefined) missingEdges.push(e)
    else if (e.decision.action === "upgrade-tier" && installed.belt !== e.belt) {
      const have = tierByBelt(d.tiers ?? [], installed.belt ?? "")?.laneCapacity ?? 0
      const want = tierByBelt(d.tiers ?? [], e.belt)?.laneCapacity
      if (want === undefined || have < want) missingEdges.push({ ...e, upgrade: true })
    }
  }
  // B647: a line that carries only what others bring keeps its rate; its belt is swapped for theirs.
  for (const role of Object.keys(d.trunks ?? {}).sort()) {
    const e = edgeByRole(g, role)
    const from = e?.from !== undefined ? g.nodes[e.from] : undefined
    const to = e?.to !== undefined ? g.nodes[e.to] : undefined
    const belt = d.trunks![role]
    if (e === undefined || e.kind !== "belt" || e.item === undefined || e.fromPort === undefined || e.toPort === undefined || from === undefined || to === undefined) continue
    if ((tierByBelt(d.tiers ?? [], e.belt ?? "")?.laneCapacity ?? 0) >= (tierByBelt(d.tiers ?? [], belt)?.laneCapacity ?? 0)) continue
    missingEdges.push({ role, item: e.item, from: from.role, fromPort: e.fromPort, to: to.role, toPort: e.toPort, rate: e.plannedRate, headroomRate: e.headroomRate ?? e.plannedRate, belt, decision: { action: "upgrade-tier", belt, usable: 0 }, upgrade: true })
  }
  return { missing, grow, missingEdges, danglingEdges, buildStock: d.buildStock }
}

/** B422: dangling edges already logged, per faction (a log memo only; never read by a decision). */
const danglingLogged: Record<string, boolean> = {}

/** The dangling edges of `diff` not returned before, so each is logged once. */
export function newDangling(faction: string, diff: DesignDiff): DesignEdge[] {
  return (diff.danglingEdges ?? []).filter((e) => {
    const k = `${faction}|${e.role}`
    if (danglingLogged[k]) return false
    danglingLogged[k] = true
    return true
  })
}

/**
 * Goal kinds; "temp" builds D38 temporary factories (chest cells), outside the design.
 */
export type GoalKind = "power" | "labs" | "production" | "mall" | "grow" | "temp" | "radar" | "robots"

export interface GoalSpec {
  kind: GoalKind
  /** Production goals: one per production cluster (M6: a stage split into clusters plans and builds them in turn). */
  cluster?: number
  /** M7d.5: the dependency layer of a split production goal (`raw`, `metals`, ...), for ordering and diagnostics. */
  phase?: string
  /** Internal build-order key (`power`, `labs#1`, `production#1@metals`, ...). */
  key?: string
  nodes: DesignNode[]
  edges: DesignEdge[]
  growth?: Growth
  /** Unresearched technologies the goal's modules need. */
  techs: string[]
  /** B627: a goal in two parts (`splitLate`): what can start, and right after it the rest, which waits. */
  split?: "ready" | "rest"
}

/**
 * Build goals from a diff, in build order: power (the steam block and its fuel supply), labs, then the production
 * chain, then growth of existing modules. An edge belongs to the goal that builds its later end.
 */
/**
 * Production layers, raw first: each layer plans only its own providers, then waits for that goal to be built. Raw
 * resources and smelter metals are split by item: one plan for six coal mines plus two large ore mines was still a
 * multi-minute site search.
 *
 * B175 (user, 2026-11-09): the metals come before the oil field and its water. A pumpjack takes steel to craft, so on a
 * map with no steel yet the raw-oil goal could never finish building, and every later goal waited on it.
 *
 * B178 (user, 2026-11-10: "general rule"): the same deadlock with engine units. A long crude pipeline takes pumps, a pump
 * takes an engine unit, and the engine cell sat in a layer after the oil goal (m7-fresh6 seeds 11, 3333 and 44444). The
 * `materials` layer, before the oil field, holds every provider of a build material (`buildMaterials`) whose own
 * unbuilt inputs all come from earlier layers.
 *
 * B209 (m7-b208 seed 44444): `restore` comes first and holds only connections between two built modules. It places no
 * module and feeds machines that already stand. Last in the order, the water routes a rebuilt oil complex took with it
 * waited 80+ game-minutes behind a 12-module stock goal that kept failing, and the robot chain stood without acid.
 */
export const PRODUCTION_LAYERS = ["restore", "raw-ore", "raw-coal", "metals-iron", "metals-copper", "metals-steel", "metals-other", "materials", "raw-oil", "raw-water", "oil", "chemicals", "circuits", "parts", "robot", "other"] as const
export type ProductionLayer = typeof PRODUCTION_LAYERS[number]

/** M7d.5 (user, 2026-11-07): the layer of a production provider; smaller layers keep each plan to a handful of modules. */
export function productionLayer(n: DesignNode): ProductionLayer {
  if (n.generator === "mining-outpost") return n.item === "coal" ? "raw-coal" : "raw-ore"
  if (n.generator === "pumpjack-field") return "raw-oil"
  if (n.generator === "water-pump") return "raw-water"
  if (n.generator === "smelter-column") {
    if (n.item === "iron-plate") return "metals-iron"
    if (n.item === "copper-plate") return "metals-copper"
    if (n.item === "steel-plate") return "metals-steel"
    return "metals-other"
  }
  if (n.generator === "oil-complex") return "oil"
  if (n.generator === "chem-row" || n.generator === "fluid-chain") return "chemicals"
  if (n.generator === "circuit-block" || n.generator === "engine-cell") return "circuits"
  if (n.generator === "robot-cell") return "robot"
  if (n.generator === "assembler-row" || n.generator === "red-line") return "parts"
  return "other"
}

/**
 * B178: items the crew needs to build what `nodes` and `edges` place but cannot hand-craft (smelted, or made only in a
 * machine: steel, engine units...). Every placed entity is expanded through its hand-craftable recipes (the facts'
 * `handCategories`); an item with no recipe is a raw resource, gathered. A fluid edge may take any of `fluidParts` (pipes,
 * pipe-to-ground, pumps on a long line).
 */
export function buildMaterials(facts: ProtoFacts, nodes: DesignNode[], edges: DesignEdge[], fluidParts: string[] = []): Record<string, boolean> {
  const hand = facts.handCategories?.() ?? { crafting: true }
  const out: Record<string, boolean> = {}
  const seen: Record<string, boolean> = {}
  const visit = (item: string): void => {
    if (seen[item]) return
    seen[item] = true
    const name = facts.recipeForItem(item)
    const r = name !== undefined ? facts.recipe(name) : undefined
    if (r === undefined) return
    if (!hand[r.category] || r.ingredients.some((i) => i.fluid === true)) {
      out[item] = true
      return
    }
    for (const i of r.ingredients) visit(i.name)
  }
  const place = (entity: string): void => visit(facts.itemToPlace(entity) ?? entity)
  for (const n of nodes) for (const e of n.def.entities) place(e.name)
  for (const e of edges) {
    if (facts.isFluid?.(e.item) === true) for (const p of fluidParts) place(p)
    else place(e.belt)
  }
  return out
}

/**
 * B178: each missing node's production layer, with providers of a build material moved to `materials` when every
 * unbuilt provider feeding them is in a layer before it (an engine cell fed by steel and iron smelters; not an
 * advanced-circuit block, whose plastic comes from oil).
 */
function materialLayers(diff: DesignDiff, materials: Record<string, boolean>): Record<string, ProductionLayer> {
  const layers: Record<string, ProductionLayer> = {}
  const index: Record<string, number> = {}
  for (let i = 0; i < PRODUCTION_LAYERS.length; i++) index[PRODUCTION_LAYERS[i]] = i
  // Only production providers count: power and the mall are goals of their own, built before (power) or beside them.
  for (const n of diff.missing) if (n.kind !== "labs" && nodeServes(n) !== "power" && nodeServes(n) !== "mall") layers[n.role] = productionLayer(n)
  const cut = index["materials"]
  let moved = true
  while (moved) {
    moved = false
    for (const n of diff.missing) {
      if (layers[n.role] === undefined || !materials[n.item] || index[layers[n.role]] <= cut) continue
      let early = true
      for (const e of diff.missingEdges) if (e.to === n.role && layers[e.from] !== undefined && index[layers[e.from]] >= cut) early = false
      if (!early) continue
      layers[n.role] = "materials"
      moved = true
    }
  }
  return layers
}

export function goalsFrom(diff: DesignDiff, researched: Record<string, boolean>, waitsOnTrigger?: (this: void, tech: string) => boolean, splitProduction = false, materials: Record<string, boolean> = {}, coPlan: Record<string, string> = {}): GoalSpec[] {
  const goals: GoalSpec[] = []
  const pulledFrom: Record<string, boolean> = {}
  const byKind: Record<string, GoalSpec> = {}
  const goalOf: Record<string, GoalSpec> = {}
  const keys: string[] = []
  // `late`: "" (buildable now), "~research" (B267: waits on a technology the labs can research) or "~trigger" (M7c).
  const get = (kind: GoalKind, cluster = 1, late = "", layer: ProductionLayer = "other", stock?: string): GoalSpec => {
    const suffix = splitProduction && kind === "production" ? (stock !== undefined ? `@stock:${stock}` : `@${layer}`) : ""
    const key = (kind === "production" || kind === "labs" ? `${kind}#${cluster}` : kind) + suffix + late
    let gs = byKind[key]
    if (gs === undefined) {
      gs = { kind, nodes: [], edges: [], techs: [], key }
      if (kind === "production" || kind === "labs") gs.cluster = cluster
      if (splitProduction && kind === "production") gs.phase = (stock !== undefined ? `stock:${stock}` : layer) + late
      byKind[key] = gs
      keys.push(key)
    }
    return gs
  }
  const layers = materialLayers(diff, materials)
  const generated: Record<string, boolean> = {}
  for (const item of diff.buildStock ?? []) generated[item] = true
  for (const n of diff.missing) {
    const serves = nodeServes(n)
    const kind: GoalKind = n.kind === "labs" ? "labs" : serves === "power" ? "power" : serves === "mall" ? "mall" : "production"
    // M7c: a node needing a technology that a trigger blocks (`oil-processing` fires when crude is first mined, and
    // `plastics`, `advanced-circuit`... come after it) goes in a later goal of its kind, so the rest (the pumpjack field
    // that fires the trigger) is built first instead of the whole goal waiting for a research no lab can do.
    let late = ""
    // Only goals that wait for their technologies (production, mall): labs and power never did.
    // B267 (`acc1` seed 44444, min 220-322): any unresearched technology, not only a trigger's. The replacement copper
    // smelter of the red chain sat in the goal of the plastics/advanced-circuit rows and waited with it for research
    // that needed red packs, which needed that copper: science fell to 0 and the run stalled.
    if (waitsOnTrigger !== undefined && (kind === "production" || kind === "mall")) for (const t of n.def.requiresTech) {
      if (researched[t]) continue
      if (waitsOnTrigger(t)) late = "~trigger"
      else if (late === "") late = "~research"
    }
    // B211: a generated stock row and the rows feeding only it plan as their own goal (`get` keys it after every layer).
    const [stock] = string.match(roleFamily(n.role), "stock:([^>]+)$")
    const apart = kind === "production" && stock !== undefined && generated[stock] === true ? stock : undefined
    const gs = get(kind, n.cluster, late, kind === "production" ? (layers[n.role] ?? productionLayer(n)) : "other", apart)
    gs.nodes.push(n)
    goalOf[n.role] = gs
    for (const t of n.def.requiresTech) if (!researched[t] && gs.techs.indexOf(t) < 0) gs.techs.push(t)
  }
  // A missing edge whose endpoints are both built already still needs a route; create its production goal before the
  // order is fixed (it would otherwise fall outside every goal). B209: in the `restore` layer, first.
  for (const e of diff.missingEdges) if (goalOf[e.from] === undefined && goalOf[e.to] === undefined) get("production", 1, "", "restore")
  // Build order: power, then each cluster's labs and production layers in turn (cluster 1 first), the mall after
  // cluster 1. An edge belongs to the later endpoint's goal in this order: a consumer's input route is planned with
  // the consumer, and a provider feeding a built consumer is planned with the provider.
  let clusters = 1
  for (const k of keys) {
    const [c] = string.match(k, "#(%d+)")
    if (c !== undefined) clusters = math.max(clusters, tonumber(c)!)
  }
  const order = ["power"]
  for (let c = 1; c <= clusters; c++) {
    order.push(`labs#${c}`)
    if (splitProduction) {
      for (const layer of PRODUCTION_LAYERS) order.push(`production#${c}@${layer}`, `production#${c}@${layer}~research`, `production#${c}@${layer}~trigger`)
    } else {
      order.push(`production#${c}`, `production#${c}~research`, `production#${c}~trigger`)
    }
    if (c === 1) order.push("mall")
  }
  order.push("mall~research", "mall~trigger")
  // B211: generated stock goals last, in the order the design met them.
  for (const k of keys) if (string.find(k, "@stock:", 1, true)[0] !== undefined) order.push(k)
  const orderIndex: Record<string, number> = {}
  for (let i = 0; i < order.length; i++) orderIndex[order[i]] = i
  pullProvidersForward(diff, goalOf, orderIndex, order.length, researched, waitsOnTrigger, coPlan, pulledFrom)
  for (const e of diff.missingEdges) {
    const a = goalOf[e.from]
    const b = goalOf[e.to]
    let gs = a ?? b
    if (a !== undefined && b !== undefined) {
      const ai = a.key !== undefined ? (orderIndex[a.key] ?? -1) : -1
      const bi = b.key !== undefined ? (orderIndex[b.key] ?? -1) : -1
      gs = bi > ai ? b : a
    }
    gs ??= get("production", 1, "", "restore")
    gs.edges.push(e)
  }
  // B233: a goal emptied by `pullProvidersForward` plans nothing.
  const live = (gs: GoalSpec): boolean => gs.nodes.length > 0 || gs.edges.length > 0 || pulledFrom[gs.key ?? ""] !== true
  for (const k of order) if (byKind[k] !== undefined && live(byKind[k])) goals.push(byKind[k])
  // A fallback goal created for a fully-built edge and any other key not in the fixed order still belongs at the end.
  for (const k of keys) if (byKind[k] !== undefined && goals.indexOf(byKind[k]) < 0 && live(byKind[k])) goals.push(byKind[k])
  for (const gr of diff.grow) goals.push({ kind: "grow", nodes: [], edges: [], growth: gr, techs: [] })
  for (const gs of goals) {
    // B233: techs follow the nodes moved between goals.
    if (gs.kind === "grow") continue
    const techs: string[] = []
    for (const n of gs.nodes) for (const t of n.def.requiresTech) if (!researched[t] && techs.indexOf(t) < 0) techs.push(t)
    techs.sort()
    gs.techs = techs
  }
  return goals
}

/**
 * B233 (user, in-session 2026-11-25, approving the agent's proposal): an edge belongs to its later endpoint's goal, so a
 * consumer in an earlier goal than its unbuilt provider was built with that input missing, and waited on a goal that may
 * never finish (`design-222`: the robot chain's steel row was built at min 660 with only its fuel; its iron edge sat in
 * the mall goal behind a copper search, and the engine row behind it starved for the rest of the run). Such a provider
 * is pulled into the consumer's goal, transitively, so a chain is planned and built together. A provider that waits on
 * a technology no lab can research yet stays, and the consumer goes to the provider's goal instead: it could not run
 * before that anyway. Labs goals (fed by hand first) and power goals (always first) are left alone.
 *
 * `coPlan` (B233, bug 4 of 2026-11-18): provider role -> consumer role to plan in the consumer's goal although the
 * provider comes first: a built provider relocated because its output lane was sealed, so its new place is chosen
 * together with the route to that consumer instead of being boxed in again (`b231-3333`: the advanced-circuit row was
 * relocated twice at min 525 and 545, each time rebuilt before its consumer and sealed again).
 */
function pullProvidersForward(
  diff: DesignDiff,
  goalOf: Record<string, GoalSpec>,
  orderIndex: Record<string, number>,
  last: number,
  researched: Record<string, boolean>,
  waitsOnTrigger: ((this: void, tech: string) => boolean) | undefined,
  coPlan: Record<string, string>,
  pulledFrom: Record<string, boolean>,
): void {
  const idx = (gs: GoalSpec): number => (gs.key !== undefined ? (orderIndex[gs.key] ?? last) : last)
  const nodeOf: Record<string, DesignNode> = {}
  for (const n of diff.missing) nodeOf[n.role] = n
  const move = (role: string, from: GoalSpec, to: GoalSpec): void => {
    const i = from.nodes.indexOf(nodeOf[role])
    if (i >= 0) from.nodes.splice(i, 1)
    to.nodes.push(nodeOf[role])
    goalOf[role] = to
    if (from.key !== undefined) pulledFrom[from.key] = true
  }
  // B267: a goal that waits on research (its key's `~research`/`~trigger` part): a chain fed from it follows it.
  const gated = (gs: GoalSpec): boolean => gs.key !== undefined && (string.find(gs.key, "~research", 1, true)[0] !== undefined || string.find(gs.key, "~trigger", 1, true)[0] !== undefined)
  const blocked = (role: string): boolean => {
    // B267: a provider waiting on any research stays in its later goal; its consumer follows it (it could not run before).
    for (const t of nodeOf[role].def.requiresTech) if (!researched[t] && waitsOnTrigger !== undefined) return true
    return false
  }
  // A node that went to a later goal (its provider waits on a trigger technology, or it is a relocated provider pinned
  // to its consumer) only ever moves later again; any other node only moves earlier. Pulling a pushed node back is what
  // made the first version oscillate (review, 2026-11-25).
  const pinned: Record<string, boolean> = {}
  for (const from in coPlan) if (nodeOf[from] !== undefined) pinned[from] = true
  let guard = 4 * diff.missing.length + 4
  let changed = true
  while (changed && guard > 0) {
    guard--
    changed = false
    for (const from in coPlan) {
      const a = goalOf[from]
      const b = goalOf[coPlan[from]]
      if (a === undefined || b === undefined || a === b || nodeOf[from] === undefined) continue
      // B267 (Codex review): a provider buildable now never follows its consumer into a goal that waits on research (a
      // relocated red-chain smelter pinned to an unresearched row would wait for research that needs its own output).
      if (idx(a) < idx(b) && !blocked(from) && nodeOf[coPlan[from]] !== undefined && blocked(coPlan[from])) continue
      // The pinned provider joins its consumer's goal wherever that goal went; an earlier consumer follows it instead.
      if (idx(a) < idx(b)) move(from, a, b)
      else {
        move(coPlan[from], b, a)
        pinned[coPlan[from]] = true
      }
      changed = true
    }
    for (const e of diff.missingEdges) {
      const a = goalOf[e.from]
      const b = goalOf[e.to]
      if (a === undefined || b === undefined || a === b) continue
      if (a.kind === "power" || b.kind === "power" || a.kind === "labs" || b.kind === "labs") continue
      // B267 (Codex review): a consumer in a later goal than its research-gated provider would start without it (the
      // provider's goal waits) and finish with that input route dropped. It follows the provider instead.
      if (idx(a) < idx(b)) {
        // Codex review: a `coPlan`-pinned consumer follows too (left in its buildable goal, it started without its input).
        if (!gated(a) || gated(b)) continue
        move(e.to, b, a)
        pinned[e.to] = true
        changed = true
        continue
      }
      if (idx(a) === idx(b)) continue
      if (pinned[e.from] === true || blocked(e.from)) {
        move(e.to, b, a)
        pinned[e.to] = true
      } else move(e.from, a, b)
      changed = true
    }
  }
}
