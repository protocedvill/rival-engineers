import { oreGathers } from "../src/strategy/hand-fed"
import { eq, run, test } from "./harness"

test("B525 (p110rand seed 6752307): while fuel is short, the other ores leave one gather for it", () => {
  eq(oreGathers(4, false, 120), 3, "iron leaves one of four")
  eq(oreGathers(4, true, 120), 4, "coal may take every one")
  eq(oreGathers(4, false, 0), 4, "enough coal: as before")
  eq(oreGathers(4, false, -30), 4, "more than enough")
  eq(oreGathers(1, false, 120), 1, "a lone member still digs what the build needs")
})

run("hand-fed")
