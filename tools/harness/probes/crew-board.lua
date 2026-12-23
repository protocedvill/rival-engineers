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
    if dry >= 4 then
      local ok, err = pcall(remote.call, "rival-engineers", "design_debug", (string.gsub(force.name, "^rival%-", "")), string.format("dump:rival-engineers/designs/%s-t%d.lua", force.name, e.tick))
      log(string.format("[probe-design] tick=%d faction=%s dry furnaces=%d dump=%s", e.tick, force.name, dry, ok and (err and "written" or "no design") or tostring(err)))
    end
  end
end)

-- Every 10 game-minutes from 5 h: the pending goal specs and what the goal selection holds them against, for modules
-- that never grow to their planned size (blue-science rows, B465).
script.on_nth_tick(36000, function(e)
  if e.tick < 1080000 then return end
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
