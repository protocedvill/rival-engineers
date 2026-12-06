-- Debug probe (soak.py --helper-lua tools/harness/probes/fluid-line.lua, with FLUID_BOX below): 10 game-seconds after
-- the run (re)starts, logs a summary of every pipe, pipe-to-ground, pump and pumpjack in the box: per fluid the count
-- of pipes holding it, empty pipes, each pump's status and fluid, and each fluid segment's (`fluid_segment_id`) pipe
-- count and contents as "[probe-fluid]" lines. Diagnoses a crude line that carries nothing (d93f seed 44444, 10.3 h).
local FLUID_BOX = { { 330, -745 }, { 430, -50 } }
local status_name = {}
for k, v in pairs(defines.entity_status) do status_name[v] = k end
script.on_nth_tick(600, function()
  if storage.probe_fluid_done then return end
  storage.probe_fluid_done = true
  for _, s in pairs(game.surfaces) do
    local by, segs, empty = {}, {}, 0
    for _, p in pairs(s.find_entities_filtered({ type = { "pipe", "pipe-to-ground" }, area = FLUID_BOX })) do
      local c = p.get_fluid_contents()
      local any = false
      for name, amount in pairs(c) do
        by[name] = (by[name] or 0) + 1
        any = true
      end
      if not any then empty = empty + 1 end
      local id = p.fluidbox.get_fluid_segment_id(1)
      if id then
        local seg = segs[id]
        if not seg then
          seg = { n = 0, x0 = p.position.x, y0 = p.position.y, x1 = p.position.x, y1 = p.position.y, fluid = "" }
          segs[id] = seg
        end
        seg.n = seg.n + 1
        seg.x0 = math.min(seg.x0, p.position.x); seg.y0 = math.min(seg.y0, p.position.y)
        seg.x1 = math.max(seg.x1, p.position.x); seg.y1 = math.max(seg.y1, p.position.y)
        for name, amount in pairs(c) do seg.fluid = name .. "=" .. string.format("%.0f", amount) end
      end
    end
    for name, n in pairs(by) do log(string.format("[probe-fluid] %s pipes with %s: %d", s.name, name, n)) end
    log(string.format("[probe-fluid] %s empty pipes: %d", s.name, empty))
    for id, seg in pairs(segs) do
      if seg.n >= 5 then
        log(string.format("[probe-fluid] %s segment %d: %d pipes, box %g,%g..%g,%g, last %s", s.name, id, seg.n, seg.x0, seg.y0, seg.x1, seg.y1, seg.fluid))
      end
    end
    for _, p in pairs(s.find_entities_filtered({ type = { "pump", "mining-drill", "offshore-pump" }, area = FLUID_BOX })) do
      if p.type ~= "mining-drill" or p.name == "pumpjack" then
        local c = p.fluidbox[1]
        log(string.format("[probe-fluid] %s %s at %g,%g dir %d status %s fluid %s %s", s.name, p.name, p.position.x, p.position.y, p.direction,
          status_name[p.status] or tostring(p.status), c and c.name or "-", c and string.format("%.0f", c.amount) or ""))
      end
    end
  end
end)
