#!/usr/bin/env python3
"""P123 (user, 2026-12-27): where a game's missing science packs were lost, traced to modules that are not short themselves.

  bottleneck.py <seed dir>... [--from H] [--to H] [--pack NAME] [--top N]   one game: the sources, ranked, with their chain
  bottleneck.py --all <GLOB of seed dirs> [--top N]                         the sources over many games
  bottleneck.py <seed dir> --at H                                           everything found in one saved graph

A seed dir is out/soak/<run>/seed-N, or .factorio-test/soak/<run>/seed-N of a running game. It reads the saved graphs (one
every 10 game-minutes) and the packs made per minute.

How: in each interval the loss is what the pack made least lacks of the target. It is charged to the pack that holds the labs
back: a pack whose rows stand full only waits for another one. The loss is shared out over that pack's rows and followed up the missing inputs, all of them, each by its part of the
shortage, until it reaches a source:
  size         runs, but is asked for more than it can make (or no row for the rest stands)
  not built    still being built
  growing      open for a growth or an upgrade
  no belt      nothing in the plan brings the item
  taken        others (or the crew) take more of the supplier's output than planned
  link         the supplier has the item, but it does not arrive
  ore used up  drills without ore
  power, fuel  too little made, or not connected
  not known    no reading, a loop, or a part too small to follow
Losses are packs, summed over the game, so a source counts by what it cost and not by how often it is seen. They are an
estimate: mending the first source shows the next one, so a fix wins back at most its packs.
"""
import argparse
import glob
import json
import re
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

HOUR = 216000
PACKS = ("automation-science-pack", "logistic-science-pack", "chemical-science-pack")
TARGET = 0.5  # packs a second: D75's 30 a minute
MIN_PART = 0.01  # a smaller part of an interval's loss is not followed further
MAX_DEPTH = 14


def as_list(v):
    return v if isinstance(v, list) else [v[k] for k in sorted(v, key=int)] if v else []


def rate(rows, item=None):
    return sum(r["perSecond"] for r in as_list(rows) if (r["item"] == item if item else r.get("kind") != "power"))


def tick_of(path):
    return int(re.findall(r"\d+", Path(path).name)[-1])


def family(role):
    """One name for a role and its parallel copies (labs~2, labs/3)."""
    return re.sub(r"[~/]\d+|\*", "", role)


