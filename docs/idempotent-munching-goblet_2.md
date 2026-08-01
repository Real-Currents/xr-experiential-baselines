# Plan: Verify Alignment + Match Source-Video Water & Shoreline

## Context

After the DEM-coverage extension (previous plan, now complete), three follow-up issues:

1. **Alignment looks "off"** in the top-down viewport. Mathematically each linked mesh is positioned via JSON UTM bounds to put the camera anchor at world (0,0): `NearShore` at `(-202, -81, 17.5)` (2.88 km square), `FarTerrain` at `(-10422, +13545, 786)` (79 × 73 km), `WaterPlane` at `(0,0,0)`. The asymmetric FarTerrain offset (camera near east edge of SRTM tile) is real and intended — but its consistency vs the actual lake basin in the DEM data needs a render-based audit.
2. **ETL convention must be explicit**: the final import into Blender uses **+Y = real North, +X = real East**. The current ETL achieves this by accident-of-defaults (north-up PNG + Blender grid UV V=0..1 maps to mesh -Y..+Y). Code comments and test asserts should make this contract explicit so it can't silently regress.
3. **Match the source video appearance**:
   - **Water shader**: the source video shows clear small chop with visible foam at the waterline, gentle ripple reflections, and shallow water that reveals the lake bottom near shore. Current `DynamicWaterMaterial` (in `lc_water.blend`) is too glassy/dark and lacks the chop pattern and shoreline foam.
   - **Bryce shoreline**: the source video's near shore is wet brown sand/mud with debris/twigs, a clear darker wet line at the waterline, and gradient toward upland tan/green. Current `TerrainBryce` (in `lc_terrain.blend`) reads as a flat olive-tan with no shore-specific color or fine-grain texture.

The "black + blue-grid" negative space in the WebXR screenshots is the Three.js viewport background — not something to reproduce.

## Approach

### Part 1 — Alignment audit (read-only first; fix only if data drift confirmed)

Render two reference views from the comp `Lake_Champlain_detail.blend`:

- **Top-down ortho at 12 km width** with a small **cross marker** at world origin (the camera anchor) and small **dots at the four UTM-corner positions** of both NearShore and FarTerrain. Save as `align_audit_topdown.png`.
- **Top-down ortho at 80 km width** showing the full FarTerrain extent + the small NearShore inside it. Save as `align_audit_wide.png`.

For each render, the script also logs:
- Camera anchor UTM ↔ world (0,0,0) — should hold by construction.
- For 4 sample world points `(0,0), (0,1000), (-1000,0), (-202,-81)`, evaluate the actual mesh elevation at that XY on both meshes (FarTerrain via SRTM ray, NearShore via DEMHF ray) and compare to the on-disk DEM elevation at the corresponding UTM coordinate. **Deltas should be < 1 m for NearShore, < 50 m for FarTerrain** (sampling/resolution noise).

If alignment IS internally consistent (likely — the math is sound), the audit closes #1 with renders proving it. If a drift is detected (e.g., the NearShore offset got applied twice, or rotation crept back in), fix in the lc_terrain.blend rebuild script.

### Part 2 — Codify +Y=N, +X=E in the ETL

In `R/dem_functions.R` (`export_dem_png()` and the file header) and in `_targets.R` (header comment block), add explicit documentation:

```r
# === Orientation contract (CRITICAL) ===
# Output PNGs are north-up (image row 0 = max-N, image row N-1 = min-N;
# image col 0 = min-E, col M-1 = max-E). The JSON sidecar's xmin/xmax/ymin/ymax
# are in UTM 18N meters and reflect this orientation.
#
# Consumers in Blender MUST place the displaced grid so the heightmap PNG's
# UV (0,0)→(1,1) maps to world (xmin,ymin)→(xmax,ymax) under the convention:
#   +Y_world = real-North,  +X_world = real-East
# This is satisfied by primitive_grid_add (UV defaults) + Displace(UV) + zero
# Z-rotation on the mesh and on its instance handle.
```

Add a smoke test in a new `R/tests/test_orientation.R` (sourced manually, no harness yet):
- Re-read `data/heightmaps/lc_near_shore.png` + JSON, sample the pixel at UTM(camera) location, assert it's a finite elevation in the expected range.
- Assert `xmax > xmin`, `ymax > ymin`, `nrow > 0`, `ncol > 0`.

No behavioral change; just documents and validates the contract.

