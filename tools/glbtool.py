"""Minimal .glb editor: swap one embedded image (texture) and repack the binary chunk."""
import json, struct, sys
def replace_image(src, dst, img_index, new_bytes, mime):
    b = open(src, "rb").read()
    jlen = struct.unpack_from("<I", b, 12)[0]
    j = json.loads(b[20:20+jlen])
    bin_off = 20 + jlen
    blen = struct.unpack_from("<I", b, bin_off)[0]
    binb = b[bin_off+8: bin_off+8+blen]
    views = j["bufferViews"]
    target = j["images"][img_index]["bufferView"]
    out = bytearray(); newviews = []
    for i, v in enumerate(views):
        o = v.get("byteOffset", 0); data = binb[o:o+v["byteLength"]]
        if i == target: data = new_bytes
        while len(out) % 4: out += b"\0"
        nv = dict(v); nv["byteOffset"] = len(out); nv["byteLength"] = len(data)
        out += data; newviews.append(nv)
    while len(out) % 4: out += b"\0"
    j["bufferViews"] = newviews; j["buffers"][0]["byteLength"] = len(out)
    j["images"][img_index]["mimeType"] = mime
    js = json.dumps(j, separators=(",", ":")).encode()
    while len(js) % 4: js += b" "
    total = 12 + 8 + len(js) + 8 + len(out)
    res = struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(out), 0x004E4942) + bytes(out)
    open(dst, "wb").write(res)
if __name__ == "__main__":
    replace_image(sys.argv[1], sys.argv[2], int(sys.argv[3]), open(sys.argv[4], "rb").read(), sys.argv[5])
