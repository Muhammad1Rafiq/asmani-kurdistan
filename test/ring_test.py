"""Headless check of how the game streams a real (nested) 3D Tiles tileset, with the real Cesium3DTileset.

Google's tileset cannot be reached from a test machine, so this serves a synthetic one shaped like it:
a quadtree over 4°×4° around Sulaymaniyah where every second level is a separate tileset JSON (like
Google's many nested files) and every tile has a small mesh. It is generated on the fly by the request
handler, under https://tile.googleapis.com/syn/... (the address the page's CSP already allows).

It checks:
  * the ground all around the plane is loaded (the "ring" pass), not only what the camera looks at,
    so it is already there when turning round;
  * the tileset index is cut back behind the plane (pruneFar): after a long flight the number of tiles
    Cesium knows about stays bounded, and much smaller than without pruning;
  * no page errors, and the render loop keeps going.

  python test/ring_test.py              (same setup as smoke_test.py: test/ and server/ npm installs, built dist/)
"""
import asyncio, json, math, os, re, struct, sys
from playwright.async_api import async_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import smoke_test as st

W, S_, E, N = 44.0, 34.0, 48.0, 38.0        # degrees
LEVELS = 9                                   # level 9 tiles are ~0.008° (~800 m)
GROUND = 300.0
NESTED = r"""
;(function(){
  const orig = Cesium.Cesium3DTileset.fromUrl.bind(Cesium.Cesium3DTileset);
  Cesium.Cesium3DTileset.fromUrl = async function (resource, opts) {
    try { window.__tilesetJson = await (await fetch(resource.url || resource)).text(); } catch (e) { window.__tilesetJson = "ERR " + e; }
    return orig("https://tile.googleapis.com/syn/json/0/0/0.json", opts);
  };
})();
"""


def ecef(lng, lat, h):
    a, f = 6378137.0, 1 / 298.257223563
    e2 = f * (2 - f)
    lo, la = math.radians(lng), math.radians(lat)
    n = a / math.sqrt(1 - e2 * math.sin(la) ** 2)
    return ((n + h) * math.cos(la) * math.cos(lo), (n + h) * math.cos(la) * math.sin(lo), (n * (1 - e2) + h) * math.sin(la))


def bounds(l, x, y):
    d = (E - W) / 2 ** l
    return W + x * d, S_ + y * d, W + (x + 1) * d, S_ + (y + 1) * d


def tile(l, x, y, external_at):
    w, s, e, n = bounds(l, x, y)
    size_m = (e - w) * 111320 * math.cos(math.radians((s + n) / 2))
    t = {"boundingVolume": {"region": [math.radians(w), math.radians(s), math.radians(e), math.radians(n), GROUND - 50, GROUND + 50]},
         "geometricError": size_m / 6 if l < LEVELS else 0, "refine": "REPLACE"}
    if l == external_at:
        t["content"] = {"uri": f"/syn/json/{l}/{x}/{y}.json"}
        return t
    t["content"] = {"uri": f"/syn/glb/{l}/{x}/{y}.glb"}
    if l < LEVELS:
        t["children"] = [tile(l + 1, 2 * x + i, 2 * y + j, external_at) for j in (0, 1) for i in (0, 1)]
    return t


def tileset_json(l, x, y):
    # this file holds two levels; the level below them is in nested files again
    return json.dumps({"asset": {"version": "1.0"}, "geometricError": 1e6, "root": tile(l, x, y, l + 2)}).encode()


def glb(l, x, y):
    w, s, e, n = bounds(l, x, y)
    cx, cy, cz = ecef((w + e) / 2, (s + n) / 2, GROUND)
    g = 33
    pos, lo, hi = [], [1e30] * 3, [-1e30] * 3
    for j in range(g):
        for i in range(g):
            X, Y, Z = ecef(w + (e - w) * i / (g - 1), s + (n - s) * j / (g - 1), GROUND + 20 * math.sin(i + j + l))
            p = (X - cx, Z - cz, -(Y - cy))          # glTF is y-up; Cesium turns it back to z-up
            pos.append(p)
            lo = [min(a, b) for a, b in zip(lo, p)]; hi = [max(a, b) for a, b in zip(hi, p)]
    idx = []
    for j in range(g - 1):
        for i in range(g - 1):
            a = j * g + i
            idx += [a, a + 1, a + g, a + 1, a + g + 1, a + g]
    pb = b"".join(struct.pack("<3f", *p) for p in pos)
    ib = struct.pack(f"<{len(idx)}H", *idx)
    ib += b"\0" * (-len(ib) % 4)
    col = [(l * 0.11) % 1, 0.5, 1 - (l * 0.11) % 1, 1]
    gl = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
          "nodes": [{"mesh": 0, "translation": [cx, cz, -cy]}],
          "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
          "materials": [{"pbrMetallicRoughness": {"baseColorFactor": col, "metallicFactor": 0, "roughnessFactor": 1}}],
          "buffers": [{"byteLength": len(pb) + len(ib)}],
          "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(pb), "target": 34962},
                          {"buffer": 0, "byteOffset": len(pb), "byteLength": len(ib), "target": 34963}],
          "accessors": [{"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3", "min": lo, "max": hi},
                        {"bufferView": 1, "componentType": 5123, "count": len(idx), "type": "SCALAR"}]}
    js = json.dumps(gl).encode(); js += b" " * (-len(js) % 4)
    bin_ = pb + ib
    out = struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(bin_))
    out += struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(bin_), 0x004E4942) + bin_
    return out


