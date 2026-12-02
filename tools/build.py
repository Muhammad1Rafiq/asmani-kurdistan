"""Build dist/index.html from src/template.html.

What it does:
  1. Embeds the plane model (assets/plane/Cesium_Air.glb, the plain one: the page paints the livery
     itself with the player's colour, logo and text) and the default logo as base64
     (assets/logo/custom.jpg when present, otherwise assets/logo/logo.jpg).
  2. Fills the model heading offset.

The Google Maps key is NOT in the page any more: the server (server/) keeps it and makes the
billable map request itself. As a safety net the build fails if the key from
config/maps_key.txt or ASMAN_MAPS_KEY ever ends up in the output.

The page is served by the server (GAME_HTML points at dist/index.html).

Usage (from the project root):
  python tools/build.py
  python tools/build.py --out somewhere/index.html
"""
import argparse
import base64
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "src" / "template.html"
PLANE = ROOT / "assets" / "plane" / "Cesium_Air.glb"
# the default logo on the plane: assets/logo/custom.jpg if you put your own there (git-ignored), else logo.jpg
LOGO = next(p for p in (ROOT / "assets" / "logo" / "custom.jpg", ROOT / "assets" / "logo" / "logo.jpg") if p.exists())
KEY_FILE = ROOT / "config" / "maps_key.txt"
HEADING_OFFSET = "-90"          # the Cesium_Air model's nose points along -X; -90 turns it to north


def known_key() -> str:
    key = os.environ.get("ASMAN_MAPS_KEY", "").strip()
    if not key and KEY_FILE.exists():
        key = KEY_FILE.read_text(encoding="utf-8").strip()
    return key


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "dist" / "index.html"))
    args = ap.parse_args()

    html = TEMPLATE.read_text(encoding="utf-8")
    for token in ("__PLANE_GLB_BASE64__", "__LOGO_JPG_BASE64__", "__HEADING_OFFSET__"):
        if token not in html:
            sys.exit(f"Template is missing placeholder {token}")

    html = (html
            .replace("__PLANE_GLB_BASE64__", base64.b64encode(PLANE.read_bytes()).decode())
            .replace("__LOGO_JPG_BASE64__", base64.b64encode(LOGO.read_bytes()).decode())
            .replace("__HEADING_OFFSET__", HEADING_OFFSET))
    key = known_key()
    if key and key in html:
        sys.exit("The Google key leaked into the page; aborting.")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8", newline="\n")
    print(f"Built {out} ({out.stat().st_size / 1e6:.2f} MB)")


if __name__ == "__main__":
    main()
