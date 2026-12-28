import { isBelt, isDirected, isLine, isPipe, isPlain, LINE_PIECES } from "../src/world/line-pieces"
import { eq, run, test } from "./harness"

const which = (f: (this: void, t: string | undefined) => boolean): string => LINE_PIECES.filter((t) => f(t)).join(" ")

test("B573: belts and pipes are both line pieces; they differ in what they join and which way they face", () => {
  eq(which(isLine), "transport-belt underground-belt splitter pipe pipe-to-ground pump")
  eq(which(isBelt), "transport-belt underground-belt splitter")
  eq(which(isPipe), "pipe pipe-to-ground pump")
  eq(which(isDirected), "transport-belt underground-belt splitter pipe-to-ground pump", "a plain pipe has no direction")
  eq(which(isPlain), "transport-belt pipe", "the others pair or join lines")
  eq(`${isBelt("loader")} ${isLine("inserter")} ${isLine(undefined)}`, "true false false")
})

run("line-pieces")
