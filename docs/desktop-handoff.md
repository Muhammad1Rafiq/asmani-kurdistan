# Desktop app (Unreal Engine 5.8): handoff

> **بۆ خاوەنی پرۆژە:** ئەم فایلە ڕێنماییە بۆ Gemini (یان هەر یاریدەدەرێکی تر) کە کاری ئەپی کۆمپیوتەر لە
> شوێنی وەستانی Claude ـەوە بەردەوام بکات. پێی بڵێ: «سەرەتا `CLAUDE.md` و `docs/desktop-handoff.md` بخوێنەوە،
> پاشان قۆناغی ٢ لە بەشی 6 دەست پێ بکە.»

The rest of this file is written for the AI that continues the work. Read `CLAUDE.md` first: it describes
the web game, the server, the money rules and the owner's requirements. **Every one of them also applies to
the desktop app.** Reply to the owner in Sorani Kurdish; code, comments and commits stay in English.

![Halabja in the desktop app with Google's real 3D map](img/desktop-halabja.jpg)

---

## 1. Goal

Port the web game (`src/template.html`, ~7,200 lines) to a Windows desktop app in Unreal Engine 5.8, in
phases. The game itself lives in `desktop/`, a normal UE C++ project. It uses **Cesium for Unreal**
for Google Photorealistic 3D Tiles and **the same server** (`server/`) as the web game for accounts,
free minutes, credit (Wayl), metered time and the Google map session.

Hard rules (from the owner, see CLAUDE.md "Owner's requirements"):

1. **The Google Maps key never ships in the app.** Only the server makes the billed root request
   (`POST /api/tiles/session`). The app gets the rewritten root JSON with absolute tile links.
2. **Sign-in is Gmail only**, through the server (no passwords). Done: see section 3.
3. **Time and credit are counted by the server** (`POST /api/flight/tick` every 10 s while flying).
   Never trust or count credit in the app.
4. **Google's attribution must stay visible** (Cesium's on-screen credits, bottom left). Never hide it
   and never put UI over it.
5. Sorani UI, right to left. Smooth handling like an airliner (same numbers as the web).
6. No Qur'an verses or hadiths written on the map in flight (requirement 24). **Note:**
   `server/src/activities.js` (`BILLBOARDS`, uncommitted, not written by Claude) and
   `desktop/Source/AsmaniKurdistan/Activities/HologramBillboardActor.*` put verses on the map. Ask the
   owner before using them; the web game removed exactly this.
7. Google allows 12,000 tile requests per minute for **all players together** (server/src/tiles.js).
   The desktop app must not use much more than a web player. See phase 2, task "tile budget".

## 2. What is done (phase 1, by Claude, 2026-10-14)

### Build fixes (why the app did not open)

| Error | Cause | Fix |
|---|---|---|
| `The game module 'AsmaniKurdistan' could not be found` | `.uproject` was saved as UTF-16; UnrealBuildTool's JSON reader failed. No `Target.cs` files | `.uproject` is UTF-8 now; `Source/AsmaniKurdistan.Target.cs` + `AsmaniKurdistanEditor.Target.cs` added |
| `Missing plugin CesiumForUnreal` | not installed | Cesium for Unreal **v2.30.0 for UE 5.8** in `desktop/Plugins/CesiumForUnreal/` (from GitHub releases, git-ignored, ~1.2 GB) |
| `Missing plugin WebSockets` | in UE 5.8 WebSockets is an engine module, not a plugin | removed from the plugin list (the module is still in `Build.cs`) |
| crash/ensure on `r.TranslucencyLightingVolumeDim` | renamed in UE 5.7 | `r.TranslucencyLightingVolume.Dim` |
| build: `NetFxSDK not found` | .NET Framework 4.8 SDK missing in VS Build Tools | installed |
| build: `C1076 internal heap limit` | 6 parallel compiles ran out of RAM | always build with `-MaxParallelActions=2` (also in `Saved/UnrealBuildTool/BuildConfiguration.xml`, which is not in git) |
| whole screen white | Cesium's sun is real sunlight (lux) | `r.DefaultFeature.AutoExposure.ExtendDefaultLuminanceRange=True` |
| red "Cached lighting in Lumen … clipped" | exposure ~EV 12.5 outside Lumen's default range | `r.EyeAdaptation.CachedLightingPreExposure=8` |

### Server (security-sensitive; covered by `server/test/api.test.js`, all 26 tests pass)

`server/src/desktop.js`: **desktop sign-in** with a loopback redirect + PKCE (RFC 8252):

1. App: random `verifier`, `challenge = base64url(sha256(verifier))`, listens on `127.0.0.1:<port>`
   (one of `DESKTOP_PORTS` 47615–47619), opens the system browser at
   `/api/auth/desktop/start?c=<challenge>&p=<port>`.
