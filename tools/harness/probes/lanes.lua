-- Every splitter with two feeding belts and one way out: items/s on each lane after it, and which input lanes stand full.
local J, T0 = nil, nil
local function find()
  J = {}
  for _,s in pairs(game.surfaces) do for _,e in pairs(s.find_entities_filtered{type="splitter"}) do
    local n=e.belt_neighbours
    if #n.inputs==2 and #n.outputs==1 and (n.outputs[1].type=="transport-belt") then J[#J+1]={o=n.outputs[1],a=n.inputs,c={0,0},seen={{},{}},full={{0,0},{0,0}},k=0,items={}} end
  end end
  log("[lanes] joins "..#J)
end
script.on_nth_tick(2,function(e)
  if not J then find() T0=e.tick return end
  if e.tick-T0>3600 then
    if T0>0 then for _,j in pairs(J) do if j.o.valid then
      local it={} for k in pairs(j.items) do it[#it+1]=k end
      log(string.format("[lanes] %d,%d %s %s lanes %.2f %.2f in1 %.2f %.2f in2 %.2f %.2f",j.o.position.x,j.o.position.y,j.o.name,table.concat(it,"+"),j.c[1]/60,j.c[2]/60,j.full[1][1]/j.k,j.full[1][2]/j.k,j.full[2][1]/j.k,j.full[2][2]/j.k))
    end end log("[lanes] done") T0=1e12 end
    return
  end
  for _,j in pairs(J) do if j.o.valid then
    j.k=j.k+1
    for i=1,2 do for _,d in pairs(j.o.get_transport_line(i).get_detailed_contents()) do if not j.seen[i][d.unique_id] then j.seen[i][d.unique_id]=true j.c[i]=j.c[i]+1 j.items[d.stack.name]=true end end end
    for q=1,2 do local b=j.a[q] if b.valid and b.type=="transport-belt" then for i=1,2 do if b.get_transport_line(i).get_item_count()>=4 then j.full[q][i]=j.full[q][i]+1 end end end end
  end end
end)