STATS = """(() => { const a = window.__asman, ts = a.tileset, cam = a.viewer.camera, C3 = Cesium.Cartesian3;
  const eye = cam.positionWC, dir = cam.directionWC; let total = 0, loaded = 0, behind = 0, pend = 0;
  const stack = [ts.root];
  while (stack.length) { const t = stack.pop(); total++;
    for (const c of t.children) stack.push(c);
    if (t._contentState === 1 || t._contentState === 2) pend++;
    if (t.hasRenderableContent && t.contentReady) { loaded++;
      const d = C3.subtract(t.boundingSphere.center, eye, new C3());
      if (C3.dot(d, dir) < 0 && C3.magnitude(d) < 30000) behind++; } }
  return { total, loaded, behind, pend, frame: a.viewer.scene.frameState.frameNumber, k: a.ring.k,
           mem: Math.round(ts.totalMemoryUsageInBytes / 1048576), mse: ts.memoryAdjustedScreenSpaceError, dropped: a.prune.dropped }; })()"""


async def settle(pg, ms):
    # wait until nothing is loading (or ms passes)
    t = 0
    while t < ms:
        s = await pg.evaluate(STATS)
        if s["pend"] == 0 and await pg.evaluate("window.__asman.tileset.tilesLoaded"): return s
        await pg.wait_for_timeout(500); t += 500
    return await pg.evaluate(STATS)


async def hold(pg, lng, lat, hdg):
    await pg.evaluate(f"(()=>{{const S=window.__asman.S; S.lng={lng}; S.lat={lat}; S.alt=1500; S.hdg={hdg}; S.pitch=0; S.roll=0; S.speed=60; S.throttle=0; S.onGround=false;}})()")