### Part 3 — Water shader: match source-video chop + shoreline foam

Edit `src/assets/modules/lc_water.blend`, material `DynamicWaterMaterial`:

- **Increase visible chop** without abandoning view-independence:
  - Bump `Ocean.wave_scale` from 0.45 → ~0.8, `wind_velocity` 5 → 7.
  - Shorten the dominant `spatial_size` from 60 → 35 (sharper short-period waves).
  - Add a third high-frequency Noise4D layer (Scale 2.0, animated faster) as a fine ripple bump over the existing two.
- **Shoreline foam band** (whitecap at the waterline): drive foam not only from Ocean's `foam` Color Attribute but also from a **distance-to-shore mask** computed in the shader. Approach: read the underlying terrain elevation indirectly via a position-based gradient — the WaterPlane sits at Z=0; near the shore (where terrain rises above 0), use a noise-modulated foam band. Implementation:
  - Compute mesh `Position` → distance from world origin (or simpler: increase foam strength in regions where the WaterPlane is near the NearShore bank by using a baked vertex group at edit time, OR by using a procedural mask centered on (-202, -81) — the NearShore center — that's stronger close to it).
  - Simpler/cleaner: in the comp, parent a small "foam emitter" Empty at the shoreline; in the shader, read a Texture Coordinate→Object (with the Empty as the object) to get distance-from-shore. Skip if too invasive — fall back to a procedural noise-driven foam-near-XY mask.
- **Shallow-water transparency** (so lake bottom shows): for the upper layer of water, mix the Principled base color toward translucent based on the same shore-distance mask. Use a darker greenish-brown for shallow tint to suggest the lakebed showing through.
- **Roughness/color tuning**: base color from `(0.018, 0.045, 0.055)` → `(0.04, 0.09, 0.10)` (slightly lighter, less saturated to match the daylight overcast video), roughness 0.14 → 0.22 (less mirror, more diffuse like the video).

### Part 4 — Bryce material: shoreline color, wet-line band, fine grain

Edit `src/assets/modules/lc_terrain.blend`, material `TerrainBryce`:

- **Replace the single ColorRamp with three elevation-banded colors**, sampled from the source video's actual palette:
  - Z < 0.0 m (below waterline / shallow lakebed): `(0.10, 0.08, 0.06)` dark wet mud
  - 0.0 ≤ Z < 0.5 m (wet shore): `(0.18, 0.14, 0.10)` wet sand/mud — slightly darker tan
  - 0.5 ≤ Z < 2.0 m (dry shore band): `(0.28, 0.22, 0.15)` dry sand/tan
  - 2 ≤ Z < 8 m (grass/shore-vegetation transition): `(0.16, 0.18, 0.10)` muted green
  - 8 ≤ Z < 250 m (forest band — Bryce treeline): keep existing dark green `(0.07, 0.13, 0.06)` → `(0.12, 0.15, 0.09)` for upper forest
  - Z > 250 m (rock above treeline): keep existing `(0.16, 0.15, 0.13)`
- **Add fine-grain texture** for the shore band specifically: a Voronoi (Distance, Scale ~50) modulating the base color slightly (±15% lightness) only in the Z < 2 m range. Provides the "wet sand grain" visual.
- **Add the "wet line" debris cue**: a narrow ColorRamp peak at Z ≈ 0.1 m that mixes in a darker desaturated brown `(0.08, 0.06, 0.04)`, sold as the high-water-mark wet line visible in the video.
- **Increase Bump strength** for the shore band only (driven by the same elevation mask), so wet sand reads as rough not glassy.
- Slope (Normal·Up) mask still pushes steep slopes toward rock — keep that branch.

### Part 5 — Verification (refined)

**Status of preceding parts (complete):**
- Part 1 ✅ — alignment audit cleared (sample points consistent, false-alarm raycast bug found+fixed in audit script). `align_audit_topdown.png` saved.
- Part 2 ✅ — ETL orientation contract documented in `R/dem_functions.R` + `_targets.R`; smoke test `R/tests/test_orientation.R` passes (all checks OK; camera-anchor sample = 28.81 m ASL).
- Part 3 ✅ — water shader rebuilt: 3 noise layers (broad swell / cross-chop / micro-ripple), shore-distance foam mask, lighter overcast color, more diffuse roughness. Preview `water_module_preview.png` shows visible chop.
- Part 4 ✅ — TerrainBryce rebuilt with 7-band elevation ColorRamp (wet mud / waterline / wet sand / dry sand / grass / forest / rock), narrow wet-line peak at Z≈0.0-0.3m, Voronoi fine-grain on Z<2m shore band, shore-driven Bump strength. Preview shows the wet-line band.

**Part 5 (this step) renders from the composition:**

a) **Camera setup** in `Lake_Champlain_detail.blend`:
   - Camera.001 at world `(0, 0, 2)` (real GPS anchor, eye-height above lake datum).
   - Camera rotation = `(90°, 0°, +45°)` so forward = world `(-X, +Y)` = real-NW, matching the source video direction.
   - Lens = 28 mm, clip_end = 100000 m.
   - Sky/sun unchanged (Multiple-Scattering, sun_elevation 38°, sun_rotation 220°, Sun light energy 5.5).
   - View transform: AgX Punchy, exposure −0.4.