2. Server stores `{challenge, port}` (memory, 10 min) under a random state in cookie `dsk`, redirects to the
   normal Google sign-in. The Google callback (`routes-auth.js`) calls `finishDesktopLogin()`, which makes a
   one-time code and redirects the browser to `http://127.0.0.1:<port>/asman/done?code=…`.
3. App posts `{code, verifier}` to `/api/auth/desktop/token` and gets `{cookie, token}`: a normal 30-day
   session (`issueSession()` in `app.js`). The app sends it as a `Cookie` header from then on.

A stolen start link is useless (the code only goes to the victim's own 127.0.0.1, and needs the
verifier). A wrong verifier burns the code. Do not weaken any of this.

### Unreal code (`desktop/Source/AsmaniKurdistan/`)

| File | What |
|---|---|
| `Net/AsmaniSettings.h` | Project setting `ServerOrigin` (Config/DefaultGame.ini, default `https://example.com`) |
| `Net/AsmaniBackend.*` | `UGameInstanceSubsystem`: HTTP to our server with Origin + JSON (the server's CSRF rule), keeps the `did`/`sid` cookies (Saved/Asman/cookies.txt), `/api/me`, sign-in (HTTPServer module on 127.0.0.1, BCrypt SHA-256), `/api/tiles/session`, `/api/flight/tick`, shop opens the website |
| `Flight/AsmaniFlightModel.*` | **Line-by-line port of `physics()`, `touchDown()`, `groundRoll()`, `resetTo()`** from the web game. Same constants. Change both together |
| `Flight/AsmaniPlaces.cpp` | `PLACES` (same order as the web) |
| `Flight/AsmaniPlanePawn.*` | The plane: geodetic state → Unreal through the Cesium georeference every frame; ground = line trace against Cesium's physics meshes; chase cameras (near/far) with the web's lag + cockpit; keys like the web (arrows, W/S, A/D, C, V, Q/E, wheel, left-drag look, R); gamepad |
| `Flight/AsmaniGameMode.*` | Flow: menu → session from server → fly → heartbeat every 10 s → menu when out of time. Spawns `ACesiumSunSky` (sun at the place's local late morning) |
| `UI/AsmaniWidgets.*` | Slate UI (no UMG assets): menu (account, credit, sign-in, shop, places by group) and HUD (speed, altitude, AGL, heading, throttle, view, notices). RTL; the engine font shapes Arabic script |
| `Geospatial/AsmaniGeospatialSubsystem.*` | Georeference (Cesium's default one) + the Google tileset; `InitializeGeospatialWorld(rootUrl, referer)` |
| `Activities/*` | Written earlier by someone else (races, tours, events, billboards). Compiles, **not wired into the game yet** |

Content: `desktop/Tools/setup_assets.py` (run once with the editor's Python commandlet, see section 4)
made `/Game/Maps/Flight` (empty level, the game spawns everything) and imported
`assets/plane/plane_livery.glb` → `/Game/Aircraft/plane_livery/...` (body static mesh + 2 propeller
skeletal meshes with spin animations). The mesh needs `MeshRotationOffset = (0,-90,0)` (nose was +Y).

Tested by Claude: build, menu text and RTL, sign-in end to end against a dev server, flight start,
**real Google tiles over Halabja with the Referer**, ground height (AGL), banking/turning direction,
cockpit view. Not tested: landing/crash on real ground, out-of-credit gate on the real server,
packaged (Shipping) build.

## 3. Things that cost time (do not repeat them)

- **Cesium drops request headers for a `file://` root.** Child tile requests then go to Google without
  the `Referer` the key is restricted to → 403. That is why the root is served by the app itself at
  `http://127.0.0.1:47620-47624/asman/root/<n>/root.json` (`UAsmaniBackend::ServeRoot`).
- **Cesium copies the root URL's `?query` onto every child URL**; Google answers 400 to unknown
  parameters. Put versions in the path, never in a query.
- Do not call `FHttpServerModule::StopAllListeners()` while the root server is needed (unbind routes only).
- Google tiles need `Referer: https://example.com/` (`UAsmaniBackend::TileReferer()`), set through
  `ACesium3DTileset::SetRequestHeaders`. Never add our session cookie to the tileset headers: it would
  be sent to Google.
- `FRotator(Pitch, Yaw, Roll)` in Cesium's East-South-Up frame: `Yaw = heading − 90`, roll + = right wing
  down (same as the web's `S.roll`). For the camera roll use `FRotator(0,0,r).Quaternion()`, not
  `FQuat(Forward, r)` (opposite sign).
- **Quote URLs in Unreal `.ini` files** (`ServerOrigin="https://example.com"`): an unquoted `//` starts a
  comment, the value became `https:` and every request went to `https:/api/...` ("no connection").
- `UE_LOG` inside an `if` without braces breaks a following `else` (macro).
- The Slate menu is not focusable: `FInputModeUIOnly` without `SetWidgetToFocus`.
- Port 3000 on the owner's PC is often taken by an old dev server: use your own port **and set
  `PUBLIC_ORIGIN` to it**, or the server's CSRF check rejects the app (Origin must equal PUBLIC_ORIGIN).
- `ACesium3DTileset` is an actor (not a component). Several method names in the earlier code did not
  exist: check `desktop/Plugins/CesiumForUnreal/Source/CesiumRuntime/Public/*.h` before using an API.
- Cesium logs `EnumProperty FCesiumMetadataPropertyStatisticValue::Semantic is not initialized properly`:
  a harmless bug in the plugin itself.

## 4. Build, run, test

```bash
# build (editor target; close the editor/game first)
"C:\Program Files\Epic Games\UE_5.8\Engine\Build\BatchFiles\Build.bat" AsmaniKurdistanEditor Win64 Development -Project="C:\dev\asmani-kurdistan\desktop\AsmaniKurdistan.uproject" -WaitMutex -NoHotReloadFromIDE -MaxParallelActions=2

# one-time assets (level + plane), only if Content/ is missing them
set ASMAN_GLB=C:\dev\asmani-kurdistan\assets\plane\plane_livery.glb
"C:\Program Files\Epic Games\UE_5.8\Engine\Binaries\Win64\UnrealEditor-Cmd.exe" "C:\dev\asmani-kurdistan\desktop\AsmaniKurdistan.uproject" -run=pythonscript -script="C:\dev\asmani-kurdistan\desktop\Tools\setup_assets.py" -unattended -nosplash -nullrhi

# server tests (must stay green)
cd server && npm test
```

Run the game against a local dev server (mocks: Google login, Wayl; the map is a fake tileset, so you
see only sky):

1. Start a dev server on a free port with a matching origin, e.g. an env file containing
   `PUBLIC_ORIGIN=http://localhost:3002`, `PORT=3002`, `DB_PATH=<temp>/desk.db`, then
   `node --env-file=server/.env.dev --env-file=<that file> server/src/index.js`.
2. `UnrealEditor.exe "<repo>\desktop\AsmaniKurdistan.uproject" -game -windowed -ResX=1280 -ResY=720 -AsmaniServer=http://localhost:3002 -AsmaniNoBrowser`
3. Click "چوونەژوورەوە بە Gmail". With `-AsmaniNoBrowser` the sign-in URL is written to
   `desktop/Saved/Logs/AsmaniKurdistan.log` (`[Asmani] sign-in URL:`). Play the browser's part with curl
   and a cookie jar: GET that URL → GET `/api/auth/google/start` (take `state` from the redirect) → GET
   `/api/auth/google/callback?state=<state>&code=mock&email=x@gmail.com` → GET the
   `http://127.0.0.1:47615/asman/done?code=…` it redirects to. The game is then signed in.

Real Google tiles locally (Development builds only; the flags are compiled out of Shipping): fetch one
root with the key from `config/maps_key.txt` (never print it, never commit the file; each root is
billed, 1,000 free a month) using `fetchRoot()` from `server/src/google.js` with
`PUBLIC_ORIGIN=https://example.com`, save it to a temp file **outside the repo**, then add
`-AsmaniRootFile="<that file>" -AsmaniReferer=https://example.com/`. Delete the file afterwards (it
contains the key). `desktop/cesium-request-cache.sqlite` (Cesium's HTTP cache) is git-ignored for the same reason.

## 5. Conventions for the desktop code

- Match the existing style: 4-space indent, Unreal naming, comments say *why*, mention the web function a
  port comes from (`// physics() in src/template.html`).
- Gameplay numbers come from the web game. If you change handling, change `src/template.html` too (and the
  other way round) or the two games feel different.
- All UI text Sorani; user-provided text (nicknames, plane text) only through `STextBlock::SetText` (no
  markup). Numbers: Latin digits like the web.
- Server changes: tests first in `server/test/api.test.js`, keep the CSRF/Origin rule, keep rate limits,
  never return the key except inside tile links of a session.
- Do not commit: `desktop/Plugins/CesiumForUnreal/`, `Binaries/`, `Intermediate/`, `Saved/`,
  `DerivedDataCache/`, `cesium-request-cache.sqlite*`, `config/maps_key.txt`, any `.env`.

## 6. Remaining work, in order

Each task: build, run (section 4), check the log for `Error`, and take a screenshot.

### Phase 2: complete single-player flight

1. **Tile budget (important for the owner's Google bill).** Count the tile requests Cesium really sends
   to `tile.googleapis.com` (e.g. wrap the asset accessor, or count in `UAsmaniBackend` via a custom
   `IAssetAccessor`), report them as `tiles` in `/api/flight/tick` (now always 0, see the TODO in
   `AsmaniBackend.cpp`), and obey `tiles.budget` from the answer: lower
   `MaximumSimultaneousTileLoads` / raise `MaximumScreenSpaceError` when over budget. Web reference:
   `tileGate` in `src/template.html`.
2. Landing grade + `#landCard` equivalent (`gradeLanding()`), easy mode option, crash effect/sound,
   engine sound (pitch by throttle), sonic boom at Mach 1.
3. Autopilot (key Z, `ap` in the web), photo mode (key O), smoke (key X, colour from hangar).
4. Helicopter (`heliPhysics()`; the model is built in JS in the web: `heliMesh`. Import or rebuild a mesh).
5. Time of day (key T: day/sunset/night/real) with `ACesiumSunSky.SolarTime`; live weather from
   `/api/weather` (clouds: UE volumetric clouds; rain/snow: Niagara). Credit MET Norway on screen.
6. Place search: world towns `/api/geo/search?q=` (any spelling), place switcher in flight (key M) using
   it; town names on the map (`/api/geo/cell/x/y`, `MAP_NAMES` from the web, ranks and declutter like
   `updateWorld()`), the bottom line "where am I" (`nearestName()`), the "بەخێربێیت بۆ …" title.
7. Radar (key K), compass, cockpit instruments (`drawPfd`).
8. Top-speed levels banner (server `user.speed`, already applied to the plane).
9. Settings menu: quality presets (Cesium SSE, shadows, Lumen on/off for weaker PCs), invert pitch,
   mouse sensitivity, sound volume, saved in `GameUserSettings`.
10. The georeference origin follows the plane every 50 km (`AAsmaniPlanePawn::Tick`); check that long
    flights (Erbil → Duhok) have no jitter or hitches; consider Cesium's `CesiumOriginShiftComponent`.

### Phase 3: online

11. Multiplayer over `wss://<origin>/api/mp` (UE `WebSockets` module; send `Origin` and `Cookie` headers).
    Protocol in `server/src/multiplayer.js` + the web's `mp` object: `hi`, `me` (profile + mode `m`), `st`
    (state every 160 ms with `ts`), batches `w`, leave `x`, `hit`, `say` (index into `EMOTES`), `list`,
    `room`, `fr`. Interpolate peers exactly like `samplePeer()` (playback delay, error decay); peer models
    only for the nearest 12 within 12 km; nick labels; collisions (8 s after spawn).
12. Visibility modes solo / friends (default) / room / public, friends panel, requests, blocks
    (`server/src/social.js`, `/api/friends/*`).

### Phase 4: content

13. Ring races (wire `Activities/RingRaceActor` + `UAsmaniEventManager::BuildDeterministicCourse`; check
    the course equals the web's `buildCourse()` for the same id: same RNG `seeded()`, same ground guess
    from `MAP_NAMES`), leaderboard `/api/race/top`, `/api/race/finish`, daily race.
14. Guided tours (`TOURS`), town facts, Kurdish days, "where is this?" quiz, medals and pilot log, landmarks
    (`SIGHTS`).
15. Hangar: body/smoke colour, logo and text on the plane (the web repaints the texture at runtime:
    `paintPlane()`; in UE use a material with parameters + a render target), shared logos
    (`/api/me/logo`, `/api/logo/<hash>`).
16. Radio (UE Media Framework, https streams, `/api/radio/search`); live TV over Makkah/Madinah
    (`/api/tv/live`, WebBrowser widget with the youtube-nocookie embed).

### Phase 5: release

17. Shipping build + installer (Inno Setup is installed on the owner's PC), app icon (`assets/icons`),
    version number, "update available" check against the server.
18. Store the session token with Windows DPAPI (`CryptProtectData`) instead of plain text in
    `Saved/Asman/cookies.txt`.
19. **Deploy the server changes (`desktop.js`, `routes-auth.js`, `app.js`, `cookies.js`) to the VPS before
    giving the app to anyone**, then test the real Google sign-in from the app against `https://example.com`.
20. Check the Google Map Tiles API terms for desktop apps (attribution is shown by Cesium; caching:
    Cesium's request cache follows the HTTP cache headers). Ask the owner to confirm before publishing.
21. Update `CLAUDE.md` (desktop section) and the owner's `README.md` (Sorani) as features land.
