// P131: which builds get a turn, and the parts a turn makes first.
import { addJob, claim, newBoard } from "../src/jobs/board"
import { NeglectState, partsWanted, trackNeglected } from "../src/jobs/neglected"
import { eq, run, test } from "./harness"

const MIN = 3600
interface Build { id: string; status: string; jobs: number[]; restores?: boolean; kind?: string; workedTick?: number }

function setup(): { faction: NeglectState; build: (this: void, id: string, n: number, extra?: Partial<Build>) => Build } {
  const faction: NeglectState = { board: newBoard() }
  return {
    faction,
    build: (id, n, extra) => {
      const jobs: number[] = []
      for (let i = 0; i < n; i++) jobs.push(addJob(faction.board, { kind: "place", pos: { x: 0, y: 0 }, payload: undefined }, 0).id)
      return { id, status: "building", jobs, ...extra }
    },
  }
}
const look = (faction: NeglectState, goals: Build[], tick: number, wait = 30 * MIN): string => {
  trackNeglected(goals, faction, wait, tick, (g) => g.jobs)
  return (faction.neglected ?? []).map((n) => `${n.goal}${n.busy === true ? "*" : ""}`).join(",")
}

test("P131: a build is neglected 30 min after its last finished job, the longest neglected first", () => {
  const { faction, build } = setup()
  const a = build("g1", 3)
  const b = build("g2", 3)
  eq(look(faction, [a, b], 0), "", "the clock starts at the first look")
  faction.board.jobs[a.jobs[0]].status = "done"
  faction.board.jobs[a.jobs[0]].finishedTick = 10 * MIN
  eq(look(faction, [a, b], 29 * MIN), "")
  eq(look(faction, [a, b], 30 * MIN), "g2")
  eq(look(faction, [a, b], 40 * MIN), "g2,g1")
  eq(faction.neglected![1].jobs.length, 2, "its open jobs only")
  eq(look(faction, [a, b], 40 * MIN, 0), "", "0 = never")
})

test("P131: a claim keeps the build listed as busy, a finished turn or nothing to do restarts its clock", () => {
  const { faction, build } = setup()
  const a = build("g1", 2)
  look(faction, [a], 0)
  claim(faction.board, [a.jobs[0]], 7, 31 * MIN)
  eq(look(faction, [a], 31 * MIN), "g1*", "a claim that is dropped again has not worked on it")
  faction.turnEnded = { g1: 35 * MIN }
  eq(look(faction, [a], 36 * MIN), "")
  eq(faction.turnEnded === undefined, true, "kept in the build")
  eq(look(faction, [a], 65 * MIN), "g1*")
  for (const id of a.jobs) faction.board.jobs[id].status = "failed"
  eq(look(faction, [a], 66 * MIN), "", "no open job: nobody could work on it")
  const again = addJob(faction.board, { kind: "place", pos: { x: 0, y: 0 }, payload: undefined }, 67 * MIN).id
  a.jobs.push(again)
  eq(look(faction, [a], 95 * MIN), "")
  eq(look(faction, [a], 96 * MIN), "g1")
})

test("P131: the jobs of a repair are listed to go first; a build that is not open is left out", () => {
  const { faction, build } = setup()
  const goals = [build("g1", 1), build("g2", 2, { restores: true }), build("g3", 1, { status: "done" }), build("g4", 1, { kind: "repair" })]
  look(faction, goals, 0)
  eq(look(faction, goals, 30 * MIN), "g1,g2,g4")
  eq((faction.repairJobs ?? []).join(","), [...goals[1].jobs, ...goals[3].jobs].join(","), "one that restores a supply, and one that mends a line")
})

test("P131: the parts wanted are what the jobs lack together, and what the crafts for them lack", () => {
  const belt = { materials: [{ item: "transport-belt", count: 1 }] }
  const crafts = [
    { makes: "iron-gear-wheel", materials: [{ item: "iron-plate", count: 2 }] },
    { makes: "transport-belt", materials: [{ item: "iron-gear-wheel", count: 1 }, { item: "iron-plate", count: 1 }] },
    { makes: "pipe", materials: [{ item: "iron-plate", count: 1 }] },
  ]
  const names = (w: Record<string, boolean>): string => Object.keys(w).sort().join(",")
  eq(names(partsWanted([belt, belt], { "transport-belt": 2 }, crafts)), "", "enough for both")
  eq(names(partsWanted([belt, belt], { "transport-belt": 1, "iron-gear-wheel": 5, "iron-plate": 5 }, crafts)), "transport-belt", "one short: the belts, their parts are there")
  eq(names(partsWanted([belt], { "iron-plate": 1 }, crafts)), "iron-gear-wheel,iron-plate,transport-belt")
})

run("neglected")