b) **Renders + outputs** to `public/assets/renders/`:
   - `final_water_shore.png` — 1280×720 still, frame 227 — primary side-by-side with user's WebXR screenshots.
   - `final_water_shore_yawN15.png` and `final_water_shore_yawP25.png` — 720×405 stills at frame 227 with camera Z±15°/25° — proves view-independence still holds after the shader rebuilds.
   - `final_water_anim.mp4` — 48 frames (225–272) at 960×540, encoded H.264 via ffmpeg — confirms wave motion reads correctly.

c) **Pass criteria (qualitative — procedural ≠ projected video):**
   - Visible wave chop on the lake surface (not glassy).
   - Foam ring/break at the shoreline (shore-distance mask working).
   - Wet/dry shore color banding visible at the camera waterline (wet-line band reads as a darker brown stripe).
   - Adirondack ridgeline silhouette on the NW horizon.
   - Yaw-test renders preserve sensible composition (no shearing/projection breakup).

## Critical Files

| File | Change |
|------|--------|
| `R/dem_functions.R` | Add orientation-contract header + comment block in `export_dem_png()` |
| `_targets.R` | Add orientation-contract header block |
| `R/tests/test_orientation.R` | NEW — manual smoke test asserts PNG + JSON consistency |
| `src/assets/modules/lc_water.blend` | Update `DynamicWaterMaterial` (chop, foam, shallow-transparency, tuning) via MCP rebuild script |
| `src/assets/modules/lc_terrain.blend` | Update `TerrainBryce` material (shore bands, wet-line, fine grain) via MCP rebuild script |
| `src/assets/Lake_Champlain_detail.blend` | No edit — linked modules refresh from disk; new alignment-audit + comparison renders saved under `public/assets/renders/` |

## Existing Utilities Reused

- `R/dem_functions.R::export_dem_png()` — unchanged code, only doc additions.
- `_targets.R` orchestration — no target changes.
- `lc_terrain.blend::TerrainBryce` — extended via script edit, kept same material name.
- `lc_water.blend::DynamicWaterMaterial` — same.
- Ocean modifier on WaterPlane — retuned, not replaced.
- Blender MCP `mcp_script` wrapper pattern.

## Verification

1. **Alignment audit** (`align_audit_topdown.png`, `align_audit_wide.png`): visual confirmation that the NearShore tile sits at (-202, -81) with the FarTerrain extending NW from origin; sample-point script reports deltas under tolerance.
2. **ETL contract**: `Rscript R/tests/test_orientation.R` exits 0; file headers explicitly state +Y=N, +X=E.
3. **Water/shoreline match**: `final_water_shore.png` shows visible wave chop, foam at the waterline, wet-vs-dry shore color banding, and a darker wet-line strip — qualitatively matches the WebXR source frames.
4. **Wave motion**: `final_water_anim.mp4` shows waves animating shoreward at reasonable speed.

## Implementation Notes (encountered)

- Blender 5.1 deprecated `ShaderNodeCombineRGB` in favor of `ShaderNodeCombineColor`. Same for any `Separate/CombineXYZ` semantics around colors.
- `MapRange` node's clamp is `node.clamp = True`, not via `inputs['Clamp']`.

## Out of Scope

- New SRTM tile downloads (N45W074, N43W074, N44W073) to extend coverage past current tile.
- Genuine underwater bathymetry geometry (current shader uses a transparency illusion, not a separate lakebed mesh).
- Projecting the source video onto any surface — abandoned earlier as view-locked.
