-- The standard recorder: a mod of its own that soak.py adds to every game (`[run] recorder = false` leaves it out), so a
-- debug probe (--helper-lua) can never replace its handlers. Every 10 game-minutes it appends one JSON line per faction to
-- script-output/rival-engineers/record/<faction>.jsonl. It only reads the game. Counts are totals since the game began.
-- soak.py checks SECTIONS in the first records and stops a game whose recorder is silent or incomplete;
-- results.py loads the lines into the results database. A new section needs a line in both SECTIONS and results.py.
local PERIOD = 36000
local SECTIONS = { "items", "fluids", "built", "robots", "machines", "power", "crew", "goals", "deaths", "time", "removed", "travel" }
local SAMPLE = 20 -- ticks between two looks at what each crew member does
local ROBOT_SAMPLE = 60 -- ticks between two looks at how many robots are out: a job takes seconds, a record is 10 minutes
local IFACE = "rival-engineers"

local function add(t, k, n) t[k] = (t[k] or 0) + (n or 1) end
local function mine(name) return string.sub(name, 1, 6) == "rival-" end
-- Filled in field by field: a save may come from an older version of this file.
local function counts(force)
  storage.rec = storage.rec or {}
  local c = storage.rec[force] or {}
  storage.rec[force] = c
  for _, k in ipairs({ "robotBuilt", "personalBuilt", "crewBuilt", "deaths", "deconstructed", "replaced", "time", "travel" }) do c[k] = c[k] or {} end
  c.robotMined = c.robotMined or 0
  c.robotTicks, c.robotBusyTicks = c.robotTicks or 0, c.robotBusyTicks or 0
  return c
end

-- An error in a handler would end the game: it is kept and written with the next record instead.
local function on(events, fn)
  script.on_event(events, function(e)
    local ok, err = pcall(fn, e)
    if not ok then storage.event_error = tostring(err) end
  end)
end

-- A robot of a character's own roboport belongs to a network whose cell is mobile.
local function personal(robot)
  local net = robot.logistic_network
  if net == nil then return false end
  for _, cell in pairs(net.cells) do if not cell.mobile then return false end end
  return true
end

-- Remembers a placed structure, to count it when it goes: the crew's own mining raises no event a mod could listen to.
local function watch(e)
  if e.type == "car" or e.type == "entity-ghost" then return end -- the crew picks its car up after each drive
  storage.placed = storage.placed or {}
  storage.placed[script.register_on_object_destroyed(e)] = { name = e.name, type = e.type, unit = e.unit_number, at = e.position, surface = e.surface.index, force = e.force.name }
end
on(defines.events.on_object_destroyed, function(e)
  local p = storage.placed and storage.placed[e.registration_number]
  if p == nil then return end
  storage.placed[e.registration_number] = nil
  local died = storage.died and storage.died[p.unit]
  if died then storage.died[p.unit] = nil return end -- in `deaths`
  local s = game.surfaces[p.surface]
  -- One of the same kind in its place: an upgrade, not a removal.
  local follows = s and s.count_entities_filtered({ position = p.at, type = p.type, force = p.force, limit = 1 }) > 0
  add(follows and counts(p.force).replaced or counts(p.force).deconstructed, p.name)
end)

on(defines.events.on_robot_built_entity, function(e)
  if e.robot.valid and e.entity.valid and mine(e.robot.force.name) then
    local c = counts(e.robot.force.name)
    add(personal(e.robot) and c.personalBuilt or c.robotBuilt, e.entity.name)
    watch(e.entity)
  end
end)
-- The crew places by script (a revived ghost or a new entity), which the game's own build statistics leave out.
on({ defines.events.script_raised_revive, defines.events.script_raised_built }, function(e)
  if e.entity.valid and mine(e.entity.force.name) then
    add(counts(e.entity.force.name).crewBuilt, e.entity.name)
    watch(e.entity)
  end
end)
on(defines.events.on_robot_mined_entity, function(e)
  if e.robot.valid and mine(e.robot.force.name) then
    local c = counts(e.robot.force.name)
    c.robotMined = c.robotMined + 1
  end
end)
on(defines.events.on_entity_died, function(e)
  if e.entity.valid and mine(e.entity.force.name) then
    add(counts(e.entity.force.name).deaths, e.entity.name)
    if e.entity.unit_number and e.entity.type ~= "character" then
      storage.died = storage.died or {}
      storage.died[e.entity.unit_number] = true
    end
  end
end)

-- What each member's body does, in ticks: the mod's own counters know the job (`take` and `place` hold the walk to the
-- chest or the spot), not whether it walks or drives, nor how
-- long hand-crafts run beside other work. A member in a car is not on the surface, so the list outlives the search.
local function craftBlocking(name)
  local sum = 0
  for _, m in pairs(remote.call(IFACE, "faction_stats", name).crew) do sum = sum + ((m.stats.byAction or {}).craft or 0) / 3600 end
  return sum