class Graph:
    def __init__(self, path, tick):
        logical = json.loads(Path(path).read_text())["logical"]
        self.tick = tick
        self.nodes = {n["id"]: n for n in as_list(logical["nodes"])}
        self.into, self.outof = defaultdict(list), defaultdict(list)
        for e in as_list(logical["edges"]):
            if e["kind"] != "belt":
                continue
            self.into[self.end(e.get("to"))].append(e)
            self.outof[self.real(self.end(e.get("from")))].append(e)
        self.found = []  # (packs, kind, role, detail, chain)

    @staticmethod
    def end(v):
        return v.get("node") if isinstance(v, dict) else v

    def real(self, nid):
        """A node folded into a shared mine has no machines of its own (B99)."""
        n = self.nodes.get(nid)
        return n["alias"] if n and n.get("alias") in self.nodes else nid

    def source(self, loss, kind, n, detail, chain):
        role = n["role"] if isinstance(n, dict) else n
        self.found.append((loss, kind, family(role), detail, chain))

    def holding(self, made):
        """The pack that holds the labs back: made least of those that are not merely waiting for the labs. A row whose
        output is blocked has packs to give: it waits for another pack, unless the labs lack this very one."""
        labs = [n for n in self.nodes.values() if n["kind"] == "labs" and n["lifecycle"] == "built" and n.get("measured")]
        size = sum(rate(n["capacity"]["outputs"]) for n in labs) or 1.0
        held = []
        for p in PACKS:
            rows = [n for n in self.nodes.values() if n.get("item") == p and n["lifecycle"] == "built"]
            could = sum(rate(n["capacity"]["outputs"], p) * ((n.get("measured") or {}).get("states") or {}).get("blocked", 0) for n in rows)
            lack = sum(rate(n["capacity"]["outputs"]) * (n["measured"].get("missing") or {}).get(p, 0) for n in labs) / size
            if made[p] + could < TARGET * 0.95 or lack >= 0.5:
                held.append(p)
        return min(held, key=lambda p: made[p]) if held else None

    def labs(self, loss):
        """Every pack is there: the labs themselves are short."""
        labs = [n for n in self.nodes.values() if n["kind"] == "labs"]
        built = [n for n in labs if n["lifecycle"] == "built"]
        cap = sum(rate(n["capacity"]["outputs"]) for n in built)
        new = [n for n in labs if n["lifecycle"] != "built"]
        chain = [self.text(n) for n in built]
        if cap < TARGET and new:
            self.unfinished(loss, new[0], chain)
        elif cap < TARGET:
            self.source(loss, "size", "labs", f"labs for {cap * 60:.0f} packs/min of {TARGET * 60:.0f}", chain)
        else:
            self.source(loss, "not known", "labs", "all packs wait at the labs", chain)

    def pack(self, pack, loss):
        rows = [n for n in self.nodes.values() if n.get("item") == pack]
        built = [n for n in rows if n["lifecycle"] == "built"]
        cap = sum(rate(n["capacity"]["outputs"], pack) for n in built)
        lacks = {n["id"]: max(0.0, rate(n["capacity"]["outputs"], pack) - rate((n.get("measured") or {}).get("outputs"), pack)) for n in built}
        size = max(0.0, TARGET - cap)
        total = size + sum(lacks.values())
        if total <= 1e-9:
            return self.source(loss, "not known", pack, "its rows read as making enough", [])
        if size > 0:
            part = loss * size / total
            text = f"{cap * 60:.0f}/min of rows for {TARGET * 60:.0f}"
            new = [n for n in rows if n["lifecycle"] != "built"]
            if new:
                self.unfinished(part, new[0], [f"{pack}: {text}"])
            else:
                self.source(part, "size", pack, text, [])
        for n in built:
            if lacks[n["id"]] > 0:
                self.states(n, loss * lacks[n["id"]] / total, [], {n["id"]}, loss)

    def unfinished(self, loss, n, chain):
        """A module that does not stand complete: new, or a built one opened up for a growth or an upgrade."""
        if n.get("builtTick"):
            self.source(loss, "growing", n, f"being extended or upgraded by goal {n.get('goal')} (first built {n.get('createdTick', self.tick) / HOUR:.1f} h)", chain)
        else:
            self.source(loss, "not built", n, f"being built by goal {n.get('goal')} since {n.get('createdTick', self.tick) / HOUR:.1f} h", chain)

    def text(self, n, item=None):
        m = n.get("measured") or {}
        st = m.get("states") or {}
        out = item or n.get("item")
        worst = ", ".join(f"{k} {v:.0%}" for k, v in sorted(st.items(), key=lambda kv: -kv[1])[:2] if v >= 0.05)
        return f"{n['id']} {n['role']}: makes {rate(m.get('outputs'), out):.2f} of {rate(n['capacity']['outputs'], out):.2f}/s ({worst})"

    def states(self, n, loss, chain, seen, whole, asked=None):
        """Shares out what `n` does not make over what its machines stand still for. `asked`: what is wanted of it a
        second, which may be more than its belts were planned for."""
        m = n.get("measured")
        chain = chain + [self.text(n)]
        if not m or not m.get("states"):
            return self.source(loss, "not known", n, "no reading", chain)
        st = m["states"]
        ins = m.get("inserters") or {}
        missing = {k: v for k, v in (m.get("missing") or {}).items() if v > 0}
        parts = {}
        starved = st.get("starved", 0)
        # Furnaces behind inserters without power or fuel only look starved.
        for key, share in (("unpowered", ins.get("unpowered") or 0), ("unfuelled", ins.get("unfuelled") or 0)):
            parts[key] = st.get(key, 0) + starved * min(1.0, share)
            starved *= 1 - min(1.0, share)
        parts["blocked"] = st.get("blocked", 0)
        # A machine without a task says nothing when the others name what they lack.
        parts["idle"] = st.get("idle", 0) if starved + sum(parts.values()) < 0.05 else 0
        total = starved + sum(parts.values())
        if total < 0.02:
            return self.source(loss, "not known", n, "all its machines read as working", chain)
        short = sum(missing.values())
        if starved > 0 and short <= 0:
            self.source(loss * starved / total, "not known", n, "starved of an unnamed item", chain)
        elif starved > 0:
            for item, v in missing.items():
                self.item(n, item, loss * starved / total * v / short, chain, seen, whole, asked)
        if parts["unpowered"] > 0:
            self.power(n, loss * parts["unpowered"] / total, chain, seen, whole)
        if parts["unfuelled"] > 0:
            fuels = [e["item"] for e in self.into[n["id"]] if "fuel" in (e.get("toPort") or "")]
            if fuels:
                self.item(n, fuels[0], loss * parts["unfuelled"] / total, chain, seen, whole, asked)
            else:
                self.source(loss * parts["unfuelled"] / total, "fuel", n, "no fuel belt", chain)
        if parts["blocked"] > 0:
            self.source(loss * parts["blocked"] / total, "link", n, "its output is not taken", chain)
        if parts["idle"] > 0:
            self.source(loss * parts["idle"] / total, "not known", n, "machines without a task", chain)

    def behind(self, e):
        """How far the belt's supplier is behind what it is asked for (at least a little: the belt itself may be cut)."""
        pid = self.real(self.end(e["from"]))
        p = self.nodes.get(pid)
        if p is None or p["lifecycle"] != "built":
            return 1.0
        asked = sum(o["plannedRate"] for o in self.outof[pid] if o["item"] == e["item"])
        made = rate((p.get("measured") or {}).get("outputs"), e["item"])
        return max(0.05, 1 - made / asked) if asked > 0 else 0.05

    def item(self, n, item, loss, chain, seen, whole, asked=None):
        """`n` stands still for want of `item`."""
        if item == "depleted":
            return self.source(loss, "ore used up", n, f"{n['measured']['missing'][item]:.0%} of its drills", chain)
        feeds = [e for e in self.into[n["id"]] if e["item"] == item and e.get("from") is not None]
        if not feeds:
            inner = item in {o["item"] for o in as_list(n["capacity"]["outputs"])}
            return self.source(loss, "not known" if inner else "no belt", n, f"{item}: nothing brings it", chain)
        if loss < whole * MIN_PART or len(chain) >= MAX_DEPTH:
            return self.source(loss, "not known", n, f"{item}: too small a part to follow", chain)
        # What it needs for what is asked of it: a row built larger than its orders is not short of the rest.
        own = n.get("item")
        cap = rate(n["capacity"]["outputs"], own)
        asked = asked or sum(o["plannedRate"] for o in self.outof[n["id"]] if o["item"] == own)
        if own in PACKS:  # a science row is asked for its part of the target, whatever its belts were planned for
            asked = TARGET * cap / max(cap, 1e-9, sum(rate(x["capacity"]["outputs"], own) for x in self.nodes.values() if x.get("item") == own and x["lifecycle"] == "built"))
        need = rate(n["capacity"]["inputs"], item) * (min(1.0, asked / cap) if cap > 0 and asked > 0 else 1.0)
        # A belt carries what arrives, whatever it was planned for: where the plan is below the need, every feed is asked
        # for its part of the need, and the search goes on to why the supplier does not give it.
        planned = sum(e["plannedRate"] for e in feeds)
        scale = max(1.0, need / planned) if planned > 0 else 1.0
        lacks = {}
        ports = defaultdict(list)
        for e in feeds:
            ports[e.get("toPort")].append(e)
        for group in ports.values():
            # Belts that merge into one port all read that port's total (B140): share what is short by what each
            # supplier falls behind its own orders.
            short = max(0.0, scale * sum(e["plannedRate"] for e in group) - max(e.get("measuredRate") or 0 for e in group))
            weight = {e["id"]: e["plannedRate"] * self.behind(e) for e in group}
            whole_weight = sum(weight.values())
            for e in group:
                lacks[e["id"]] = short * weight[e["id"]] / whole_weight if whole_weight > 0 else 0.0
        total = sum(lacks.values())
        if total <= 1e-9:
            return self.source(loss, "not known", n, f"{item} arrives as needed ({need:.2f}/s)", chain)
        for e in feeds:
            if lacks[e["id"]] > 0:
                self.feeder(n, e, loss * lacks[e["id"]] / total, chain + [f"{item}: {e.get('measuredRate') or 0:.2f} of {e['plannedRate'] * scale:.2f}/s arrive" + (f" (planned {e['plannedRate']:.2f})" if scale > 1.05 else "")], seen, whole, e["plannedRate"] * scale)

    def feeder(self, n, e, loss, chain, seen, whole, want):
        pid = self.real(self.end(e["from"]))
        p = self.nodes.get(pid)
        if p is None:
            return self.source(loss, "not known", n, f"{e['item']}: its supplier is gone", chain)
        if p["lifecycle"] != "built":
            return self.unfinished(loss, p, chain)
        if pid in seen:
            return self.source(loss, "not known", p, "a loop: it waits for itself", chain)
        m = p.get("measured")
        if not m or not m.get("states"):
            return self.source(loss, "not known", p, "no reading", chain + [self.text(p)])
        cap = rate(p["capacity"]["outputs"], e["item"])
        made = rate(m.get("outputs"), e["item"])
        asked = sum(o["plannedRate"] for o in self.outof[pid] if o["item"] == e["item"]) + want - e["plannedRate"]
        states = m["states"]
        # What others take beyond their plan never gets here, whatever the supplier makes.
        lack = max(1e-9, want - (e.get("measuredRate") or 0))
        over = {self.end(o["to"]): (o.get("measuredRate") or 0) - o["plannedRate"] for o in self.outof[pid]
                if o["item"] == e["item"] and o["id"] != e["id"] and (o.get("measuredRate") or 0) > o["plannedRate"] * 1.1}
        crew = m.get("depotDraw") or 0
        taken = sum(over.values()) + crew
        if taken > 0.1 * lack:
            part = loss * min(1.0, taken / lack)
            by = "the crew" if crew > sum(over.values()) else (self.nodes.get(max(over, key=over.get)) or {}).get("role", "a module that is gone")
            self.source(part, "taken", p, f"{by} takes {max([crew, *over.values()]):.2f}/s more than planned of {e['item']}", chain + [self.text(p, e["item"])])
            loss -= part
            if loss <= 1e-9:
                return
        size = max(0.0, asked - cap)
        # Machines that always work make what they can, whatever the plate says.
        still = 0.0 if states.get("working", 0) >= 0.9 else max(0.0, cap - made)
        blocked = states.get("blocked", 0)
        if size + still <= 1e-9:
            if states.get("working", 0) >= 0.9:
                return self.source(loss, "size", p, f"always working at {made:.2f}/s, {asked:.2f}/s asked", chain + [self.text(p, e["item"])])
            return self.source(loss, "link", p, f"{e['item']} does not reach {family(n['role'])}", chain + [self.text(p, e["item"])])
        if size > 0:
            self.source(loss * size / (size + still), "size", p, f"{asked:.2f}/s asked, makes at most {cap:.2f}/s", chain + [self.text(p, e["item"])])
        if still <= 0:
            return
        loss *= still / (size + still)
        waits = sum(v for k, v in states.items() if k not in ("working", "blocked"))
        if blocked > 0:
            part = loss * blocked / (blocked + waits)
            full = e.get("capacityRate") and (e.get("measuredRate") or 0) >= 0.9 * e["capacityRate"]
            why = f"belt full at {e['capacityRate']:.1f}/s" if full else "backed up there"
            self.source(part, "link", p, f"{e['item']} does not reach {family(n['role'])}: {why}", chain + [self.text(p, e["item"])])
            loss -= part
        elif waits <= 0:
            self.source(loss, "not known", p, "no reading of why it makes less than it can", chain + [self.text(p, e["item"])])
        if waits > 0:
            clear = {**p, "measured": {**m, "states": {**states, "blocked": 0}}}
            self.states(clear, loss, chain, seen | {pid}, whole, asked)

    def power(self, n, loss, chain, seen, whole):
        plants = [x for x in self.nodes.values() if x["kind"] == "power" and x["lifecycle"] == "built" and x["id"] not in seen]
        if not plants:
            return self.source(loss, "power", "power", "no power module but one that waits for itself", chain)
        worst = max(plants, key=lambda x: (x.get("measured") or {}).get("load") or 0)
        load = (worst.get("measured") or {}).get("load") or 0
        hungry = [x for x in plants if ((x.get("measured") or {}).get("states") or {}).get("unfuelled", 0) + ((x.get("measured") or {}).get("states") or {}).get("starved", 0) > 0.2]
        if hungry:
            return self.states(hungry[0], loss, chain, seen | {hungry[0]["id"]}, whole)
        if load >= 0.9:
            return self.source(loss, "power", "power", f"plant at {load:.0%} load", chain)
        self.source(loss, "power", n, f"no power although the plant runs at {load:.0%}: not connected", chain)


