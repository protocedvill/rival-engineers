-- Debug probe (soak.py --helper-lua tools/harness/probes/mine-belts.lua, with MINE_BOX below): 10 game-seconds after
-- the run (re)starts, logs every mining drill in the box (status, drop position, the belt under its drop position) and
-- every belt (position, direction, items on each lane) as "[probe-mine]" lines. Diagnoses a mine whose drills report
-- "blocked" while its output belt leaves empty (b330 seed 3333, n151).
local MINE_BOX = { { 470, -268 }, { 515, -238 } }
local status_name = {}
for k, v in pairs(defines.entity_status) do status_name[v] = k end
script.on_nth_tick(600, function(e)
  if storage.probe_mine_done then return end
  storage.probe_mine_done = true
  for _, s in pairs(game.surfaces) do
    for _, d in pairs(s.find_entities_filtered({ type = "mining-drill", area = MINE_BOX })) do
      local dp = d.drop_position
      local under = s.find_entities_filtered({ position = dp, limit = 3 })
      local names = {}
      for _, u in pairs(under) do names[#names + 1] = u.name .. "@" .. u.position.x .. "," .. u.position.y .. "/" .. u.direction end
      log(string.format("[probe-mine] %s drill %s at %g,%g dir %d status %s drop %g,%g -> %s", s.name, d.name, d.position.x, d.position.y,
        d.direction, status_name[d.status] or tostring(d.status), dp.x, dp.y, table.concat(names, " ")))
    end
    for _, b in pairs(s.find_entities_filtered({ type = { "transport-belt", "underground-belt", "splitter" }, area = MINE_BOX })) do
      local n1 = b.get_transport_line(1).get_item_count()
      local n2 = b.get_transport_line(2).get_item_count()
      log(string.format("[probe-mine] %s %s at %g,%g dir %d force %s items %d/%d", s.name, b.name, b.position.x, b.position.y, b.direction, b.force.name, n1, n2))
    end
    for _, o in pairs(s.find_entities_filtered({ area = MINE_BOX, type = { "entity-ghost", "tree", "simple-entity", "cliff" } })) do
      log(string.format("[probe-mine] %s other %s at %g,%g", s.name, o.name, o.position.x, o.position.y))
    end
  end
end)