end
local function sample(e)
  local chars = storage.chars or {}
  storage.chars = chars
  local was = storage.was or {} -- where each member stood at the last look
  storage.was = was
  if e.tick % 600 == 0 then
    for id, c in pairs(chars) do if not c.valid then chars[id], was[id] = nil, nil end end
    for _, force in pairs(game.forces) do
      if mine(force.name) then
        for _, s in pairs(game.surfaces) do
          for _, c in pairs(s.find_entities_filtered({ type = "character", force = force })) do chars[c.unit_number] = c end
        end
      end
    end
  end
  for id, c in pairs(chars) do
    if c.valid then
      local all = counts(c.force.name)
      local t, p, q = all.time, c.position, was[id]
      was[id] = p
      -- A resumed save may have hours behind it that were not sampled.
      if all.craftBefore == nil then all.craftBefore = craftBlocking(string.sub(c.force.name, 7)) end
      add(t, "total", SAMPLE)
      -- Told to walk is not walking: count it only if the member got on (a walk covers 3 tiles between two looks).
      local got = q and math.sqrt((p.x - q.x) ^ 2 + (p.y - q.y) ^ 2) or 0
      local moved = got > 0.3
      if got > 100 then moved, got = false, 0 end -- a teleport
      if moved then add(all.travel, c.vehicle ~= nil and "tilesDriven" or "tilesWalked", got) end
      if c.vehicle ~= nil then add(t, "car", SAMPLE)
      elseif moved then add(t, "walking", SAMPLE)
      elseif c.walking_state.walking then add(t, "walkingOnTheSpot", SAMPLE)
      elseif c.mining_state.mining then add(t, "mining", SAMPLE) end
      if c.crafting_queue_size > 0 then add(t, "crafting", SAMPLE) end
    end
  end
end
-- Every path the game found for a walk or a detour: how long they are. The event does not say whose: the member who
-- stands nearest to its start.
on(defines.events.on_script_path_request_finished, function(e)
  if e.path == nil or #e.path < 2 then return end
  local tiles, a = 0, e.path[1].position
  local best, owner = 100, nil
  for _, c in pairs(storage.chars or {}) do
    if c.valid then
      local d = math.abs(c.position.x - a.x) + math.abs(c.position.y - a.y)
      if d < best then best, owner = d, c.force.name end
    end
  end
  if owner == nil then return end
  for i = 2, #e.path do
    local b = e.path[i].position
    tiles = tiles + math.sqrt((b.x - a.x) ^ 2 + (b.y - a.y) ^ 2)
    a = b
  end
  local t = counts(owner).travel
  add(t, "paths")
  add(t, "pathTiles", tiles)
end)
script.on_nth_tick(SAMPLE, function(e)
  local ok, err = pcall(sample, e)
  if not ok then storage.event_error = tostring(err) end
end)

local status = {}
for k, v in pairs(defines.entity_status) do status[v] = k end

-- [made, used] per name, all surfaces.
local function flows(force, getter)
  local out = {}
  for _, s in pairs(game.surfaces) do
    local st = force[getter](s)
    for n, v in pairs(st.input_counts) do out[n] = out[n] or { 0, 0 }; out[n][1] = out[n][1] + v end
    for n, v in pairs(st.output_counts) do out[n] = out[n] or { 0, 0 }; out[n][2] = out[n][2] + v end
  end
  return out
end

local read = {}
function read.items(force) return flows(force, "get_item_production_statistics") end
function read.fluids(force) return flows(force, "get_fluid_production_statistics") end
function read.built(force) return counts(force.name).crewBuilt end
function read.deaths(force) return counts(force.name).deaths end

-- Networks, their construction robots and those free for a job (one flying home or charging is not), without the crew's own roboports.
local function robots(force)
  local nets, all, free = 0, 0, 0
  for _, list in pairs(force.logistic_networks) do
    for _, n in pairs(list) do
      if not (n.cells[1] and n.cells[1].mobile) then
        nets, all, free = nets + 1, all + n.all_construction_robots, free + n.available_construction_robots
      end
    end
  end
  return nets, all, free
end
script.on_nth_tick(ROBOT_SAMPLE, function()
  local ok, err = pcall(function()
    for _, force in pairs(game.forces) do
      if mine(force.name) then
        local _, all, free = robots(force)
        local c = counts(force.name)
        c.robotTicks = c.robotTicks + all * ROBOT_SAMPLE
        c.robotBusyTicks = c.robotBusyTicks + (all - free) * ROBOT_SAMPLE
      end
    end
  end)
  if not ok then storage.event_error = tostring(err) end
end)

