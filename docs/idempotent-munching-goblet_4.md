# Plan: DEMHF-Only Terrain — Remove SRTM, Rebuild as 2×2 Mosaic

## Context

The user wants to **abandon the SRTM FarTerrain entirely** and use **only the 4 DEMHF 0.7m tiles** as the sole DEM source for the `lc_terrain` object. The result should be a single square terrain tile (~2883×2883m) from the 2×2 DEMHF matrix with a consistent Eastern shoreline contour, where:
- NE tile (N4319E897) east edge = top half of overall eastern edge
- SE tile (N4319E883) east edge = bottom half of overall eastern edge

**Tile extents (UTM 18N):**
| Tile | E range | N range | East edge |
|------|---------|---------|-----------|
| NE (anchor) | 630951–632392 | 4895171–4896612 | 632392 |
| NW | 629552–630993 | 4895128–4896570 | 630993 |
| SW | 629594–631036 | 4893729–4895171 | 631036 |
| SE | 630993–632435 | 4893772–4895213 | **632435** |

The NE and SE east edges differ by 42.6m. The current `load_dem_tiles_ordered()` clips to the anchor's NE corner, which would trim the SE tile's extra eastern strip. Must remove that clip so both tiles' east edges are preserved.

Combined union extent: 2883×2883m — already square.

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

## Preservation invariant — current comp-side transforms (USER BASELINE)

Captured live from `Lake_Champlain_detail.blend` / `LakeChamplain3D` scene. The user has hand-tuned the **composition-side transforms** on each instance handle + the camera + the VideoPlane reference. **Part 6 (and any future module rebuild) MUST NOT alter these.** Module-side mesh rebuilds happen inside the linked `.blend` files; the comp's instance Empty transforms below are preserved verbatim.

| Object | Location (world m) | Rotation (deg, XYZ) | Scale | Notes |
|---|---|---|---|---|
| **Camera.001** | (11.894, −39.900, 6.626) | (83.00, 0.00, 12.09) | (1, 1, 1) | lens 28 mm; forward = (−0.208, 0.971, −0.122) → real bearing **347.9° (NNW)**, slight downward tilt (−7° elev). |
| **VideoPlane** (snapshot reference) | (9.553, −33.261, 9.587) | (0.00, 0.00, 13.32) | (0.25, 0.25, 0.25) | dims 12.50 × 0 × 26.74; portrait; sits **~7.6 m in front of camera** (offset (−2.34, +6.64, +2.96)); Z-rot matches camera Z-rot (13° ≈ 12°). *(User moved VideoPlane closer to camera since plan-write; updated at execution-time Step 0.)* |
| **lc_terrain_instance** (Empty→`lc_terrain`) | (0.000, 0.000, **5.174**) | (0, 0, 0) | **(1, 1, 2.0)** | **2× vertical exaggeration** + lifted **+5.17 m** in Z. Real coord at world (0,0). |
| **lc_foreground_instance** (Empty→`lc_foreground`) | (16.155, −23.056, 4.039) | (0, 0, **66.30**) | (1, 1, 1) | Rotated 66.3° about Z; positioned just NW of camera ~25 m out, lifted +4 m. |
| **lc_water_instance** (Empty→`lc_water`) | (0.000, 0.000, **−0.990**) | (0, 0, 0) | **(10, 10, 10)** | Water 10× scaled (~18 km extent) and slightly below lake datum (Z=−0.99). |
| **Sun** | (0, 0, 40.07) | (55, 0, 220) | (1, 1, 1) | Raised + adjusted for the user's preferred lighting. |

**Rule for all subsequent work (Part 6, Part 5 lighting retries, future iterations):**
- ✅ It IS safe to rebuild mesh objects *inside* the linked module files (`lc_terrain.blend`, `lc_water.blend`, `lc_foreground.blend`) — the instance Empty's transform in the comp applies on top of whatever the module contains.
- ❌ Do NOT modify the comp's instance Empty transforms unless the user explicitly asks for it.
- ❌ Do NOT move/rotate/rescale `Camera.001` or `VideoPlane` from this baseline unless asked.
- The terrain-rebuild script in Section C / Part 6 Step 6 only touches the FarTerrain/NearShore meshes inside `lc_terrain.blend`. The comp's `lc_terrain_instance` scale (1, 1, 2) and Z=5.17 lift, and the user's other comp-side transforms, ride along unchanged.

