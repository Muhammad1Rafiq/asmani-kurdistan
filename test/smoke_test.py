"""Headless smoke test of the whole game + server, with no Google, Wayl or email account needed.

Starts the server (server/) with the dev mocks on a temporary database, serves CesiumJS from
test/node_modules, replaces the Google tileset with coloured boxes (mock_tileset.js), then:
flies as a guest, runs out of free time, signs up by email, flies again, buys credit through the
mock Wayl page, and saves screenshots to test/shots/.

  cd test && npm install && cd ..
  cd server && npm install && cd ..
  pip install playwright && python -m playwright install chromium
  python tools/build.py
  python test/smoke_test.py            # desktop 1280x760
  python test/smoke_test.py mobile     # iPhone-sized, touch
  python test/smoke_test.py landscape  # phone held sideways, touch
"""
import asyncio, os, re, sqlite3, subprocess, sys, tempfile, time, urllib.request
from playwright.async_api import async_playwright
from pathlib import Path
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SP = str(HERE / "shots"); os.makedirs(SP, exist_ok=True)
CES = str(HERE / "node_modules" / "cesium" / "Build" / "Cesium") + "/"
MOCK = (HERE / "mock_tileset.js").read_text(encoding="utf-8")
LANDSCAPE = len(sys.argv) > 1 and sys.argv[1] == "landscape"
MOBILE = len(sys.argv) > 1 and sys.argv[1] in ("mobile", "landscape")
PORT = 3998
ORIGIN = f"http://localhost:{PORT}"
DB = os.path.join(tempfile.mkdtemp(prefix="asman-smoke-"), "smoke.db")
SERVER_LOG = os.path.join(SP, "server.log")


def start_server():
    env = {**os.environ, "NODE_ENV": "development", "PUBLIC_ORIGIN": ORIGIN, "PORT": str(PORT), "DB_PATH": DB,
           "DEV_MOCK_GOOGLE": "1", "DEV_MOCK_WAYL": "1", "DEV_MOCK_MEDIA": "1",
           "GAME_HTML": str(ROOT / "dist" / "index.html"), "APP_SECRET": "smoke-test-secret-smoke-test-secret-0"}
    log = open(SERVER_LOG, "w", encoding="utf-8")
    p = subprocess.Popen(["node", "src/index.js"], cwd=ROOT / "server", env=env, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(80):
        try:
            urllib.request.urlopen(ORIGIN + "/healthz", timeout=1); return p
        except Exception:
            time.sleep(0.1)
    p.kill(); sys.exit("server did not start, see " + SERVER_LOG)


def sql(q, *a):
    con = sqlite3.connect(DB); con.execute(q, a); con.commit(); con.close()


def make_admin(user, password):
    """Same format as server/src/security.js hashPassword; returns the TOTP secret."""
    import base64, hashlib, secrets as sec
    salt = sec.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=32768, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=32)
    h = f"scrypt$32768$8$1${base64.b64encode(salt).decode()}${base64.b64encode(key).decode()}"
    secret = base64.b32encode(sec.token_bytes(20)).decode()
    sql("INSERT INTO admins(username, password_hash, totp_secret, created_at) VALUES (?,?,?,?)", user, h, secret, int(time.time() * 1000))
    return secret


