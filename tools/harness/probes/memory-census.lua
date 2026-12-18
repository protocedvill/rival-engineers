-- Debug probe (soak.py --helper-lua tools/harness/probes/memory-census.lua): every 30 game-minutes, what holds memory.
-- Engine side: generated chunks per surface and entities by type and by force (Factorio keeps every generated chunk and
-- its trees, rocks and ore loaded for good). Mod side: remote `memory_census` sizes the mod's saved state by part and
-- reads its Lua heap. The harness samples the process's RSS beside the log (rss.csv) to line them up.
local TYPES = { "tree", "simple-entity", "resource", "cliff", "fish", "unit-spawner", "turret", "unit", "item-entity",
  "corpse", "character-corpse", "entity-ghost", "tile-ghost", "transport-belt", "underground-belt", "splitter", "pipe",
  "pipe-to-ground", "inserter", "electric-pole", "assembling-machine", "furnace", "mining-drill", "container",
  "character", "car", "construction-robot", "logistic-robot", "radar" }

local function census_engine()
  local out = {}
  for _, surface in pairs(game.surfaces) do
    local chunks = 0
    for chunk in surface.get_chunks() do
      if surface.is_chunk_generated(chunk) then chunks = chunks + 1 end
    end
    local types = {}
    for _, t in ipairs(TYPES) do
      local n = surface.count_entities_filtered({ type = t })
      if n > 0 then types[t] = n end
    end
    local forces = {}
    for _, f in pairs(game.forces) do
      local n = surface.count_entities_filtered({ force = f })
      if n > 0 then forces[f.name] = n end
    end
    out[surface.name] = { chunks = chunks, entities = surface.count_entities_filtered({}), types = types, forces = forces }
  end
  local ok, objects = pcall(function() return #rendering.get_all_objects() end)
  return { surfaces = out, render_objects = ok and objects or tostring(objects) }
end

local function census()
  local engine = census_engine()
  log("[probe-memory-engine] tick=" .. game.tick .. " " .. serpent.line(engine))
  local ok, mod = pcall(remote.call, "rival-engineers", "memory_census", 6, 6)
  log("[probe-memory-mod] tick=" .. game.tick .. " " .. (ok and serpent.line(mod) or tostring(mod)))
  -- Which field of the planner's state holds it (remote memory_drill, de31a87+; an older build logs an error).
  local dok, drill = pcall(remote.call, "rival-engineers", "memory_drill", "planner", 7, 4)
  log("[probe-memory-drill] tick=" .. game.tick .. " " .. (dok and serpent.line(drill) or tostring(drill)))
end

script.on_nth_tick(108000, function(e)
  if e.tick % 108000 ~= 0 then return end
  census()
end)
