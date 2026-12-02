"""Paint the plane livery onto the Cesium_Air texture and write a new .glb (offline preview only).

The game no longer uses this output: src/template.html paints the same spots in the browser
(paintPlane) with the player's colour, logo and text. Kept to preview the atlas spots.

Left side : logo (assets/logo/logo.jpg) on tail + nose, text (the site address) on rear fuselage
Right side: Kurdistan flag on tail + nose badge, text "ما شاء الله" on rear fuselage

The texture atlas is mirrored/flipped in places; the transform per spot below was found by
rendering labelled test textures (see docs/livery-map.md). Output texture is 2048x2048.

Needs: pip install pillow   (Arabic shaping needs Pillow built with libraqm; the official
Windows/Linux/macOS wheels include it. Check: python -c "from PIL import features; print(features.check('raqm'))")

Usage (from the project root):  python tools/livery.py
"""
import math, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageOps
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from glbtool import replace_image
A = ROOT / "assets"
LOGO = next(p for p in (A / "logo" / "custom.jpg", A / "logo" / "logo.jpg") if p.exists())
ARABIC_FONT = A / "fonts" / "Amiri-Bold.ttf"
LATIN_FONT_CANDIDATES = [
    "C:/Windows/Fonts/arialbd.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf", str(ARABIC_FONT)]
LATIN_FONT = next(p for p in LATIN_FONT_CANDIDATES if Path(p).exists())
TEXT_LEFT = "example.com"   # the game paints the real site address (location.host)
TEXT_RIGHT = "ما شاء الله"
S = 2
tex = Image.open(A / "plane" / "original_texture.jpg").convert("RGB").resize((1024*S, 1024*S), Image.LANCZOS)

def circle_mask(d):
    m = Image.new("L", (d*4, d*4), 0); ImageDraw.Draw(m).ellipse([0, 0, d*4-1, d*4-1], fill=255)
    return m.resize((d, d), Image.LANCZOS)

def badge_logo(d):
    lg = Image.open(LOGO).convert("RGB")
    w, h = lg.size; s = min(w, h)
    lg = lg.crop(((w-s)//2, (h-s)//2 + 6, (w-s)//2 + s, (h-s)//2 + s + 6)).resize((d, d), Image.LANCZOS)
    out = Image.new("RGBA", (d, d), (0, 0, 0, 0)); out.paste(lg, (0, 0), circle_mask(d))
    ring = Image.new("RGBA", (d*4, d*4), (0, 0, 0, 0))
    ImageDraw.Draw(ring).ellipse([2, 2, d*4-3, d*4-3], outline=(255, 255, 255, 255), width=max(6, d//6))
    out.alpha_composite(ring.resize((d, d), Image.LANCZOS))
    return out

def kurdistan_flag(w, h):
    k = 4; W, H = w*k, h*k
    f = Image.new("RGBA", (W, H)); d = ImageDraw.Draw(f)
    d.rectangle([0, 0, W, H//3], fill="#ED2024"); d.rectangle([0, H//3, W, 2*H//3], fill="#FFFFFF"); d.rectangle([0, 2*H//3, W, H], fill="#278E43")
    cx, cy = W/2, H/2; R1, R2 = H*0.12, H*0.30
    pts = []
    for i in range(42):
        a = math.pi*2*i/42 - math.pi/2
        r = R2 if i % 2 == 0 else R1*1.25
        pts.append((cx + r*math.cos(a), cy + r*math.sin(a)))
    d.polygon(pts, fill="#FEBD11"); d.ellipse([cx-R1, cy-R1, cx+R1, cy+R1], fill="#FEBD11")
    f = f.resize((w, h), Image.LANCZOS)
    # thin white frame
    fr = Image.new("RGBA", (w+6, h+6), (255, 255, 255, 255)); fr.paste(f, (3, 3)); return fr

def badge_flag(d):
    f = kurdistan_flag(int(d*1.5), d)
    f = f.crop(((f.width-d)//2, (f.height-d)//2, (f.width-d)//2+d, (f.height-d)//2+d))
    out = Image.new("RGBA", (d, d), (0, 0, 0, 0)); out.paste(f, (0, 0), circle_mask(d))
    ring = Image.new("RGBA", (d*4, d*4), (0, 0, 0, 0))
    ImageDraw.Draw(ring).ellipse([2, 2, d*4-3, d*4-3], outline=(255, 255, 255, 255), width=max(6, d//6))
    out.alpha_composite(ring.resize((d, d), Image.LANCZOS)); return out

def text_img(txt, font_path, size, color, rtl=False):
    f = ImageFont.truetype(font_path, size, layout_engine=ImageFont.Layout.RAQM)
    kw = {"direction": "rtl", "language": "ar"} if rtl else {}
    bb = ImageDraw.Draw(Image.new("RGBA", (1, 1))).textbbox((0, 0), txt, font=f, **kw)
    im = Image.new("RGBA", (bb[2]-bb[0]+16, bb[3]-bb[1]+16), (0, 0, 0, 0))
    ImageDraw.Draw(im).text((8-bb[0], 8-bb[1]), txt, font=f, fill=color, **kw)
    return im

T = {"id": lambda im: im, "vflip": ImageOps.flip, "hmirror": ImageOps.mirror, "rot180": lambda im: im.rotate(180)}

def paint_white_circle(cx, cy, r, color=(250, 250, 250)):
    m = Image.new("L", tex.size, 0); ImageDraw.Draw(m).ellipse([cx-r, cy-r, cx+r, cy+r], fill=255)
    m = m.filter(ImageFilter.GaussianBlur(1.5)); tex.paste(Image.new("RGB", tex.size, color), (0, 0), m)

def place(img, cx, cy, transform):
    img = T[transform](img)
    tex.paste(img, (int(cx*S - img.width/2), int(cy*S - img.height/2)), img)

# --- left side (strip/fin 1): user's logo + site address
paint_white_circle(564*S, 279*S, 37*S)
place(badge_logo(76*S), 564, 279, "id")
place(badge_logo(44*S), 174, 731, "vflip")
place(text_img(TEXT_LEFT, LATIN_FONT, 24*S, (12, 74, 140, 255)), 632, 750, "vflip")

# --- right side (strip/fin 2): Kurdistan flag + ما شاء الله
paint_white_circle(632*S, 521*S, 37*S)
place(kurdistan_flag(104*S, 66*S), 632, 521, "vflip")
place(badge_flag(44*S), 174, 913, "rot180")
place(text_img(TEXT_RIGHT, str(ARABIC_FONT), 34*S, (30, 120, 60, 255), rtl=True), 668, 932, "rot180")

out_jpg = A / "plane" / "livery.jpg"
tex.save(out_jpg, quality=90, optimize=True, progressive=False)
replace_image(str(A / "plane" / "Cesium_Air.glb"), str(A / "plane" / "plane_livery.glb"), 0, out_jpg.read_bytes(), "image/jpeg")
print("Wrote", out_jpg, "and assets/plane/plane_livery.glb  -> now run: python tools/build.py")
