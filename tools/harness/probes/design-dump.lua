-- Debug probe (soak.py --helper-lua tools/harness/probes/design-dump.lua): once the faction has designed (every
-- 5 game-minutes from 3 game-minutes on), write faction 1's latest design context and target to
-- script-output/design-dump-<tick>.lua for `mod/unit/design-replay.test.ts` (B198 `dump:`), and log where.
script.on_nth_tick(18000, function(e)
  if e.tick % 18000 ~= 0 then return end
  local file = "design-dump-" .. e.tick .. ".lua"
  local ok, d = pcall(remote.call, "rival-engineers", "design_debug", "1", "dump:" .. file)
  log("[probe-design-dump] tick=" .. e.tick .. " " .. (ok and serpent.line(d) or tostring(d)))
end)

-- Every 3 game-minutes: the goals that hold a role containing PROBE_FILTER ("burner"), and the active goals.
script.on_nth_tick(10800, function(e)
  local ok, d = pcall(remote.call, "rival-engineers", "design_debug", "1", "burner")
  if not ok or d == nil then return end
  for i, g in ipairs(d.goals or {}) do
    if #g.nodes > 0 or #g.edges > 0 then
      log("[probe-design-goal] tick=" .. e.tick .. " #" .. i .. " kind=" .. tostring(g.kind) .. " " .. serpent.line(g.nodes) .. " " .. serpent.line(g.edges))
    end
  end
end)