## Part 6 — Quadrant-ordered DEMHF mosaic (NEW; upstream ETL change)

### Goal

Anchor the NE quadrant of the overall NearShore terrain to `Elevation_DEMHF0p7M2017_N4319E897.img` (the tile containing the camera), then **sequentially attach** the remaining three tiles to the previously-processed quadrant's edge — in order **NE → NW → SW → SE** — so the mosaic is seamlessly joined with no gaps or overlap-averaging artifacts.

Why: the current `load_dem_tiles()` uses `terra::mosaic(rsc, fun = "mean")`, which **averages overlapping pixels** between tiles. With ~14 m of overlap on shared edges (per the bounds in Section A), this produces a slightly blurred seam exactly at the shoreline. The user-requested approach gives a deterministic, sharper assembly where each quadrant is laid down starting from the previously-processed edge.

### Tile-to-quadrant mapping (UTM 18N, post-reprojection)

| Quadrant | DEMHF file | UTM E range | UTM N range |
|---|---|---|---|
| **NE (1st, anchor)** | `Elevation_DEMHF0p7M2017_N4319E897.img` | 630951–632392 | 4895171–4896612 |
| **NW (2nd, attach west of NE)** | `Elevation_DEMHF0p7M2017_N4305E897.img` | 629552–630993 | 4895128–4896570 |
| **SW (3rd, attach south of NW)** | `Elevation_DEMHF0p7M2017_N4305E883.img` | 629594–631036 | 4893729–4895171 |
| **SE (4th, attach east of SW)** | `Elevation_DEMHF0p7M2017_N4319E883.img` | 630993–632435 | 4893772–4895213 |

The NE tile's **north-east corner** (E=632392, N=4896612) becomes the **mosaic's NE corner** by construction. All other quadrants extend the mosaic westward and southward from there.

### Implementation — go upstream into `R/dem_functions.R` + `_targets.R`

**Step 0 — Re-capture the user's hand-tuned baseline (do this FIRST, every run).**

The "Preservation Invariant" table above was captured at plan-write time. Before any code changes, **re-inspect the live scene** and update the table to reflect any further hand-edits the user may have made in between. Run this read-only MCP script (or paste into the Scripting workspace text editor) and copy the printed values back into the **Preservation Invariant** section of this plan file before continuing:

```python
import bpy, math
sc = bpy.data.scenes.get("LakeChamplain3D") or bpy.context.scene
print("=== BASELINE (re-capture at execution time) ===")
for name in ("Camera.001", "VideoPlane",
             "lc_terrain_instance", "lc_foreground_instance",
             "lc_water_instance", "Sun"):
    o = bpy.data.objects.get(name)
    if not o:
        print(f"  {name}: NOT IN SCENE"); continue
    print(f"  {name}:")
    print(f"    loc=({o.location.x:.3f}, {o.location.y:.3f}, {o.location.z:.3f})")
    print(f"    rot_deg=({math.degrees(o.rotation_euler.x):.2f}, "
          f"{math.degrees(o.rotation_euler.y):.2f}, "
          f"{math.degrees(o.rotation_euler.z):.2f})")
    print(f"    scale=({o.scale.x:.4f}, {o.scale.y:.4f}, {o.scale.z:.4f})")
    if o.dimensions.length > 0:
        print(f"    dims=({o.dimensions.x:.2f}, {o.dimensions.y:.2f}, {o.dimensions.z:.2f})")
cam = sc.camera
if cam:
    fwd = -cam.matrix_world.to_3x3().col[2]
    rb = math.degrees(math.atan2(fwd.x, fwd.y)) % 360
    print(f"  Camera forward (world): ({fwd.x:.3f}, {fwd.y:.3f}, {fwd.z:.3f})")
    print(f"  Camera real bearing: {rb:.1f} deg  lens: {cam.data.lens} mm")
```

If any value differs from the table, **edit the Preservation Invariant table now** to match. This locks the contract for the rest of this execution: the rebuild touches *only* meshes inside the linked module files; nothing in the comp's instance Empties / Camera / VideoPlane changes.