async def main():
    srv = st.start_server()
    ok = True
    def check(name, cond, info=""):
        nonlocal ok
        ok = ok and bool(cond)
        print(("PASS " if cond else "FAIL ") + name + (f"  ({info})" if info else ""))
    try:
        async with async_playwright() as p:
            b = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None,
                                        args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
            ctx = await b.new_context(viewport={"width": 720, "height": 420})
            pg = await ctx.new_page()
            pg.set_default_timeout(90000)
            errors, served = [], {"json": 0, "glb": 0}
            pg.on("pageerror", lambda e: errors.append(str(e)))
            pg.on("console", lambda m: errors.append(m.text) if m.type == "error" and "MSAA" not in m.text and "Failed to load resource" not in m.text else None)

            async def route(r):
                u = r.request.url
                m = re.search(r"tile\.googleapis\.com/syn/(json|glb)/(\d+)/(\d+)/(\d+)", u)
                if m:
                    kind, l, x, y = m.group(1), *map(int, m.groups()[1:])
                    served[kind] += 1
                    body = tileset_json(l, x, y) if kind == "json" else glb(l, x, y)
                    await r.fulfill(body=body, content_type="application/json" if kind == "json" else "model/gltf-binary",
                                    headers={"Access-Control-Allow-Origin": "*"}); return
                if "cdn.jsdelivr.net/npm/cesium@1.145.0/Build/Cesium/" in u:
                    rel = u.split("/Build/Cesium/")[1].split("?")[0]; fp = st.CES + rel
                    if os.path.exists(fp):
                        body = open(fp, "rb").read()
                        if rel == "Cesium.js": body += NESTED.encode()
                        ct = "text/css" if fp.endswith(".css") else "application/json" if fp.endswith(".json") else "application/javascript"
                        await r.fulfill(body=body, content_type=ct, headers={"Access-Control-Allow-Origin": "*"}); return
                    await r.fulfill(status=404, body=""); return
                if u.startswith((st.ORIGIN, "blob:", "data:")): await r.continue_(); return
                await r.fulfill(status=404, body="")
            await pg.route("**/*", route)

            await pg.goto(st.ORIGIN + "/")
            await pg.wait_for_timeout(2000)
            await pg.click(".pl[data-id=slemani]")
            await pg.click("#btnStart")
            await pg.wait_for_selector("#gatePanel:not([hidden])", timeout=8000)
            await pg.click("#gateBtns .primary")
            await pg.wait_for_url(re.compile(r".*/dev/google.*"), timeout=15000)
            await pg.fill("#email", "ring@gmail.com"); await pg.fill("#name", "Ring Tester")
            await pg.click("#go")
            await pg.wait_for_url(re.compile(rf"^{re.escape(st.ORIGIN)}/(\?.*)?$"), timeout=15000)
            await pg.wait_for_timeout(2000)
            await pg.click("#btnStart")
            await pg.wait_for_function("window.__asman.S.running && !window.__asman.S.waiting && window.__asman.tileset && window.__asman.tileset.root", timeout=60000)
            check("real nested tileset in use", await pg.evaluate("Boolean(window.__asman.tileset._cache)"))
            # no verse / day cards in the way; hold the plane still (paused physics keeps the camera where we put it)
            lng, lat = 45.45, 35.6

            # (software GL draws about a frame a second here, so the camera cannot really be swung round and
            # timed; what matters is measured directly: how much ground behind the camera is already loaded)
            async def settled(ring_on):
                await pg.evaluate(f"window.__asman.ring.on = {str(ring_on).lower()}; window.__asman.tileset.trimLoadedTiles();")
                await hold(pg, lng, lat, 0)
                await pg.evaluate("window.__asman.S.paused = true")
                await pg.wait_for_timeout(1500)
                await hold(pg, lng, lat, 0)
                st_ = await settle(pg, 150000)
                await pg.evaluate("window.__asman.S.paused = false")
                return st_

            off = await settled(False)
            on = await settled(True)
            print("ring off:", off)
            print("ring on: ", on)
            check("ring loads the ground behind the camera", on["behind"] > max(10, off["behind"] * 5), f"{off['behind']} -> {on['behind']}")
            check("the view keeps its detail (no memory squeeze)", on["mse"] <= off["mse"] + 0.01, f"{off['mse']} -> {on['mse']}")

            # the share of Google's per-minute tile limit: with an empty budget of 60/min (one a second) the page
            # sends about one request a second and holds the rest for later frames
            await pg.evaluate("""(() => { const g = window.__asman.tileGate; g.match = /./; g.keep = g.set; g.set = () => {};
                g.budget = 60; g.tokens = 0; g.at = performance.now(); g.sent = 0; g.held = 0;
                window.__asman.tileset.trimLoadedTiles(); })()""")
            await hold(pg, lng + 0.3, lat + 0.2, 0)
            await pg.wait_for_timeout(5000)
            gate = await pg.evaluate("(() => { const g = window.__asman.tileGate; return { sent: g.sent, held: g.held }; })()")
            await pg.evaluate("(() => { const g = window.__asman.tileGate; g.set = g.keep; g.match = /^https:\\/\\/tile\\.googleapis\\.com\\//; g.budget = g.tokens = 3000; g.sent = 0; })()")
            print("tile gate:", gate)
            check("tile gate keeps to the budget", gate["held"] > 0 and 1 <= gate["sent"] <= 9, gate)

            # long flight north: the tileset index must not keep growing
            async def long_flight(prune_on):
                await pg.evaluate("window.__asman.S.paused = true")
                if not prune_on: await pg.evaluate("window.__asman.prune.t = 1e15")
                else: await pg.evaluate("window.__asman.prune.t = 0")
                totals = []
                for i in range(26):
                    await hold(pg, 45.0 + 0.02 * i, 34.4 + 0.12 * i, 10)        # ~13 km a step, ~340 km in all
                    await pg.wait_for_timeout(1200)
                    if i % 5 == 4: totals.append((await pg.evaluate(STATS))["total"])
                await pg.wait_for_timeout(9000)                                  # one more prune round
                end = await pg.evaluate(STATS)
                await pg.evaluate("window.__asman.prune.t = 0; window.__asman.S.paused = false")
                return totals, end
            await pg.evaluate("window.__asman.freshInFlight(true)")
            await pg.wait_for_timeout(4000)
            t_off, e_off = await long_flight(False)
            await pg.evaluate("window.__asman.freshInFlight(true)")
            await pg.wait_for_timeout(4000)
            t_on, e_on = await long_flight(True)
            print("no pruning:  ", t_off, e_off)
            print("with pruning:", t_on, e_on)
            check("pruning drops far nested tilesets", e_on["dropped"] > 0, e_on["dropped"])
            check("index stays much smaller with pruning", e_on["total"] < e_off["total"] * 0.6, f"{e_off['total']} -> {e_on['total']}")
            f0 = (await pg.evaluate(STATS))["frame"]
            await pg.wait_for_timeout(1500)
            check("render loop still running", (await pg.evaluate(STATS))["frame"] > f0)
            check("no page errors", not errors, "; ".join(errors[:5]))
            await pg.screenshot(path=f"{st.SP}/ring_end.png")
            await b.close()
    finally:
        srv.kill()
    print("ALL OK" if ok else "SOME CHECKS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    asyncio.run(main())