function read.robots(force)
  local c = counts(force.name)
  local r = { robotBuilt = c.robotBuilt, personalBuilt = c.personalBuilt, robotMined = c.robotMined, robotTicks = c.robotTicks, robotBusyTicks = c.robotBusyTicks, roboports = 0, ghosts = 0 }
  r.networks, r.robots, r.available = robots(force)
  for _, s in pairs(game.surfaces) do
    r.roboports = r.roboports + s.count_entities_filtered({ force = force, type = "roboport" })
    r.ghosts = r.ghosts + s.count_entities_filtered({ force = force, type = "entity-ghost" })
  end
  return r
end

-- Machines by what they make and their status: machines["iron-plate"]["working"] = 24.
function read.machines(force)
  local out = {}
  for _, s in pairs(game.surfaces) do
    for _, m in pairs(s.find_entities_filtered({ force = force, type = { "assembling-machine", "furnace", "mining-drill", "lab", "boiler", "generator" } })) do
      local what = m.name
      if m.type == "assembling-machine" or m.type == "furnace" then
        local r = m.get_recipe()
        if r ~= nil then what = r.name
        elseif m.type == "furnace" and m.previous_recipe ~= nil then
          local p = m.previous_recipe.name
          what = type(p) == "string" and p or p.name
        end
      elseif m.type == "mining-drill" and m.mining_target ~= nil then what = "mine:" .. m.mining_target.name end
      out[what] = out[what] or {}
      add(out[what], status[m.status or -1] or "none")
    end
  end
  return out
end

-- Energy in joules by prototype, over all pole networks standing now: { made = .., used = .. }; `capacity`: what the
-- steam engines and other generators could make, in watts (solar panels and accumulators left out: they follow the sun).
function read.power(force)
  local seen, made, used, networks = {}, {}, {}, 0
  for _, s in pairs(game.surfaces) do
    for _, p in pairs(s.find_entities_filtered({ force = force, type = "electric-pole" })) do
      local id = p.electric_network_id
      if id ~= nil and not seen[id] then
        seen[id] = true
        networks = networks + 1
        local st = p.electric_network_statistics
        for n, v in pairs(st.input_counts) do add(used, n, v) end
        for n, v in pairs(st.output_counts) do add(made, n, v) end
      end
    end
  end
  local capacity = 0
  for _, s in pairs(game.surfaces) do
    for _, g in pairs(s.find_entities_filtered({ force = force, type = "generator" })) do capacity = capacity + g.prototype.get_max_energy_production(g.quality) * 60 end
  end
  return { networks = networks, made = made, used = used, capacity = capacity }
end

-- What each crew member's time went to so far (the mod's own counters, in ticks) and what it carries out by hand.
function read.crew(force, name)
  local out = {}
  for i, s in pairs(remote.call(IFACE, "faction_stats", name).crew) do out[i] = s end
  if next(out) == nil then error("no crew stats") end
  return out
end

-- In crew-minutes. Crafting is blocking while the member's own action is to craft (it waits for it), else background.
function read.time(force, name)
  local out, blocking = {}, craftBlocking(name) - (counts(force.name).craftBefore or 0)
  for k, v in pairs(counts(force.name).time) do out[k] = v / 3600 end
  out.craftBlocking = blocking
  out.craftBackground = math.max(0, (out.crafting or 0) - blocking)
  return out
end

function read.travel(force) return counts(force.name).travel end

function read.removed(force)
  local c = counts(force.name)
  return { deconstructed = c.deconstructed, replaced = c.replaced }
end

function read.goals(_, name)
  local snap = remote.call(IFACE, "goal_selection_snapshot", name)
  if snap == nil then return { none = true } end
  local specs = {}
  for i, sp in ipairs(snap.specs) do
    specs[i] = { kind = sp.kind, role = sp.growth and sp.growth.role or sp.roles and sp.roles[1], held = sp.heldBy, robots = sp.buildsRobots, restores = sp.restoresSupply, limits = sp.limits, waits = sp.waitsFor }
  end
  return { stage = snap.stage, active = snap.state.active, stalled = snap.state.stalled, planning = snap.state.planning, growsStarved = snap.state.growsStarved, specs = specs }
end

local function record(e)
  if not remote.interfaces[IFACE] then return end
  for _, force in pairs(game.forces) do
    if mine(force.name) then
      local name = string.sub(force.name, 7)
      local line, errors = { v = 1, tick = e.tick, faction = name }, {}
      for _, sec in ipairs(SECTIONS) do
        local ok, res = pcall(read[sec], force, name)
        if ok then line[sec] = res else errors[sec] = tostring(res) end
      end
      errors.events = storage.event_error
      if next(errors) ~= nil then line.errors = errors end
      helpers.write_file("rival-engineers/record/" .. name .. ".jsonl", helpers.table_to_json(line) .. "\n", true)
      storage.event_error = nil
      log(string.format("[record] tick=%d faction=%s errors=%s", e.tick, name, next(errors) and serpent.line(errors) or "none"))
    end
  end
end
script.on_nth_tick(PERIOD, function(e) if e.tick > 0 then record(e) end end)