def game(seed_dir):
    """Per faction: (faction, name, packs made and used per minute, graph files, pending goals by tick (recorder games))."""
    d = Path(seed_dir)
    live = d / "data" / "script-output" / "rival-engineers"
    data = live if live.exists() else d
    tele = json.loads((data / "telemetry.json").read_text())
    out = []
    for name, f in tele["factions"].items():
        samples = as_list(((f.get("factory") or {}).get("science") or {}).get("samples") or [])
        graphs = sorted(glob.glob(str(data / "graphs" / name / "*.json")), key=tick_of)
        record = data / "record" / f"{name}.jsonl"
        goals = {}
        if record.exists():
            for line in record.read_text().splitlines():
                try:
                    rec = json.loads(line)
                    goals[rec["tick"]] = as_list(rec["goals"].get("specs") or [])
                except (ValueError, KeyError):
                    continue
        out.append((name, f"{d.parent.name}/{d.name}" + (f" faction {name}" if len(tele["factions"]) > 1 else ""), samples, graphs, goals))
    return out


def goal_tick(samples):
    """When 30 of each pack a minute had been used over 30 minutes: what is lost after that cost nothing."""
    for i in range(30, len(samples)):
        a, b = samples[i - 30], samples[i]
        mins = (b["tick"] - a["tick"]) / 3600
        if mins > 0 and all(((b.get("used") or {}).get(p, 0) - (a.get("used") or {}).get(p, 0)) / mins >= 60 * TARGET for p in PACKS):
            return b["tick"]
    return None


