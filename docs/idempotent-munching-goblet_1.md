# Plan: Extend DEM Coverage in the ETL + Terrain Module

## Context

The current `lc_terrain.blend` module uses:
- **NearShore** (0.7 m DEMHF): cropped to ±1500 m around the camera = 2.74 × 2.86 km. Slightly under-uses the available data (clips ~0.5 km² on the western/southern edges).
- **FarTerrain** (30 m SRTM): cropped to ±15 km around the camera = 30 × 30 km. Captures only Adirondack foothills — the famous High Peaks (Mt Marcy at 46 km, Dix at 36 km, Giant at 29 km) sit **outside** the crop.

The raw data on disk supports much more:
- The 4 DEMHF tiles cover **2.9 × 2.9 km** (vs. our 2.74 × 2.86 km usage).
- The SRTM tile covers **81 × 113 km** (vs. our 30 × 30 km usage).

Goal: maximize use of the data we already have, with no new downloads. Outcome: the FarTerrain will include the Adirondack High Peaks as real geometry on the SW horizon, and the NearShore will recover full ~0.5 km² of edge coverage.

## Approach

### 1. Add UTM extent to the JSON sidecar (`R/dem_functions.R`)

In `export_dem_png()`, extend the metadata list with the SpatRaster's geographic bounds:

```r
meta <- list(
  path = out_path,
  z_min_m = z_min, z_max_m = z_max, z_range_m = z_max - z_min,
  px_size_m = res[1], py_size_m = res[2],
  nrow = terra::nrow(dem), ncol = terra::ncol(dem),
  crs = terra::crs(dem, describe = TRUE)$code,
  # NEW: UTM bounds so Blender can position non-camera-centered DEMs.
  xmin = e$xmin, xmax = e$xmax, ymin = e$ymin, ymax = e$ymax
)
```
where `e <- terra::ext(dem)` precedes the meta block. No change to function signature; only adds 4 fields to the JSON. Existing JSON consumers (Quarto qmd preview) ignore extra fields gracefully.

### 2. Update `_targets.R`

Two surgical changes:

**(a) NearShore — use full DEMHF mosaic (no crop):**
```r
tar_target(near_shore_png,
  export_dem_png(
    terra::rast(near_dem_utm_tif),                            # was crop_dem_to_radius(...,1500)
    "data/heightmaps/lc_near_shore.png"),
  format = "file"),
```

**(b) FarTerrain — bump crop radius from 15 km to 50 km:**
```r
tar_target(far_terrain_png,
  export_dem_png(
    crop_dem_to_radius(terra::rast(far_dem_utm_tif), CAM_LON, CAM_LAT, 50000),  # was 15000
    "data/heightmaps/lc_far_terrain.png"),
  format = "file"),
```

Section previews (`section_*`) untouched — those are sized for the qmd visualization, not Blender.

