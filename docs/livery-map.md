# Plane livery map (Cesium_Air texture, 1024×1024 atlas coordinates)

Found by rendering labelled test textures and looking at both sides of the model.
`tools/livery.py` works at 2× (2048) but takes positions in these 1024 coordinates.

| Spot | Atlas centre | Visible on | Transform when pasting |
|---|---|---|---|
| Tail fin, side A (old logo) | (564, 279), r≈37 | **left** side of plane | none |
| Tail fin, side B (old logo) | (632, 521), r≈37 | **right** side | vertical flip |
| Nose badge, strip 1 | (174, 731) | **left** | vertical flip |
| Nose badge, strip 2 | (174, 913) | **right** | rotate 180° |
| Rear fuselage, strip 1 | (632, 750) | **left**, behind the wing | vertical flip |
| Rear fuselage, strip 2 | (668, 932) | **right**, behind the wing | rotate 180° |

Notes
- The two fuselage strips are the halves of the body; the nose is to the right in the atlas.
- Text placed further right than x≈700 runs into the tail cone and gets squeezed.
- Old tail logos are painted over with a white disc before pasting.
- Model heading offset in the game is −90° (nose along −X in model space).
