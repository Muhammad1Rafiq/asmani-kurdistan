// Test double: replaces Cesium3DTileset.fromUrl (the Google tileset the server hands out) with ~400 coloured boxes near Sulaymaniyah.
// Appended to Cesium.js by smoke_test.py; never shipped. The real tileset JSON is kept in window.__tilesetJson for checks.
;(function(){
  const O = Cesium; const C = {}; for (const k of Object.getOwnPropertyNames(O)) { try { C[k] = O[k]; } catch(e){} } window.Cesium = C;
  C.Cesium3DTileset = { fromUrl: async function (resource) {
    try { window.__tilesetJson = await (await fetch(resource.url || resource)).text(); } catch (e) { window.__tilesetJson = "ERR " + e; }
    const inst = [];
    // ground slab
    inst.push(new C.GeometryInstance({ geometry: new C.RectangleGeometry({ rectangle: C.Rectangle.fromDegrees(45.0, 35.2, 45.9, 35.9), height: 300, extrudedHeight: 0 }),
      attributes: { color: C.ColorGeometryInstanceAttribute.fromColor(C.Color.fromCssColorString('#6b7d4a')) } }));
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 400; i++) {
      const lng = 45.30 + rnd() * 0.35, lat = 35.48 + rnd() * 0.3;
      const h = 100 + rnd() * 900, w = 120 + rnd() * 400;
      const c = C.Cartesian3.fromDegrees(lng, lat, 300 + h / 2);
      inst.push(new C.GeometryInstance({ geometry: C.BoxGeometry.fromDimensions({ dimensions: new C.Cartesian3(w, w, h), vertexFormat: C.PerInstanceColorAppearance.VERTEX_FORMAT }),
        modelMatrix: C.Transforms.eastNorthUpToFixedFrame(c),
        attributes: { color: C.ColorGeometryInstanceAttribute.fromColor(C.Color.fromHsl(rnd() * 0.9, 0.5, 0.45)) } }));
    }
    const prim = new C.Primitive({ geometryInstances: inst, appearance: new C.PerInstanceColorAppearance({ flat: false, translucent: false }), asynchronous: false });
    prim.tilesLoaded = true;
    return prim;
  } };
})();
