-- The standard recorder: a mod of its own that soak.py adds to every game (`[run] recorder = false` leaves it out), so a
-- debug probe (--helper-lua) can never replace its handlers. Every 10 game-minutes it appends one JSON line per faction to
-- script-output/rival-engineers/record/<faction>.jsonl. It only reads the game. Counts are totals since the game began.
-- soak.py checks SECTIONS in the first records and stops a game whose recorder is silent or incomplete;
-- results.py loads the lines into the results database. A new section needs a line in both SECTIONS and results.py.
local PERIOD = 36000
local SECTIONS = { "items", "fluids", "built", "robots", "machines", "power", "crew", "goals", "deaths" }
local IFACE = "rival-engineers"

local function add(t, k, n) t[k] = (t[k] or 0) + (n or 1) end
local function mine(name) return string.sub(name, 1, 6) == "rival-" end
-- Filled in field by field: a save may come from an older version of this file.
local function counts(force)
  storage.rec = storage.rec or {}
  local c = storage.rec[force] or {}
  storage.rec[force] = c
  for _, k in ipairs({ "robotBuilt", "personalBuilt", "crewBuilt", "deaths" }) do c[k] = c[k] or {} end
  c.robotMined = c.robotMined or 0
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

on(defines.events.on_robot_built_entity, function(e)
  if e.robot.valid and e.entity.valid and mine(e.robot.force.name) then
    local c = counts(e.robot.force.name)
    add(personal(e.robot) and c.personalBuilt or c.robotBuilt, e.entity.name)
  end
end)
-- The crew places by script (a revived ghost or a new entity), which the game's own build statistics leave out.
on({ defines.events.script_raised_revive, defines.events.script_raised_built }, function(e)
  if e.entity.valid and mine(e.entity.force.name) then add(counts(e.entity.force.name).crewBuilt, e.entity.name) end
end)
on(defines.events.on_robot_mined_entity, function(e)
  if e.robot.valid and mine(e.robot.force.name) then
    local c = counts(e.robot.force.name)
    c.robotMined = c.robotMined + 1
  end
end)
on(defines.events.on_entity_died, function(e)
  if e.entity.valid and mine(e.entity.force.name) then add(counts(e.entity.force.name).deaths, e.entity.name) end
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

function read.robots(force)
  local c = counts(force.name)
  local r = { robotBuilt = c.robotBuilt, personalBuilt = c.personalBuilt, robotMined = c.robotMined, networks = 0, robots = 0, available = 0, roboports = 0, ghosts = 0 }
  for _, nets in pairs(force.logistic_networks) do
    for _, n in pairs(nets) do
      if not (n.cells[1] and n.cells[1].mobile) then
        r.networks = r.networks + 1
        r.robots = r.robots + n.all_construction_robots
        r.available = r.available + n.available_construction_robots
      end
    end
  end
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

-- Energy in joules by prototype, over all pole networks standing now: { made = .., used = .. }.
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
  return { networks = networks, made = made, used = used }
end

-- What each crew member's time went to so far (the mod's own counters, in ticks) and what it carries out by hand.
function read.crew(force, name)
  local out = {}
  for i, s in pairs(remote.call(IFACE, "faction_stats", name).crew) do out[i] = s end
  if next(out) == nil then error("no crew stats") end
  return out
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
