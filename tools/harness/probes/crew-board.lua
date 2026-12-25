-- Debug probe (soak.py --helper-lua tools/harness/probes/crew-board.lua), for B418: every 5 game-minutes what each crew
-- member does and carries (remote crew_debug) and the job board by group (remote board_summary, the 12 largest groups).
-- One file, because soak.py takes one probe. `memory-census.lua` is not included.
script.on_nth_tick(18000, function(e)
  local ok, crew = pcall(remote.call, "rival-engineers", "crew_debug")
  if ok then
    for _, m in pairs(crew) do log(string.format("[probe-crew] tick=%d %s", e.tick, string.sub(serpent.line(m), 1, 1500))) end
  else
    log("[probe-crew] " .. tostring(crew))
  end
  local bok, boards = pcall(remote.call, "rival-engineers", "board_summary")
  if not bok then
    log("[probe-board] " .. tostring(boards))
    return
  end
  for name, s in pairs(boards) do
    log(string.format("[probe-board] tick=%d faction=%s crew=%d active=%d", e.tick, name, s.crew, s.active))
    local names = {}
    for k in pairs(s.groups) do names[#names + 1] = k end
    table.sort(names, function(a, b)
      if s.groups[a].jobs ~= s.groups[b].jobs then return s.groups[a].jobs > s.groups[b].jobs end
      return a < b
    end)
    for i = 1, math.min(12, #names) do
      local g = s.groups[names[i]]
      log(string.format("[probe-board] tick=%d   %-50s jobs=%d claimed=%d deps=%d backoff=%d ready=%d stocked=%d prio=%d maxAge=%d need=%s",
        e.tick, names[i], g.jobs, g.claimed, g.deps, g.backoff, g.ready, g.readyStocked, g.priority, g.maxAge, serpent.line(g.need)))
    end
  end
end)

-- B443: a smelter that lost its fuel link keeps consumers but is never asked fuel for. While furnaces of a faction stand
-- without fuel, write the design state every game-hour (T1 replays it: mod/unit/design-capture.ts).
script.on_nth_tick(215999, function(e)
  for _, force in pairs(game.forces) do
    local dry = 0
    for _, s in pairs(game.surfaces) do
      for _, f in pairs(s.find_entities_filtered({ type = "furnace", force = force })) do
        if f.status == defines.entity_status.no_fuel then dry = dry + 1 end
      end
    end
    -- And every fourth hour in any case, to replay why a row was or wasn't asked for (P91, P89).
    if dry >= 4 or math.floor(e.tick / 215999) % 4 == 0 then
      local ok, err = pcall(remote.call, "rival-engineers", "design_debug", (string.gsub(force.name, "^rival%-", "")), string.format("dump:rival-engineers/designs/%s-t%d.lua", force.name, e.tick))
      log(string.format("[probe-design] tick=%d faction=%s dry furnaces=%d dump=%s", e.tick, force.name, dry, ok and (err and "written" or "no design") or tostring(err)))
    end
  end
end)

-- Every 10 game-minutes from 2 h: the pending goal specs and what the goal selection holds them against, for modules
-- that never grow to their planned size (blue-science rows, B465).
script.on_nth_tick(36000, function(e)
  if e.tick < 432000 then return end
  local ok, s = pcall(remote.call, "rival-engineers", "goal_selection_snapshot", "1")
  if not ok or s == nil then log("[probe-goals] " .. tostring(s)) return end
  local st = { active = s.state.active, stalled = s.state.stalled, restoring = s.state.restoring, growsStarved = s.state.growsStarved, planning = s.state.planning }
  log(string.format("[probe-goals] tick=%d state %s", e.tick, string.sub(serpent.line(st, { comment = false }), 1, 420)))
  for i, sp in ipairs(s.specs) do
    local c = {}
    for k, v in pairs(sp) do if k ~= "techs" then c[k] = v end end
    log(string.format("[probe-goals] tick=%d spec %d %s", e.tick, i, string.sub(serpent.line(c, { comment = false }), 1, 420)))
  end
end)

-- Every 10 game-minutes from 5 h: belts whose lanes hold nothing the waiting inserter's machine can take, though both
-- lanes hold items (a lane held by a foreign item, B107/B124): which items, on which lane, where.
local function lanes_held(e)
  if e.tick < 1080000 then return end
  local surface_forces = {}
  for _, f in pairs(game.forces) do if string.sub(f.name, 1, 5) == "rival" then surface_forces[#surface_forces + 1] = f end end
  local wants = {}
  local function wanted(m, item)
    local r = (m.type == "assembling-machine" or m.type == "furnace") and m.get_recipe() or nil
    if r == nil and m.type == "furnace" and m.previous_recipe ~= nil then
      local n = m.previous_recipe.name
      r = prototypes.recipe[type(n) == "string" and n or n.name]
    end
    if r == nil then return nil end
    local key = r.name
    if wants[key] == nil then
      wants[key] = {}
      for _, i in pairs(r.ingredients) do wants[key][i.name] = true end
    end
    return wants[key][item] == true
  end
  local groups, order, lines = {}, {}, 0
  for _, s in pairs(game.surfaces) do
    for _, force in pairs(surface_forces) do
      for _, ins in pairs(s.find_entities_filtered({ type = "inserter", force = force })) do
        local b, m = ins.pickup_target, ins.drop_target
        if ins.status == defines.entity_status.waiting_for_source_items and b ~= nil and m ~= nil and b.type == "transport-belt" then
          local lanes, full, takes = {}, true, false
          for l = 1, 2 do
            local names = {}
            for _, c in pairs(b.get_transport_line(l).get_contents()) do
              names[#names + 1] = c.name .. "x" .. c.count
              if wanted(m, c.name) ~= false then takes = true end
            end
            if #names == 0 then full = false end
            table.sort(names)
            lanes[l] = table.concat(names, "+")
          end
          if full and not takes then
            local r = m.type == "assembling-machine" and m.get_recipe() or nil
            local key = string.format("%s lanes[%s|%s]", r and r.name or m.name, lanes[1], lanes[2])
            if groups[key] == nil then groups[key] = { n = 0, x = b.position.x, y = b.position.y }; order[#order + 1] = key end
            groups[key].n = groups[key].n + 1
          end
        end
      end
    end
  end
  table.sort(order)
  for _, k in ipairs(order) do
    lines = lines + 1
    if lines <= 16 then log(string.format("[probe-lanes] tick=%d %s inserters=%d first belt %.1f,%.1f", e.tick, k, groups[k].n, groups[k].x, groups[k].y)) end
  end
end
script.on_nth_tick(36001, function(e)
  local ok, err = pcall(lanes_held, e)
  if not ok then log("[probe-lanes] error " .. tostring(err)) end
end)

-- Every game-hour, and once at 20 min: what machines made of each build item so far (the force's
-- production statistics; they leave out the crew's own crafts) and what recipes used up, to set against the crew's own crafts (telemetry `craftedBy`): how much
-- of the factory is hand-made (user, 2026-12-24). `tools/harness/hand_share.py` reads it.
local MADE = { "transport-belt", "underground-belt", "splitter", "fast-transport-belt", "fast-underground-belt", "fast-splitter", "inserter", "long-handed-inserter",
  "fast-inserter", "small-electric-pole", "medium-electric-pole", "electric-mining-drill", "assembling-machine-1", "assembling-machine-2", "stone-furnace", "steel-furnace",
  "boiler", "steam-engine", "pipe", "pipe-to-ground", "lab", "solar-panel", "accumulator", "roboport", "construction-robot", "passive-provider-chest", "chemical-plant", "pumpjack",
  "oil-refinery", "iron-gear-wheel", "electronic-circuit", "copper-cable" }
local function log_made(tick)
  for _, force in pairs(game.forces) do
    if string.sub(force.name, 1, 5) == "rival" then
      local out = {}
      for _, item in ipairs(MADE) do
        local made, used = 0, 0
        for _, s in pairs(game.surfaces) do
          local st = force.get_item_production_statistics(s)
          made = made + st.get_input_count(item)
          used = used + st.get_output_count(item)
        end
        if made > 0 then out[#out + 1] = string.format("%s=%d/%d", item, made, used) end
      end
      log(string.format("[probe-made] tick=%d faction=%s %s", tick, force.name, table.concat(out, " ")))
    end
  end
end
script.on_nth_tick(71999, function(e)
  if e.tick % 215997 == 0 or e.tick == 71999 then log_made(e.tick) end
end)