(Why re-capture: the user can interactively tune transforms in Blender at any time. A stale baseline could silently lead the rebuild logic — or a future "fix" pass — to "correct" something the user intentionally changed.)

**Step 1 — New function in `R/dem_functions.R`:**

```r
# Load DEM tiles in a specific quadrant order and assemble a seamless mosaic.
# The first tile in `paths` is the anchor; each subsequent tile is `cover()`ed
# under the running result, so the first tile's values win where they exist
# and later tiles fill only the NA cells. Tiles are reprojected to UTM 18N
# (EPSG:32618) and resampled to a single shared grid (snapped to the first
# tile's resolution + origin) so the merge is pixel-aligned with no overlap
# averaging.
#
# Use this in place of load_dem_tiles() when seam order matters.
load_dem_tiles_ordered <- function(paths, crs_epsg = 32618) {
  stopifnot(length(paths) >= 1)
  # 1. load + project to common CRS
  tiles <- lapply(paths, function(p) terra::project(terra::rast(p),
                                                    paste0("EPSG:", crs_epsg)))
  # 2. union of extents -> grid covering ALL tiles
  combined_ext <- Reduce(terra::union, lapply(tiles, terra::ext))
  # 3. extend the anchor (first) tile's grid to the combined extent, NA-filled
  grid <- terra::extend(tiles[[1]], combined_ext)
  # 4. resample each tile onto the shared grid (bilinear, snaps to grid pixels)
  aligned <- lapply(tiles, terra::resample, grid, method = "bilinear")
  # 5. sequential cover: anchor wins, subsequent fills only NA cells
  result <- aligned[[1]]
  for (i in seq_along(aligned)[-1]) {
    result <- terra::cover(result, aligned[[i]])
  }
  result
}
```

Keep the existing `load_dem_tiles()` for callers that don't need ordering (none currently, but leave it for back-compat).

**Step 2 — Update `_targets.R` to use the ordered loader with explicit quadrant order:**

```r
# Explicit tile order anchors the mosaic at the NE corner (camera tile) and
# fills outward: NE -> NW -> SW -> SE.
NEAR_TILES_ORDERED <- c(
  "data/Elevation_DEMHF0p7M2017_N4319E897.img",  # NE  (camera anchor)
  "data/Elevation_DEMHF0p7M2017_N4305E897.img",  # NW
  "data/Elevation_DEMHF0p7M2017_N4305E883.img",  # SW
  "data/Elevation_DEMHF0p7M2017_N4319E883.img"   # SE
)

list(
  ...,
  tar_target(near_dem_paths, NEAR_TILES_ORDERED, format = "file"),
  tar_target(near_dem_utm_tif,
    write_dem_tif(
      load_dem_tiles_ordered(near_dem_paths, crs_epsg = 32618),  # was load_dem_tiles + reproject
      file.path(INT, "near_utm.tif")),
    format = "file"),
  ...
)
```

Note the call replaces the old chained `reproject_dem(load_dem_tiles(...), 32618)` with the new function, which folds the per-tile reprojection inside (cleaner; one fewer pipeline step).

The downstream `near_shore_png` target stays the same — it already exports the (now ordered) mosaic through `export_dem_png()`, which records UTM bounds in the JSON sidecar.

**Step 3 — Update `_targets.R` header comment** to document the new ordering convention:

```r
# Near-shore DEMHF tiles are assembled in NE -> NW -> SW -> SE quadrant order
# via load_dem_tiles_ordered(): the NE tile (N4319E897 = camera anchor) is the
# mosaic anchor; subsequent tiles fill outward, attached to the previous
# quadrant's edge with NA-fill semantics (terra::cover), so no overlap blur.
```