def made_between(samples, a, b, graph=None):
    """Packs of each kind made a second between two ticks. The mod keeps its last 10 game-hours of samples; before them
    the rows' own readings in the graph count (one minute in ten: rougher)."""
    inside = [s for s in samples if a <= s["tick"] <= b]
    if len(inside) < 2 or inside[-1]["tick"] <= inside[0]["tick"]:
        return None if graph is None else {p: sum(rate((n.get("measured") or {}).get("outputs"), p) for n in graph.nodes.values() if n.get("item") == p) for p in PACKS}
    first, last = inside[0], inside[-1]
    secs = (last["tick"] - first["tick"]) / 60
    return {p: ((last.get("made") or {}).get(p, 0) - (first.get("made") or {}).get(p, 0)) / secs for p in PACKS}


def analyse(seed_dir, start=None, stop=None, only=None):
    """Per faction: the game's sources. The time before each pack has a row is kept apart: it is ramp-up."""
    out = []
    for faction, name, samples, graphs, goals in game(seed_dir):
        loaded = [Graph(p, tick_of(p)) for p in graphs]
        starts = {p: next((g.tick for g in loaded if any(n.get("item") == p and n.get("builtTick") for n in g.nodes.values())), None) for p in PACKS}
        first = max(starts.values()) if all(starts.values()) else None
        goal = goal_tick(samples)
        end = stop * HOUR if stop else goal or (loaded[-1].tick if loaded else 0)
        begin = start * HOUR if start is not None else first
        res = {"game": name, "faction": faction, "starts": starts, "goals": goals, "first": first, "goal": goal, "end": end, "lost": 0.0, "sources": {}, "held": defaultdict(float), "rough": 0}
        out.append(res)
        if begin is None:
            continue
        for before, g in zip(loaded, loaded[1:]):
            prev, tick = before.tick, g.tick
            inside = (min(tick, end) - max(prev, begin)) / 60  # the part of the interval that counts
            if inside <= 0:
                continue
            made = made_between(samples, prev, tick)
            if made is None:
                res["rough"] += 1
                made = made_between(samples, prev, tick, g)
            loss = max(0.0, TARGET - (made[only] if only else min(made.values()))) * inside
            if loss <= 0:
                continue
            pack = only or g.holding(made)
            g.pack(pack, loss) if pack else g.labs(loss)
            pack = pack or "labs"
            res["lost"] += loss
            res["held"][pack] += loss
            for part, kind, role, detail, chain in g.found:
                s = res["sources"].setdefault((kind, role), {"packs": 0.0, "times": set(), "worst": (0.0,)})
                s["packs"] += part
                s["times"].add(tick)
                if part > s["worst"][0]:
                    s["worst"] = (part, tick, detail, chain, pack)
    return out