### 3. Run the pipeline

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
```
Expected outputs after run:
- `data/heightmaps/lc_near_shore.png`: ~4118×4118 px (was 3915×4087)
- `data/heightmaps/lc_far_terrain.png`: ~3727×3727 px (was 1118×1118)
- JSON sidecars now include `xmin/xmax/ymin/ymax` in UTM 18N meters.

### 4. Rebuild `lc_terrain.blend` from the new heightmaps

Single MCP script (using the established `mcp_script` wrapper pattern) that:

- Opens `src/assets/modules/lc_terrain.blend`.
- Reads both new JSON sidecars: `lc_near_shore.png.json`, `lc_far_terrain.png.json`.
- Deletes existing `FarTerrain` and `NearShore` mesh objects (keep `TerrainBryce` material; reattach).
- Rebuilds `FarTerrain`:
  - Grid sized `ncol*px_size × nrow*py_size` (~100 × 100 km).
  - Subdivisions: scale with size (e.g., 1000×1000 → ~100 m/quad, manageable).
  - Centered at world (0,0) because the SRTM crop is camera-centered.
  - Displace base Z = `z_range*0.5 + (z_min − 29.5)` (lake datum unchanged); strength = `z_range`.
- Rebuilds `NearShore`:
  - Same grid + displace pattern at native 0.7 m px size.
  - Sub-divisions ~800×800 (matches current — preserves shore detail without overload).
  - **Position offset** from world origin:
    - `mesh_center_E = (xmin + xmax)/2`; `cam_E = 631195.0` (UTM 18N).
    - `mesh_center_N = (ymin + ymax)/2`; `cam_N = 4895252.0`.
    - Offset: `x = mesh_center_E − cam_E`, `y = mesh_center_N − cam_N`.
    - For our 4 DEMHF tiles this yields **(+201 m, +81 m)** in world XY (with current +Y=N, +X=E convention).
- Reapply `TerrainBryce` material to both meshes.
- `bpy.ops.wm.save_mainfile()`.

Camera anchor constants (`631195.0, 4895252.0`) are derived from the `CAM_LON/CAM_LAT` reprojection — same values already used in the analysis Bash run we just did. Keep them as named constants in the script for clarity.

### 5. Verify in the composition

Open `src/assets/Lake_Champlain_detail.blend` — the linked collection picks up the new geometry automatically. Render:
- Top-down ortho (8 km width) to confirm NearShore sits at (+201, +81) offset and FarTerrain extends to ±50 km.
- Camera.001 still-frame (1280×720) from frame 227 to verify the High Peaks now appear on the SW horizon.
- Save renders as `extdem_topdown.png` and `extdem_camview.png` under `public/assets/renders/`.

## Critical Files

| File | Change |
|------|--------|
| `R/dem_functions.R` | Extend `export_dem_png()` metadata with UTM bounds (xmin/xmax/ymin/ymax) |
| `_targets.R` | Drop crop on `near_shore_png`; bump `far_terrain_png` radius 15000 → 50000 |
| `src/assets/modules/lc_terrain.blend` | Rebuild FarTerrain + NearShore from new heightmaps via MCP wrapper script |
| `src/assets/Lake_Champlain_detail.blend` | No edit — linked collection refreshes from disk |

## Existing Utilities Reused

- `R/dem_functions.R::load_dem_tiles()` — already mosaics the 4 DEMHF tiles via `terra::sprc`.
- `R/dem_functions.R::reproject_dem()` — already projects to UTM 18N (EPSG:32618).
- `R/dem_functions.R::crop_dem_to_radius()` — still used for FarTerrain at 50 km.
- `R/dem_functions.R::export_dem_png()` — extended (4 new JSON fields), not replaced.
- `lc_terrain.blend::TerrainBryce` material — kept intact, reattached to rebuilt meshes.
- Blender MCP `mcp_script` text-editor wrapper pattern (per `CLAUDE.md` convention).

## Verification

1. **Pipeline:** `Rscript -e 'targets::tar_make()'` completes; both heightmap PNGs are larger (`file data/heightmaps/lc_*.png` reports new dimensions). JSON sidecars (`cat data/heightmaps/lc_*.png.json`) contain `xmin/xmax/ymin/ymax`.
2. **Module:** open `lc_terrain.blend`; `FarTerrain` Z bounds span roughly `[-5, 1600]` m (was [-5, 590]), confirming High Peaks captured. `NearShore` location should be `(201, 81, ~0)`.
3. **Composition:** open `Lake_Champlain_detail.blend`; render `extdem_camview.png` from Camera.001. Compare to the previous `canonical_camview.png` — the SW horizon should now show a noticeably higher ridge silhouette (the High Peaks).

## Out of Scope

- Blending NearShore into FarTerrain via a per-pixel mask (improvement #2 from earlier discussion) — defer; current overlay works visually since both DEMs roughly agree near the shore.
- Downloading adjacent SRTM tiles (N45W074, N43W074, N44W073) — would extend coverage further but requires net-new data acquisition.
- Sourcing NY-side high-res lidar — separate procurement task.