def totp(secret):
    import base64, hashlib, hmac, struct
    msg = struct.pack(">Q", int(time.time()) // 30)
    d = hmac.new(base64.b32decode(secret), msg, hashlib.sha1).digest()
    o = d[-1] & 15
    return str((struct.unpack(">I", d[o:o + 4])[0] & 0x7FFFFFFF) % 1000000).zfill(6)


def last_code():
    codes = re.findall(r"code for \S+: (\d{6})", Path(SERVER_LOG).read_text(encoding="utf-8"))
    return codes[-1] if codes else None


async def until_js(pg, js, ms):
    try: await pg.wait_for_function(js, timeout=ms); return True
    except Exception: return False


async def main():
    srv = start_server()
    ok = True
    def check(name, cond):
        nonlocal ok
        ok = ok and bool(cond)
        print(("PASS " if cond else "FAIL ") + name)
    try:
        async with async_playwright() as p:
            # CHROMIUM_PATH: use an already installed Chromium instead of Playwright's own download
            b = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None, args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
            if MOBILE:
                ctx = await b.new_context(viewport={"width": 844, "height": 390} if LANDSCAPE else {"width": 390, "height": 780}, device_scale_factor=3, is_mobile=True, has_touch=True,
                    user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
            else:
                ctx = await b.new_context(viewport={"width": 1280, "height": 760})
            pg = await ctx.new_page()
            pg.set_default_timeout(60000)          # software GL in CI is slow; screenshots can wait on a long frame
            logs = []
            pg.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
            pg.on("pageerror", lambda e: logs.append(f"PAGEERROR: {e}"))

            async def route(r):
                u = r.request.url
                if "cdn.jsdelivr.net/npm/cesium@1.145.0/Build/Cesium/" in u:
                    rel = u.split("/Build/Cesium/")[1].split("?")[0]; fp = CES + rel
                    if os.path.exists(fp):
                        body = open(fp, "rb").read()
                        if rel == "Cesium.js": body += MOCK.encode()
                        ct = "text/css" if fp.endswith(".css") else "application/json" if fp.endswith(".json") else "application/javascript"
                        await r.fulfill(body=body, content_type=ct, headers={"Access-Control-Allow-Origin": "*"}); return
                    await r.fulfill(status=404, body=""); return
                if u.startswith((ORIGIN, "blob:", "data:")): await r.continue_(); return
                await r.fulfill(status=404, body="")
            await pg.route("**/*", route)
            tag = "l" if LANDSCAPE else "m" if MOBILE else "d"

            # ---- landing as a guest: no flying before Gmail sign-in ----
            await pg.goto(ORIGIN + "/")
            await pg.wait_for_timeout(3000)
            await pg.screenshot(path=f"{SP}/t_{tag}0_start.png")
            if (ROOT / "assets" / "fonts" / "arkan" / "arkan-lyon-arabic-display-900.woff2").exists():   # optional licensed font
                check("landing font loaded", await pg.evaluate("document.fonts.check('900 40px \"Arkan Lyon Arabic Display\"')"))
            check("prices from the server (3,000 smallest)", "3,000" in await pg.inner_text("#landPacks"))
            check("15 free minutes after sign-in on the landing", "15" in await pg.inner_text("#ctaText"))
            if os.environ.get("SMOKE_DEBUG"): print(chr(10).join(logs)[:4000])
            check("sampler patched", await pg.evaluate("(()=>{try{return Cesium.GltfLoaderUtil.createSampler.toString().includes('maximumAnisotropy')}catch(e){return false}})()"))
            check("key not in page", "key=" not in await pg.content())
            # learn section: guided tours, the quiz and a verse
            check("landing lists the guided tours", await pg.locator("#landTours .tourCard").count() == 6)
            await pg.locator("#learn").scroll_into_view_if_needed()
            await pg.wait_for_timeout(500)
            await pg.screenshot(path=f"{SP}/t_{tag}0a_learn.png")
            await pg.click("#placeTabs [data-grp=world]")
            check("world places", await pg.locator(".pl.g-world").count() >= 6)
            await pg.locator("#pick").scroll_into_view_if_needed()
            await pg.screenshot(path=f"{SP}/t_{tag}0b_pick.png")
            # any town in the world, from the server's list
            await pg.fill("#landSearch", "paris")
            await pg.wait_for_function("document.querySelector('#places').innerText.includes('فەڕەنسا')", timeout=8000)
            check("landing search finds Paris, France", "فەڕەنسا" in await pg.inner_text("#places"))
            await pg.click("#placeTabs [data-grp=city]")
            await pg.click(".pl[data-id=slemani]")
            await pg.click("#btnStart")
            await pg.wait_for_selector("#gatePanel:not([hidden])", timeout=8000)
            check("guest is asked to sign in with Gmail", "Gmail" in await pg.inner_text("#gatePanel"))
            await pg.screenshot(path=f"{SP}/t_{tag}3_gate.png")

            # ---- sign in with Google (dev stand-in page) and fly ----
            await pg.click("#gateBtns .primary")
            await pg.wait_for_url(re.compile(r".*/dev/google.*"), timeout=8000)
            await pg.fill("#email", "smoke@gmail.com"); await pg.fill("#name", "Smoke Tester")
            await pg.click("#go")
            await pg.wait_for_url(re.compile(rf"^{re.escape(ORIGIN)}/(\?.*)?$"), timeout=8000)
            await pg.wait_for_timeout(2500)
            check("signed in: name in nav", "Smoke Tester" in await pg.inner_text("#acctName"))
            check("dock shows 15 free minutes", "15:00" in await pg.inner_text("#acctSub"))
            await pg.screenshot(path=f"{SP}/t_{tag}4_signedin.png")
            if MOBILE:
                # like iPhone/iPad Safari: no order-independent transparency, so Cesium sorts see-through things
                # (clouds, smoke, labels, rings) by distance; that sort used to stop rendering on the clouds
                await pg.evaluate("window.__asman.viewer.scene.view.oit.isSupported = () => false")
            await pg.click("#btnStart")
            # the take-off film: the Earth from space, then down onto the plane
            check("take-off film starts in space", await until_js(pg, "window.__asman.cine.active && window.__asman.cine.space > 0.5 && document.body.classList.contains('cine')", 8000))
            check("film names the place", len((await pg.inner_text("#cineName")).strip()) > 0)
            await pg.screenshot(path=f"{SP}/t_{tag}0c_space.png")
            check("film ends on the plane, flying", await until_js(pg, "!window.__asman.cine.active && window.__asman.S.running && !window.__asman.S.waiting && !document.body.classList.contains('cine')", 45000))
            await pg.wait_for_timeout(1500)
            # the place's label sits straight ahead, right behind the plane on screen: it fades out instead of riding on the plane
            check("label behind the plane fades out", await until_js(pg, "(()=>{const a=window.__asman, m=a.nameMarks.find(m=>m.text===a.S.place.name); return m && m.bb.show && m.a < 0.2})()", 8000))
            tj = await pg.evaluate("window.__tilesetJson || ''")
            check("tileset from server has Google links with session + key", "tile.googleapis.com" in tj and "session=MOCKSESSION" in tj and "key=" in tj)
            check("flying on the free minutes", await pg.evaluate("window.__asman.S.running && !window.__asman.S.gated"))
            check("free time in pill", "بەخۆڕایی" in await pg.inner_text("#timePill"))
            await pg.screenshot(path=f"{SP}/t_{tag}1_fly.png")
            if MOBILE:
                check("full-screen button on touch devices", await pg.is_visible("#btnFull"))
            check("first medal", await until_js(pg, "JSON.parse(localStorage.getItem('asman.medals') || '{}').first", 10000))
            # switching place with the film (GTA style): up above the plane, across, down onto the new one
            await pg.evaluate("window.__p0 = window.__asman.S.place; window.__asman.warpTo(window.__asman.PLACES[2])")
            check("place-switch film climbs high", await until_js(pg, "window.__asman.cine.active && window.__asman.cine.high", 8000))
            await pg.screenshot(path=f"{SP}/t_{tag}0d_switch.png")
            check("place-switch film lands on the new place", await until_js(pg, "!window.__asman.cine.active && !window.__asman.S.waiting && window.__asman.S.place === window.__asman.PLACES[2]", 40000))
            # a key skips it
            await pg.evaluate("window.__asman.warpTo(window.__p0)")
            await until_js(pg, "window.__asman.cine.active", 5000)
            await pg.keyboard.press("Space")
            check("a key skips the film", await until_js(pg, "!window.__asman.cine.active && !window.__asman.S.waiting && window.__asman.S.place === window.__p0", 12000))
            await pg.evaluate("window.__asman.optCine.checked = false")     # the rest of the run without films
            check("no verses on the map", await pg.evaluate("!('ayat' in window.__asman) && !document.querySelector('[data-ayat]')"))
            check("a new pilot starts at an airliner's top speed (950 km/h)", await pg.evaluate("Math.round(window.__asman.MAX_SPEED * 3.6) === 950 && window.__asman.SPEED.next.kmh === 1500"))
            # Google's logo + imagery credits (the mock tileset carries none, so add what the real one shows)
            await pg.evaluate("""(()=>{const cd=window.__asman.viewer.creditDisplay;
              cd.addStaticCredit(Cesium.GoogleMaps.getDefaultCredit()); cd.addStaticCredit(new Cesium.Credit('Imagery ©2026 Airbus, Landsat / Copernicus, Maxar Technologies', true));})()""")
            google_on_top = """(()=>{const b=document.querySelector('.cesium-viewer-bottom'); if(!b||b.parentElement!==document.body) return false;
              const g=[...b.querySelectorAll('img[alt=Google], .gmText')].find(e=>e.getBoundingClientRect().width>0); if(!g) return false;
              const r=g.getBoundingClientRect(); const top=document.elementFromPoint(r.left+r.width/2, r.top+r.height/2);
              const br=b.getBoundingClientRect(), d=[...b.querySelectorAll('.cesium-credit-textContainer > *')].find(e=>/Airbus/.test(e.textContent));
              const dr=d&&d.getBoundingClientRect();
              return b.contains(top) && d && dr.left>=0 && dr.right<=innerWidth+1 && dr.bottom<=innerHeight+1 && br.width>120 && r.right<=innerWidth+1})()"""
            check("Google logo (or 'Google Maps' when the image is blocked) + imagery credits visible above the HUD", await until_js(pg, google_on_top, 8000))
            check("Cesium ion logo hidden", await pg.evaluate("(()=>{const e=document.querySelector('.cesium-credit-logoContainer');return !e||getComputedStyle(e).display==='none'})()"))
            # free look
            if MOBILE:
                await pg.evaluate("""(()=>{const el=document.getElementById('world');
                  const ev=(t,x,y)=>el.dispatchEvent(new PointerEvent(t,{pointerId:7,pointerType:'touch',clientX:x,clientY:y,bubbles:true}));
                  ev('pointerdown',200,400); for(let i=1;i<=10;i++) ev('pointermove',200+i*12,400); ev('pointerup',320,400);})()""")
            else:
                await pg.mouse.move(640, 300); await pg.mouse.down(); await pg.mouse.move(900, 300, steps=8); await pg.mouse.up()
            await pg.wait_for_timeout(1500)
            check("free look button", not await pg.evaluate("document.getElementById('btnLook').hidden"))
            await pg.keyboard.press("KeyV")
            # dragging up looks up: the chase camera swings below the plane
            await pg.evaluate("window.__asman.look.tp = window.__asman.look.pitch = 30")
            await pg.wait_for_timeout(1000)
            check("look up puts the camera below the plane", await pg.evaluate(
                "(()=>{const a=window.__asman; return Cesium.Cartographic.fromCartesian(a.viewer.camera.positionWC).height < a.S.alt})()"))
            await pg.keyboard.press("KeyV")
            if MOBILE:
                # floating stick: it appears under the thumb and steers
                zone = await pg.evaluate("(()=>{const r=document.getElementById('stickZone').getBoundingClientRect();return [r.left+r.width*0.5, r.top+r.height*0.5]})()")
                await pg.evaluate(f"""(()=>{{const el=document.getElementById('stickZone');
                  const ev=(t,x,y)=>el.dispatchEvent(new PointerEvent(t,{{pointerId:9,pointerType:'touch',clientX:x,clientY:y,bubbles:true}}));
                  ev('pointerdown',{zone[0]},{zone[1]}); ev('pointermove',{zone[0]+30},{zone[1]});}})()""")
                check("floating stick steers", await pg.evaluate("window.__asman.touchIn.active && window.__asman.touchIn.x > 0.4"))
                await pg.screenshot(path=f"{SP}/t_{tag}1b_stick.png")
                await pg.evaluate(f"""(()=>{{const el=document.getElementById('stickZone');
                  el.dispatchEvent(new PointerEvent('pointerup',{{pointerId:9,pointerType:'touch',clientX:{zone[0]},clientY:{zone[1]},bubbles:true}}));}})()""")
            if LANDSCAPE:
                check("wider view when the phone is sideways", await pg.evaluate("window.__asman.viewer.camera.frustum.fov > 1.2"))
            # place switcher: open, search, jump
            await pg.click("#btnWarp")
            await pg.wait_for_selector("#warpPanel:not([hidden])")
            check("place list has many towns", await pg.locator("#warpList .wp").count() > 150)
            await pg.screenshot(path=f"{SP}/t_{tag}8_warp.png")
            await pg.fill("#warpSearch", "خورمال")      # typed without the Kurdish ڵ
            check("search finds Khurmal", "خورماڵ" in await pg.inner_text("#warpList"))
            await pg.click("#warpList .wp")
            await pg.wait_for_timeout(2500)
            check("jumped to Khurmal", await pg.evaluate("window.__asman.S.place.name === 'خورماڵ' && window.__asman.S.running && document.getElementById('warpPanel').hidden"))
            async def until(js, ms):
                try: await pg.wait_for_function(js, timeout=ms); return True
                except Exception: return False
            check("HUD says where we are", await until("['خورماڵ','بیارە','تەوێڵە'].includes(document.getElementById('placeName').textContent) && document.getElementById('placeSub').textContent.length > 0", 15000))
            # any town in the world through the server: typed in Latin letters
            await pg.evaluate("window.__ts0 = window.__asman.tileset")
            await pg.click("#btnWarp")
            await pg.fill("#warpSearch", "tokyo")
            check("world search in flight", await until("document.getElementById('warpList').innerText.includes('ژاپۆن')", 8000))
            await pg.screenshot(path=f"{SP}/t_{tag}8b_world.png")
            await pg.click("#warpList .wp")
            await pg.wait_for_timeout(2500)
            check("jumped to Tokyo", await pg.evaluate("Math.abs(window.__asman.S.lng - 139.7) < 0.2 && window.__asman.S.running"))
            check("world town names around", await until("window.__asman.world.marks.size > 3", 15000))
            check("a far jump builds a clean map (the old one is freed)", await pg.evaluate("window.__asman.tileset !== window.__ts0 && window.__ts0.isDestroyed()"))
            # in flight: a new map is loaded hidden and swapped in, the flight goes on
            await pg.evaluate("window.__ts1 = window.__asman.tileset")
            check("map refreshed in flight", await pg.evaluate("window.__asman.freshInFlight(true)") and await pg.evaluate(
                "window.__asman.tileset !== window.__ts1 && window.__ts1.isDestroyed() && window.__asman.tileset.show && window.__asman.S.running && !window.__asman.S.crashed"))
            await pg.screenshot(path=f"{SP}/t_{tag}8c_tokyo.png")
            # landing and take-off on the mock ground slab (300 m, away from the boxes)
            await pg.evaluate("window.__asman.warpTo({id:'t', group:'nature', name:'تاقی', note:'', lng:45.1, lat:35.3, alt:900, hdg:90})")
            await pg.wait_for_timeout(6000)
            await pg.evaluate("(()=>{const S=window.__asman.S; S.spawnT=S.t-10; S.alt=S.ground+2.5; S.pitch=-3; S.roll=0; S.speed=60; S.throttle=0.05;})()")
            check("soft touch-down lands", await until("window.__asman.S.onGround && !window.__asman.S.crashed", 30000))
            check("landing grade shown", await until("!document.getElementById('landCard').hidden && /\\d/.test(document.getElementById('landScore').textContent)", 5000))
            await pg.screenshot(path=f"{SP}/t_{tag}9_landed.png")
            await pg.evaluate("window.__asman.S.throttle = 1")
            await pg.keyboard.down("ArrowUp")
            await until("(()=>{const S=window.__asman.S; return S.crashed || (!S.onGround && S.alt - S.ground > 5)})()", 40000)
            await pg.keyboard.up("ArrowUp")
            check("take-off again", await pg.evaluate("(()=>{const S=window.__asman.S; return !S.onGround && !S.crashed && S.alt - S.ground > 5})()"))
            # autopilot: Z holds height and heading, the stick takes over again
            await pg.keyboard.press("KeyZ")
            check("autopilot on", await until("document.getElementById('apPill').getAttribute('aria-pressed') === 'true'", 5000))
            alt0 = await pg.evaluate("window.__asman.S.alt")
            await pg.wait_for_timeout(3000)
            check("autopilot holds the height", abs(await pg.evaluate("window.__asman.S.alt") - alt0) < 60)
            await pg.keyboard.down("ArrowLeft"); await pg.wait_for_timeout(400); await pg.keyboard.up("ArrowLeft")
            check("the stick switches the autopilot off", await until("document.getElementById('apPill').getAttribute('aria-pressed') === 'false'", 5000))
            # a famous landmark: fly close and it is discovered, with a short fact
            await pg.evaluate("window.__asman.warpTo({id:'s', group:'nature', name:'ئەمنە سورەکە', note:'', lng:45.4256, lat:35.5622, alt:1900, hdg:0})")
            check("landmark discovered", await until("JSON.parse(localStorage.getItem('asman.sights') || '{}').amna && !document.getElementById('stamp').hidden", 30000))
            await pg.screenshot(path=f"{SP}/t_{tag}9b_landmark.png")
            # time of day: night with city lights, sunset
            await pg.evaluate("window.__asman.setTod('night')")
            check("night", await until("window.__asman.ENV.night > 0.6", 15000))
            await pg.screenshot(path=f"{SP}/t_{tag}10_night.png")
            await pg.evaluate("window.__asman.setTod('sunset')")
            check("sunset glow", await until("window.__asman.ENV.dusk > 0.3 && window.__asman.ENV.night < 0.2", 15000))
            await pg.screenshot(path=f"{SP}/t_{tag}11_sunset.png")
            await pg.evaluate("window.__asman.setTod('day')")
            # live weather through our server (the dev mock is rain under 85 % cloud)
            check("live weather", await until("window.__asman.weather.data && window.__asman.weather.data.kind === 'rain' && window.__asman.ENV.rain > 0.2", 25000))
            check("weather shown in the HUD", "MET Norway" in await pg.inner_text("#wxLine"))
            # top speed grows with flying time (counted by the server): 30 h unlock every level up to 5000 km/h
            sql("UPDATE users SET flown_s = ? WHERE email = 'smoke@gmail.com'", 30 * 3600)
            await pg.evaluate("window.__asman.doTick(false)")
            check("flying time unlocks 5000 km/h", await until("window.__asman.SPEED.kmh === 5000 && Math.round(window.__asman.MAX_SPEED * 3.6) === 5000", 10000))
            check("new top speed announced", "خێرایی نوێ" in await pg.inner_text("#medal"))
            await pg.screenshot(path=f"{SP}/t_{tag}11b_speed.png")
            # the sound barrier: a boom and its medal
            await pg.evaluate("(()=>{const S=window.__asman.S; S.speed=330; S.throttle=0.6;})()")
            check("sonic boom medal", await until("JSON.parse(localStorage.getItem('asman.medals') || '{}').boom", 30000))
            await pg.evaluate("(()=>{const S=window.__asman.S; S.speed=80; S.throttle=0.2; S.pitch=0; if (S.ground !== null) S.alt=Math.max(S.alt, S.ground+400);})()")
            await pg.screenshot(path=f"{SP}/t_{tag}12_rain.png")
            # quick settings: smoke and radar
            await pg.click("#btnQuick")
            check("quick settings open", await pg.is_visible("#quick"))
            await pg.screenshot(path=f"{SP}/t_{tag}13_quick.png")
            await pg.click("#quick [data-smoke]")
            await pg.click("#quick [data-wx]")
            check("smoke on, weather off", await pg.evaluate("document.querySelector('#quick [data-smoke]').getAttribute('aria-pressed') === 'true' && !window.__asman.weather.on"))
            await pg.click("#btnQuick")
            check("radar on screen", await pg.is_visible("#radarBox"))
            await pg.wait_for_timeout(2500)
            await pg.screenshot(path=f"{SP}/t_{tag}14_smoke.png")
            # radio: stations by group, play / stop, any station through the server's search (mocked)
            await pg.click("#btnQuick"); await pg.click("#qRadio")
            check("radio opens from the quick menu", await pg.is_visible("#radioPop") and await pg.locator("#radioTabs button").count() == 4)
            check("Quran stations listed first", await pg.locator("#radioList button").count() >= 6)
            check("no separate Islamic radio tab", "ئیسلامی" not in await pg.inner_text("#radioTabs"))
            await pg.click("#radioTabs button:nth-child(2)")
            kurd = await pg.inner_text("#radioList")
            check("Kurdish stations: Rudaw and AVA", "ڕووداو" in kurd and "ئاڤا" in kurd)
            await pg.click("#radioList button:first-child")
            check("picking a station plays it", await pg.evaluate("window.__asman.radio.cur.url === 'https://radio.rudaw.net/stream/live' && localStorage.getItem('asman.radioOn') === '1'"))
            await pg.screenshot(path=f"{SP}/t_{tag}14c_radio.png")
            await pg.click("#radioTabs button:nth-child(4)")
            await pg.fill("#radioSearch", "quran")
            check("world radio search through the server", await until("document.getElementById('radioList').innerText.includes('Mock Quran Radio')", 8000))
            await pg.click("#radioStop")
            check("radio stopped", await pg.evaluate("!window.__asman.radio.on && document.getElementById('radioPill').hidden && localStorage.getItem('asman.radioOn') === '0'"))
            await pg.click("#radioClose")
            # live TV over Makkah: a button near the Haram opens the official channel; closing it stops the auto-open
            prev = await pg.evaluate("window.__asman.S.place.id || ''")
            await pg.evaluate("window.__asman.warpTo(window.__asman.PLACES.find(p => p.id === 'makkah'))")
            check("near the Haram: live TV button", await until("!document.getElementById('tvChip').hidden && document.getElementById('tvChipText').textContent.includes('مەککە')", 20000))
            await pg.click("#tvChip")
            check("live TV opens with the channel's live video", await until("!document.getElementById('tvBox').hidden && (document.querySelector('#tvFrame iframe') || {src: ''}).src.includes('/embed/mockLive001')", 8000))
            await pg.screenshot(path=f"{SP}/t_{tag}14d_tv.png")
            await pg.click("#tvClose")
            check("TV closed, button back", await pg.evaluate("document.getElementById('tvBox').hidden && !document.getElementById('tvChip').hidden && localStorage.getItem('asman.tv') === '0'"))
            await pg.evaluate("window.__asman.warpTo(window.__asman.PLACES.find(p => p.id === 'madinah'))")
            check("near the Prophet's Mosque: its own channel", await until("!document.getElementById('tvChip').hidden && document.getElementById('tvChipText').textContent.includes('مەدینە')", 20000))
            await pg.evaluate(f"window.__asman.warpTo(window.__asman.PLACES.find(p => p.id === '{prev}') || window.__asman.PLACES[1])")
            check("leaving: no TV button", await until("document.getElementById('tvChip').hidden && document.getElementById('tvBox').hidden", 20000))
            # pilot log with medals
            await pg.click("#btnQuick"); await pg.click("#qLog")
            await pg.wait_for_selector("#logPanel:not([hidden])")
            check("pilot log shows won medals", await pg.locator("#logBody .md.won").count() >= 2)
            await pg.screenshot(path=f"{SP}/t_{tag}14b_log.png")
            await pg.click("[data-close=logPanel]")
            # cockpit display
            await pg.click("#btnCam"); await pg.click("#btnCam")
            await pg.wait_for_timeout(800)
            check("cockpit display", await pg.is_visible("#cockpit") and await pg.is_visible("#pfd"))
            check("Google credit not covered by the cockpit panel", await pg.evaluate(google_on_top))
            await pg.screenshot(path=f"{SP}/t_{tag}15_cockpit.png")
            await pg.click("#btnCam")
            await pg.wait_for_timeout(1500)
            check("fly-by camera parks beside the path", await pg.evaluate(
                "(()=>{const a=window.__asman; return a.S.view === 3 && Cesium.Cartesian3.distance(a.viewer.camera.positionWC, Cesium.Cartesian3.fromDegrees(a.S.lng, a.S.lat, a.S.alt)) > 30})()"))
            await pg.screenshot(path=f"{SP}/t_{tag}15b_flyby.png")
            # photo mode
            await pg.click("#btnPhoto")
            check("photo mode", await pg.is_visible("#photoBar") and await pg.evaluate("document.body.classList.contains('photo')"))
            check("Google credit stays in photo mode", await pg.evaluate(google_on_top))
            await pg.screenshot(path=f"{SP}/t_{tag}16_photo.png")
            await pg.click("#phExit")
            # hangar: switch to the helicopter in red with own text
            await pg.click("#btnQuick"); await pg.click("#qHangar")
            await pg.wait_for_selector("#hangarPanel:not([hidden])")
            await pg.click("#hgKind [data-kind=heli]")
            await pg.click("#hgColors .sw:nth-child(3)")
            await pg.fill("#hgText", "کوردستان")
            await pg.screenshot(path=f"{SP}/t_{tag}17_hangar.png")
            await pg.click("#hgSave")
            check("helicopter chosen", await until("window.__asman.craft === 'heli' && window.__asman.livery.color === '#e8382f'", 15000))
            await pg.wait_for_timeout(3000)
            await pg.screenshot(path=f"{SP}/t_{tag}18_heli.png")
            check("helicopter flies", await pg.evaluate("window.__asman.S.running && !window.__asman.S.crashed"))
            # nickname
            await pg.click("#btnQuick"); await pg.click("#qNick")
            await pg.wait_for_selector("#nickPanel:not([hidden])")
            await pg.fill("#nickInput", "هەڵۆ_تاقی")
            await pg.click("#nickSave")
            await pg.wait_for_selector("#nickMsg.ok", timeout=8000)
            check("nickname saved", "هەڵۆ_تاقی" in await pg.inner_text("#nickMsg"))
            await pg.wait_for_timeout(1200)
            # ring race: the menu, then fly through all ten rings (the plane is put just before each one)
            await pg.click("#btnChat")
            await pg.click("#btnRace")
            await pg.wait_for_selector("#racePanel:not([hidden])")
            check("race menu with today's race", "ئەمڕۆ" in await pg.inner_text("#raceBody"))
            await pg.screenshot(path=f"{SP}/t_{tag}20_races.png")
            await pg.click("[data-close=racePanel]")
            await pg.evaluate("window.__asman.startRace('city', window.__asman.PLACES[0])")
            check("race counts down", await until("window.__asman.race.on && window.__asman.race.state === 'go'", 75000))
            check("race HUD", await pg.is_visible("#raceHud"))
            await pg.screenshot(path=f"{SP}/t_{tag}21_race.png")
            for i in range(10):
                await pg.evaluate(f"""(()=>{{const a=window.__asman, S=a.S, r=a.race.rings[{i}], h=r.hdg*Math.PI/180, cl=Math.cos(r.lat*Math.PI/180);
                  if ({i}===9) a.race.goT = S.t - 40;   // headless frames are slow; make it a plausible time
                  S.lat = r.lat - (70*Math.cos(h))/6378137*180/Math.PI; S.lng = r.lng - (70*Math.sin(h))/(6378137*cl)*180/Math.PI;
                  S.alt = r.alt; S.hdg = r.hdg; S.pitch = 0; S.roll = 0; S.speed = 120; a.race.prev = null;}})()""")
                if not await until(f"window.__asman.race.next > {i}", 15000): break
            check("all rings passed, race finished", await until("window.__asman.race.state === 'done' && !document.getElementById('racePanel').hidden", 15000))
            check("time on the leaderboard", await until("document.getElementById('raceBody').innerText.includes('هەڵۆ_تاقی')", 10000))
            await pg.screenshot(path=f"{SP}/t_{tag}22_finish.png")
            await pg.click("#raceBody .row2 .btn:last-child")
            check("back to free flight", await until("!window.__asman.race.on && document.getElementById('racePanel').hidden", 5000))
            # guided tour: the learn panel, start a tour, reach its first stop (the plane is put next to it)
            await pg.click("#btnChat"); await pg.click("#btnTours")
            await pg.wait_for_selector("#tourPanel:not([hidden])")
            check("learn panel: quiz and tours", await pg.locator("#tourBody .tourCard").count() >= 5 and await pg.locator("#tourBody .raceCard").count() == 2)
            await pg.screenshot(path=f"{SP}/t_{tag}23_learn.png")
            await pg.click("#tourBody .tourCard >> nth=0")
            check("tour started", await until("window.__asman.tour.on && window.__asman.S.running && !window.__asman.S.waiting && !document.getElementById('tourHud').hidden", 30000))
            await pg.evaluate("""(()=>{const a=window.__asman, st=a.tour.def.stops[0]; a.S.lng=st[1]; a.S.lat=st[2]+0.004; a.S.speed=60;})()""")
            check("first stop reached", await until("window.__asman.tour.next === 1", 15000))
            check("its story is told", await until("document.getElementById('noteText').textContent.includes('هاملتۆن لە ساڵانی')", 25000))
            await pg.screenshot(path=f"{SP}/t_{tag}24_tour.png")
            await pg.click("#tourQuit")
            check("tour stopped", await pg.evaluate("!window.__asman.tour.on && document.getElementById('tourHud').hidden"))
            # "where is this?": names hidden, four choices; right, wrong, right, right, right
            await pg.evaluate("window.__asman.startQuiz(true)")
            check("quiz round with four choices", await until("window.__asman.quiz.on && document.querySelectorAll('#quizOpts button').length === 4 && !window.__asman.S.waiting", 30000))
            check("names hidden during a question", await pg.evaluate("document.getElementById('placeName').textContent === '؟' && !document.getElementById('optNames').checked"))
            await pg.screenshot(path=f"{SP}/t_{tag}25_quiz.png")
            for i in range(5):
                await until(f"window.__asman.quiz.k === {i} && document.querySelectorAll('#quizOpts button:not([disabled])').length === 4 && !window.__asman.S.waiting", 30000)
                await pg.evaluate(f"""(()=>{{const q=window.__asman.quiz, r=q.rounds[q.k], want={i}===1 ? r.opts.find(o=>o!==r.target)[0] : r.target[0];
                  [...document.querySelectorAll('#quizOpts button')].find(b=>b.textContent===want).click();}})()""")
                if i == 0:
                    check("a right answer scores and names come back", await pg.evaluate("window.__asman.quiz.score > 100 && document.getElementById('optNames').checked"))
                await pg.click("#quizNext")
            check("quiz result with share marks", await until("!document.getElementById('tourPanel').hidden && document.querySelector('.quizMarks') && document.querySelector('.quizMarks').textContent === '🟩🟥🟩🟩🟩'", 15000))
            await pg.screenshot(path=f"{SP}/t_{tag}26_quizdone.png")
            await pg.click("#tourBody .row2 .btn:last-child")
            check("quiz medal, names restored", await pg.evaluate("JSON.parse(localStorage.getItem('asman.medals') || '{}').quiz && document.getElementById('optNames').checked && !window.__asman.quiz.on"))
            # online play: a private room by code (nobody sees everybody any more)
            await pg.click("#btnChat"); await pg.click("#btnFriends")
            await pg.wait_for_selector("#friendsPanel:not([hidden])")
            check("friends panel opens on 'friends only'", await pg.evaluate("window.__asman.mp.mode") == "friends")
            await pg.click("#modeSeg [data-mode=room]")
            code = (await pg.inner_text("#roomCode")).strip()
            check("private room with a code", re.fullmatch(r"[A-HJ-NP-Z2-9]{6}", code) is not None)
            await pg.screenshot(path=f"{SP}/t_{tag}19a_room.png")
            await pg.click("[data-close=friendsPanel]")
            # a second connection plays another plane 180 m to the east, first in public mode: not seen
            await pg.evaluate("""(()=>{const ws=new WebSocket(location.origin.replace('http','ws')+'/api/mp'); window.__ghost=ws;
              ws.onopen=()=>{ws.send(JSON.stringify({t:'me',m:'public',c:'#ff3b30',sc:'#ffffff',k:'plane'}));
                window.__ghostT=setInterval(()=>{const S=window.__asman.S; ws.send(JSON.stringify({t:'st',x:S.lng+0.002,y:S.lat,z:S.alt+20,h:S.hdg,p:0,r:0,v:S.speed,s:1}));},200);};})()""")
            await pg.wait_for_timeout(2500)
            check("a public plane is not seen from a private room", await pg.evaluate("window.__asman.mp.peers.size === 0"))
            await pg.evaluate("window.__ghost.send(JSON.stringify({t:'me',m:'room',room:'" + code + "',c:'#ff3b30',sc:'#ffffff',k:'plane'}))")
            check("another player in the room shows up", await until("[...window.__asman.mp.peers.values()].some(p => p.cur && p.nick)", 20000))
            await pg.wait_for_timeout(2500)
            await pg.screenshot(path=f"{SP}/t_{tag}19_peer.png")
            # a ready-made chat line from them
            await pg.evaluate("window.__ghost.send(JSON.stringify({t:'say',k:0}))")
            check("chat line from another player", await until("document.getElementById('chatFeed').innerText.includes('سڵاو')", 8000))
            await pg.screenshot(path=f"{SP}/t_{tag}19b_chat.png")
            # fly to a friend: the list, then a jump to just behind them
            await pg.click("#btnChat")
            await pg.screenshot(path=f"{SP}/t_{tag}19c_social.png")
            await pg.click("#btnFriends")
            check("friends panel lists the plane in the room", await until("document.querySelectorAll('#friendsList .frRow .go').length > 0", 10000))
            await pg.screenshot(path=f"{SP}/t_{tag}19d_friends.png")
            await pg.click("#friendsList .frRow .go")
            check("flew to the friend", await until("window.__asman.S.place.name.startsWith('لای') && window.__asman.S.running && !window.__asman.S.waiting", 15000))
            # hidden works both ways: nobody sees us and we see nobody
            await pg.evaluate("window.__asman.setVisible(false)")
            await pg.wait_for_timeout(2500)
            check("hidden: the other player is gone", await pg.evaluate("window.__asman.mp.peers.size === 0"))
            await pg.evaluate("window.__asman.setVisible(true)")
            check("visible again: they are back", await until("[...window.__asman.mp.peers.values()].some(p => p.cur)", 15000))
            # now it flies straight into us
            await pg.evaluate("""clearInterval(window.__ghostT); window.__ghostT=setInterval(()=>{const S=window.__asman.S;
              S.speed=0; S.pitch=0; S.vs=0; S.spawnT=S.t-10;   // hover, past the spawn protection (headless time runs slowly)
              window.__ghost.send(JSON.stringify({t:'st',x:S.lng,y:S.lat,z:S.alt,h:S.hdg,p:0,r:0,v:0}));},150)""")
            check("planes collide", await until("window.__asman.S.crashed", 20000))
            await pg.evaluate("clearInterval(window.__ghostT); window.__ghost.close()")
            await pg.click("#btnRetry")
            await pg.wait_for_timeout(3000)
            if not MOBILE:
                for _ in range(3): await pg.keyboard.press("KeyF")
                await pg.wait_for_timeout(1500)
                await pg.screenshot(path=f"{SP}/t_{tag}2_winter.png")

            # ---- buy credit ----
            sql("UPDATE users SET free_left_s = 1")
            await pg.wait_for_selector("#gatePanel:not([hidden])", timeout=20000)
            await pg.click("#gateBtns .primary")
            await pg.wait_for_selector("#shopPanel:not([hidden])")
            check("three packages", await pg.locator("#packs .pack").count() == 3)
            await pg.screenshot(path=f"{SP}/t_{tag}5_shop.png")
            await pg.click("#packs .pack button[data-pkg=p10]")
            await pg.wait_for_url(re.compile(r".*/dev/wayl/.*"), timeout=8000)
            await pg.click("#pay")
            await pg.wait_for_url(re.compile(rf"^{re.escape(ORIGIN)}/(\?.*)?$"), timeout=8000)
            await pg.wait_for_selector("#shopMsg.ok", timeout=15000)
            check("credit added message", "10,500" in await pg.inner_text("#shopMsg"))
            await pg.screenshot(path=f"{SP}/t_{tag}6_paid.png")
            await pg.click("[data-close=shopPanel]")
            check("credit chip in nav", "10,4" in await pg.inner_text("#btnShop") or "10,5" in await pg.inner_text("#btnShop"))
            await pg.click("#btnAcct")
            await pg.wait_for_selector("#accountPanel:not([hidden])")
            await pg.wait_for_timeout(500)
            check("payment in history", "دراوە" in await pg.inner_text("#histList"))
            await pg.screenshot(path=f"{SP}/t_{tag}7_account.png")

            # ---- admin panel (desktop) ----
            if not MOBILE:
                secret = make_admin("owner", "smoke-admin-password-1")
                ap = await ctx.new_page()
                ap.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
                ap.on("pageerror", lambda e: logs.append(f"PAGEERROR: {e}"))
                await ap.goto(ORIGIN + "/admin")
                await ap.fill("#fLogin [name=username]", "owner")
                await ap.fill("#fLogin [name=password]", "smoke-admin-password-1")
                await ap.fill("#fLogin [name=code]", totp(secret))
                await ap.click("#fLogin button[type=submit]")
                await ap.wait_for_selector("#app:not([hidden])", timeout=8000)
                await ap.wait_for_selector(".kpi", timeout=8000)
                check("admin dashboard shows revenue", "10,000" in await ap.inner_text("#kpis"))
                await ap.screenshot(path=f"{SP}/t_admin1_dash.png", full_page=True)
                await ap.click("#tabs [data-tab=users]")
                await ap.wait_for_selector("#uTable tbody tr")
                await ap.click("#uTable tbody tr")
                await ap.wait_for_selector("#drawer:not([hidden])")
                check("user drawer lists the payment", "10,000" in await ap.inner_text("#dPays"))
                await ap.screenshot(path=f"{SP}/t_admin2_user.png")
                await ap.click("#dClose")
                await ap.click("#tabs [data-tab=settings]")
                await ap.wait_for_selector("#pricePreview div")
                await ap.screenshot(path=f"{SP}/t_admin3_settings.png", full_page=True)
                await ap.click("#tabs [data-tab=pays]")
                await ap.wait_for_selector("#pTable tbody tr")
                await ap.click("#tabs [data-tab=audit]")
                await ap.wait_for_selector("#aTable tbody tr")
                check("audit has the login", "چوونەژوورەوە" in await ap.inner_text("#aTable"))

            check("no render errors", await pg.evaluate("window.__asman.renderFails === 0"))
            errs = [l for l in logs if ("error" in l.lower() or "PAGEERROR" in l or "content security" in l.lower())
                    and "GL Driver" not in l and "404" not in l and "Failed to load resource" not in l]
            check("no page errors / CSP violations", not errs)
            if errs: print("\n".join(errs)[:3000])
            await b.close()
    finally:
        srv.kill()
    print("ALL PASS" if ok else "SOME CHECKS FAILED")
    sys.exit(0 if ok else 1)

if __name__ == "__main__":
    asyncio.run(main())