def waiting(goals, tick, role):
    """What the goals that would extend or build this source waited for then."""
    at = max((t for t in goals if t <= tick), default=None)
    out = []
    for sp in goals.get(at) or []:
        if family(sp.get("role") or "") == role:
            why = sp.get("held") or (sp.get("waits") and "its buildings: " + ", ".join(as_list(sp["waits"]))) or "its turn"
            out.append(f"{sp.get('kind')} goal waits for {why}")
    return sorted(set(out))


def report(res, top):
    print(f"\n== {res['game']}: " + (f"goal at {res['goal'] / 3600:.0f} min" if res["goal"] else f"no goal by {res['end'] / HOUR:.1f} h")
          + (f"; rows for all packs from {res['first'] / HOUR:.1f} h" if res["first"] else "; never had a row for each pack"))
    print("   first row: " + ", ".join(f"{p.split('-')[0]} {t / HOUR:.1f} h" if t else f"{p.split('-')[0]} never" for p, t in res["starts"].items()))
    if not res["lost"]:
        print("   nothing lost")
        return
    print(f"   {res['lost']:,.0f} packs short of {TARGET * 60:.0f}/min since then: " + ", ".join(f"{p} {v:,.0f}" for p, v in sorted(res["held"].items(), key=lambda kv: -kv[1]))
          + (f"; {res['rough']} interval(s) from the rows' own readings" if res["rough"] else ""))
    for (kind, role), s in sorted(res["sources"].items(), key=lambda kv: -kv[1]["packs"])[:top]:
        part, tick, detail, chain, pack = s["worst"]
        hours = [t / HOUR for t in sorted(s["times"])]
        print(f"   {s['packs'] / res['lost']:4.0%} {s['packs']:7,.0f}  {kind.upper()}: {role}: {detail}  [{hours[0]:.1f}-{hours[-1]:.1f} h, {len(hours)} reading(s), worst {tick / HOUR:.1f} h]")
        for line in chain:
            print(f"                   < {line}")
        for line in waiting(res["goals"], tick, role):
            print(f"                   ! {line}")


