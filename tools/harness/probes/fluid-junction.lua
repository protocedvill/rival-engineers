-- Debug probe (soak.py --helper-lua tools/harness/probes/fluid-junction.lua, with JUNCTION_BOX below): 10 game-seconds
-- after the run (re)starts, logs every fluid entity in the box: name, position, direction, fluid segment id, contents
-- and how many fluid connections it has, as "[probe-junction]" lines. Finds where a pipeline that carries nothing is
-- cut (d93f seed 44444: the crude trunk full, every consumer's input empty).
local JUNCTION_BOX = { { 400, -195 }, { 420, -168 } }
script.on_nth_tick(600, function()
  if storage.probe_junction_done then return end
  storage.probe_junction_done = true
  local s = game.surfaces[1]
  for _, p in pairs(s.find_entities_filtered({ area = JUNCTION_BOX })) do
    if p.fluidbox and #p.fluidbox > 0 then
      local parts = {}
      for i = 1, #p.fluidbox do
        local c = p.fluidbox[i]
        local cons = p.fluidbox.get_connections(i)
        parts[#parts + 1] = string.format("[%d seg %s %s %s cons %d]", i, tostring(p.fluidbox.get_fluid_segment_id(i)), c and c.name or "-", c and string.format("%.0f", c.amount) or "", #cons)
      end
      local extra = ""
      if p.type == "assembling-machine" then
        local r = p.get_recipe()
        local st = tostring(p.status)
        for k, v in pairs(defines.entity_status) do if v == p.status then st = k end end
        extra = string.format(" recipe %s status %s", r and r.name or "none", st)
        for i = 1, #p.fluidbox do
          local proto = p.fluidbox.get_prototype(i)
          local pr = proto and (proto.object_name == "LuaFluidBoxPrototype" and proto or proto[1])
          extra = extra .. string.format(" box%d=%s/%s", i, pr and pr.production_type or "?", tostring(p.fluidbox.get_filter(i) and p.fluidbox.get_filter(i).name))
          for _, c in pairs(p.fluidbox.get_connections(i)) do
            extra = extra .. string.format("->%s@%g,%g", c.owner.name, c.owner.position.x, c.owner.position.y)
          end
          for _, pc in pairs(p.fluidbox.get_pipe_connections(i)) do
            extra = extra .. string.format(" [conn %s target %g,%g]", pc.connection_type, pc.target_position.x, pc.target_position.y)
          end
        end
      end
      log(string.format("[probe-junction] %s %s at %g,%g dir %d %s%s", p.type, p.name, p.position.x, p.position.y, p.direction, table.concat(parts, " "), extra))
    end
  end
end)