**Step 4 — Re-run the pipeline:**

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
```

`tar_make()` detects that `near_dem_utm_tif` and its dependents need to rebuild (because their source code/inputs changed). Both `lc_near_shore.png` and `lc_section_near_shore.png` are regenerated. Heightmap dimensions may change slightly (the unified grid extends to the combined NE+NW+SW+SE bounding box: ~2.88 × 2.88 km becomes the same coverage but exact ncol/nrow snapped to the NE tile's pixel origin).

**Step 5 — Smoke-test:**

```bash
Rscript R/tests/test_orientation.R
```
Should still pass — bounds-anchored mosaic is just a tighter, ordered version of the existing 4-tile output; the orientation contract (north-up, UTM 18N) is unchanged.

**Step 6 — Refresh Blender (follows existing Section C procedure):**

1. Open `src/assets/modules/lc_terrain.blend`.
2. Run the terrain-rebuild script (Alt+P on the `mcp_script` text block) — reads the new JSON sidecars and rebuilds the displaced meshes at the new dimensions.
3. Save the module.
4. Open `src/assets/Lake_Champlain_detail.blend` — the linked terrain refreshes.

**Verification:**

- `Rscript R/tests/test_orientation.R` exits 0.
- The on-disk `lc_near_shore.png` shows a single continuous shoreline (no visible seam-blur where the 4 tiles used to overlap-average).
- Top-down render `align_audit_topdown.png` (with origin marker) shows the NearShore tile's NE corner aligned to the camera-tile's actual NE corner.

## Addendum (earlier this turn): tile inventory + post-ETL refresh + manual mesh moves

### A. Which DEMHF tile is the "center" tile?

We have exactly **4 DEMHF tiles** on disk forming a 2×2 mosaic (slight overlap). UTM 18N bounds and role:

| File | UTM E range | UTM N range | Position vs anchor | Size |
|------|-------------|-------------|---------------------|------|
| `Elevation_DEMHF0p7M2017_N4319E897.img` | 630951–632392 | **4895171–4896612** | **NE quadrant — contains the camera anchor (E=631195, N=4895252)** | 11 MB |
| `Elevation_DEMHF0p7M2017_N4319E883.img` | 630993–632435 | 4893772–4895213 | SE quadrant (VT shore south of anchor) | 16 MB |
| `Elevation_DEMHF0p7M2017_N4305E883.img` | 629594–631036 | 4893729–4895171 | SW quadrant (mostly land) | 8 MB |
| `Elevation_DEMHF0p7M2017_N4305E897.img` | 629552–630993 | 4895128–4896570 | NW quadrant (mostly lake — smallest file) | 0.4 MB |

So the **camera-anchor tile is `Elevation_DEMHF0p7M2017_N4319E897.img`** (the NE quadrant). The "NearShore" mesh in `lc_terrain.blend` is the mosaic of all 4 tiles together (`load_dem_tiles()` already merges them via `terra::sprc`).

### B. Are there DEMHF tiles directly N or W of this mosaic?

**No** — only those 4 tiles exist in `data/`. The naming pattern uses a 14-unit grid step (`N4305→N4319`, `E883→E897`), so adjacent tiles would be named e.g. `N4333E897` (further north), `N4347E897` (further north), `N4319E911` (further east), `E869` / `E855` (further west). None of those files are present. Extending coverage requires downloading additional tiles from the VTrans DEMHF source.

The visible misalignment in the top-down screenshot (NearShore vs FarTerrain shorelines disagreeing) is a **resolution mismatch**, not a download gap:
- **NearShore (0.7 m DEMHF)** shows the *real* fine-grained shoreline.
- **FarTerrain (30 m SRTM)** averages elevation over 30 m cells, smearing the shoreline into a different — coarser, slightly offset — boundary at the same XY.
- Both meshes displace at the same XY, so where they overlap they disagree.

Real fix is **masking FarTerrain where NearShore covers it** (one composite surface, not two stacked displacements). Tracked as Out-of-Scope item #2 below; it's a `TerrainBryce` material change, not a data change.

### C. Post-`tar_make()` refresh procedure (exact step-by-step)

After running `Rscript -e 'targets::tar_make()'` from the project root, the heightmap PNGs and JSON sidecars on disk change. Bringing those into the Blender scenes requires:

**Step 1 — Open the terrain module file.**
```
File → Open → src/assets/modules/lc_terrain.blend
```
Or via MCP:
```python
bpy.ops.wm.open_mainfile(filepath="/home/.../src/assets/modules/lc_terrain.blend")
```

**Step 2 — Run the terrain-rebuild script in the Scripting workspace.**
The script (already saved as `mcp_script` text block per project convention) does the heavy lifting:
- Reads `data/heightmaps/lc_near_shore.png.json` + `lc_far_terrain.png.json`.
- Deletes existing `FarTerrain` and `NearShore` mesh objects.
- Re-imports the PNGs as fresh Blender images (removes any cached old version).
- Rebuilds the grids at the new `ncol × nrow × px_size` dimensions.
- Positions each mesh via UTM bounds so the camera anchor lands at world (0,0,0), lake at Z=0.
- Reattaches the existing `TerrainBryce` material to both meshes.
- Saves `lc_terrain.blend`.

Run it manually with **Alt+P** in the Scripting workspace text editor (the script body is already what was last sent through MCP — visible in the `mcp_script` text block). If you've added/edited the script, save the text block before running.

**Step 3 — Save the module.**
```
File → Save  (Ctrl+S)
```
or via MCP `bpy.ops.wm.save_mainfile()`.

**Step 4 — Open the composition file.**
```
File → Open → src/assets/Lake_Champlain_detail.blend
```
On open, Blender automatically re-reads the linked libraries — the updated `lc_terrain` collection (and its rebuilt meshes) is now in the comp without any further action.

**Step 5 (optional) — Re-run the orientation smoke test.**
```bash
Rscript R/tests/test_orientation.R
```
Confirms the PNGs + JSONs are internally consistent and the sample at the camera anchor is in the expected elevation range.

**Step 6 (optional) — Refresh other modules if their inputs changed.**
- `lc_water.blend` and `lc_foreground.blend` are NOT affected by the DEM ETL; skip unless you've also edited those.
- If you DO touch them, the same Open→Edit→Save→Re-open-comp flow applies.

### D. How to manually move a mesh in `lc_foreground` (e.g., reposition the dock relative to the dead trees)

The `lc_foreground.blend` module contains 3 mesh objects in the `lc_foreground` collection: `DeadTrees`, `WoodenDock`, `SubmergedLogs`. To move one piece without disturbing the others:

**Step 1 — Open the foreground module.**
```
File → Open → src/assets/modules/lc_foreground.blend
```

**Step 2 — Select the mesh to move.**
- Click the object in the **Outliner** (top-right panel), OR
- In the 3D viewport, **Left-click** the mesh itself.
- Verify in the Outliner that exactly one of `DeadTrees`/`WoodenDock`/`SubmergedLogs` is selected.

**Step 3 — Move/rotate/scale it.**
Three equivalent paths — pick whichever fits:

*Interactive (hotkeys, fast iteration):*
- `G` then `X` / `Y` / `Z` then type a number (meters): e.g. `G Y 3.5 Enter` moves 3.5 m in +Y (real-North).
- `R` for rotate (`R Z 90 Enter` rotates 90° about Z), `S` for scale.

*Precise (N-panel transform):*
- Press `N` to open the side panel → **Item** tab → edit **Location X / Y / Z** directly.
- Units are in **meters** (because the scene uses metric @ 1 BU = 1 m).
- Convention reminder: **+X = real-East, +Y = real-North, +Z = up** (lake at Z=0).

*Drag (mouse):*
- Use the colored move/rotate/scale gizmos around the selected object.

**Step 4 — Save the module.**
```
File → Save  (Ctrl+S)
```

**Step 5 — Open `Lake_Champlain_detail.blend`.**
The composition auto-reloads the linked collection; the new relative positions appear in the comp.

**Important nuances:**

- **Per-piece vs whole-group moves.** The 3 meshes share a single `lc_foreground_instance` Empty in the comp. Moving meshes *inside* the module changes their **relative** positions to each other. To translate the entire group in the comp (e.g., shift all 3 closer/farther from the camera), instead move the **Empty** in `Lake_Champlain_detail.blend` (its current location is approximately `(-3, 14.09, 0)` — directly editable in the N-panel there).

- **Linked = read-only in the comp.** You cannot select individual `DeadTrees`/`WoodenDock`/`SubmergedLogs` and move them *from inside the comp file* without first making a library override (`Object → Library Override → Make`). Editing in the module file (Step 1–4 above) is the simpler workflow and propagates everywhere.

- **Apply transforms before saving** if you want the new position to be the mesh's "rest pose": `Object → Apply → All Transforms` (Ctrl+A). Otherwise the location lives in `obj.location` and is fully editable later.

## Part 7 — Diagnose "everything else about the terrain model is wrong" (in-flight)

### What the user just confirmed (anchor is correct)

- `CAM_LON/CAM_LAT = (−73.358142, 44.198689)` → UTM (631195, 4895252) → **inside N4319E897** (~800 m SW of its UTM center 631672, 4895891).
- The **N4319E897-derived portion of the NearShore mesh** is correctly positioned relative to the camera anchor.
- The actual geographic area is **North Harbor / Lake Champlain Maritime Museum (Ferrisburgh VT)** — NOT Charlotte VT / Thompson's Point as earlier mislabeled. (Thompson's Point at 44.288°N, −73.298°W is 10 km north of the anchor, outside all 4 DEMHF tiles.)

### What the user says is wrong ("everything else")

Open question — three candidate failure modes match the phrase. They demand very different fixes; I should confirm before editing the ETL or rebuilding meshes:

**Candidate A — The OTHER 3 DEMHF tiles aren't laid out in a strict 2×2.**
The current `load_dem_tiles_ordered()` covers tile-overlap regions via `terra::cover()` (anchor wins; subsequent tiles fill NA only). But because tiles 2/3/4 also overlap each other (each pair shares ~14 m on their shared edge), the second-pass "cover" between e.g. NW and SW still depends on which is processed first. A strictly-quadrant-clipped assembly would:
- NE quadrant = N4319E897 in its full extent
- NW quadrant = N4305E897 clipped to (E ≤ NE's W edge, N range matched to NE)
- SW quadrant = N4305E883 clipped to (E ≤ NE's W edge, N ≤ NW's S edge)
- SE quadrant = N4319E883 clipped to (E in NE's E range, N ≤ NE's S edge)

Result: a clean 2×2 grid with each tile occupying ONLY its quadrant. The NE corner is N4319E897's NE corner (already true post-clip in current pipeline); the other 3 corners and edges are now defined by the anchor's edges too.

**Candidate B — The FarTerrain (SRTM 30 m) is misaligned with the NearShore.**
FarTerrain is mathematically registered: world (0,0) ↔ UTM camera anchor for both meshes. But because SRTM is 30 m resolution, the shoreline it represents is averaged/smeared — it doesn't visually coincide with the NearShore's 0.7 m shoreline. Where the two meshes overlap (the 2.88 × 2.88 km NearShore region), both displace at the same XY and produce different Z heights — a real z-fighting / wrong-elevation artifact. Fix is to **mask FarTerrain where NearShore covers it** (improvement #2 deferred earlier). Done in the `TerrainBryce` material or via a Geometry-Nodes mask on FarTerrain.

**Candidate C — The lc_water_instance / overlay misregistration in the comp.**
The viewport satellite-imagery overlay in your top-down screenshots is not georeferenced to Blender world coordinates. The meshes are placed correctly; the overlay is at an unrelated position/scale, making the inset tile appear "in the middle of the lake" when it's actually correctly on the North Harbor shore. Fix is to either georeference the overlay or stop relying on it as a position check.

### Likely it's a mix

Most likely "everything else is wrong" combines **A** (sloppy DEMHF overlap-fill order) and **B** (FarTerrain not masked under NearShore). Candidate C is overlay-only and doesn't affect renders.

### Proposed fix order (pending user confirmation)

1. **Re-clip `load_dem_tiles_ordered()` to a strict 2×2 quadrant grid** (Candidate A). All 4 tiles get explicit quadrant bounds derived from the anchor's edges; no implicit overlap-fill order matters.
2. **Mask FarTerrain where NearShore covers it** (Candidate B). One material/GN change in `lc_terrain.blend` — FarTerrain's Bryce material gets a "distance from world origin > NearShore half-extent" gate that drops FarTerrain to invisible (or to a clamped Z) where NearShore is authoritative.
3. **Re-run `tar_make()` + smoke test + Blender refresh** (existing Sections C and Part 6 Step 6 procedures).
4. **Preserve all comp-side transforms** per the (re-captured) Preservation Invariant — module changes only, never the comp's instance Empties / Camera / VideoPlane / Sun.

## Out of Scope

- New SRTM tile downloads (N45W074, N43W074, N44W073) to extend coverage past current tile.
- Genuine underwater bathymetry geometry (current shader uses a transparency illusion, not a separate lakebed mesh).
- Projecting the source video onto any surface — abandoned earlier as view-locked.