def quiet(seed_dir):
    try:
        return analyse(seed_dir)
    except (OSError, ArithmeticError, AttributeError, LookupError, TypeError, ValueError) as e:
        return [{"game": str(seed_dir), "error": repr(e)}]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("seeds", nargs="+")
    ap.add_argument("--from", dest="start", type=float)
    ap.add_argument("--to", dest="stop", type=float)
    ap.add_argument("--pack", choices=PACKS)
    ap.add_argument("--top", type=int, default=6)
    ap.add_argument("--at", type=float)
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()
    if args.all:
        dirs = sorted({d for s in args.seeds for d in glob.glob(s)})
        total, held, games, lost, bad = defaultdict(float), defaultdict(list), 0, 0.0, []
        with ProcessPoolExecutor(6) as pool:
            for results in pool.map(quiet, dirs):
                for res in results:
                    if "error" in res:
                        bad.append(res)
                        continue
                    if not res["lost"]:
                        continue
                    games += 1
                    lost += res["lost"]
                    for key, s in res["sources"].items():
                        total[key] += s["packs"]
                        held[key].append((s["packs"] / res["lost"], res["game"]))
        print(f"{games} game(s), {lost:,.0f} packs short; share of all, games where it cost 10% or more, the worst game")
        for key, packs in sorted(total.items(), key=lambda kv: -kv[1])[:args.top]:
            share, worst = max(held[key])
            print(f"{packs / lost:4.0%} {packs:8,.0f}  {sum(1 for s, _ in held[key] if s >= 0.1):3} games  {key[0].upper()}: {key[1]}  (worst {worst} {share:.0%})")
        for b in bad:
            print(f"left out: {b['game']}: {b['error']}")
        return
    for d in args.seeds:
        start, stop = (args.at - 1 / 6, args.at) if args.at else (args.start, args.stop)
        for res in analyse(d, start, stop, args.pack):
            report(res, args.top)


if __name__ == "__main__":
    sys.exit(main())
