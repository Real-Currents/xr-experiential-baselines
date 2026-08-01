# Plan: Slope-Reconciled Far Terrain + Blender-Blaster Fork

## Context

Two tasks:

1. **Far-shore terrain**: The DEMHF-only terrain (2.9km square) is now correct for the near shore, but the scene still needs far-shore background contours (Adirondacks across the lake, full lake basin). The SRTM data (`N44W074.SRTMGL1.hgt`, ~30m resolution, 81×112km) must be reconciled with the authoritative DEMHF mosaic using a slope-consistent extension algorithm — not naive overlay. Coverage: 15km radius (full lake basin).

2. **Blender-Blaster**: Fork `image-blaster` into a new project that replaces the React world viewer with Blender scene generation. Incorporates all lessons learned from the Lake Champlain session.

---

## Part 1: Slope-Reconciled SRTM Extension

### Problem

The DEMHF mosaic (0.7m, 2883×2883m) is the ground-truth near-shore terrain. The SRTM tile (30m, covers 81×112km) provides far-shore context (Adirondacks, lake basin) but its 30m cells disagree with the 0.7m DEMHF at the shoreline — a resolution mismatch that caused the visible shoreline-contour conflict in earlier sessions. We need to extend the terrain from the DEMHF edges outward using SRTM data, but only where the SRTM elevation is consistent with the slope trend at the DEMHF boundary.

### Algorithm: Calibrated slope-consistent edge extension

**Phase A — SRTM↔DEMHF calibration (overlap region)**

Before computing edge gradients, establish the systematic relationship between the two datasets in their overlap region (~2.9×2.9km where both have data):

1. **Build the DEMHF mosaic** (already done — `lc_near_shore.png`, 4120×4120, UTM 18N)
2. **Load SRTM**, reproject to UTM 18N, crop to 15km radius from camera anchor
3. **Resample DEMHF to SRTM grid** in the overlap region: aggregate the 0.7m DEMHF cells to match each ~27m SRTM cell. This gives a 1:1 cell correspondence — every SRTM cell in the overlap has a DEMHF-derived "truth" value at the same resolution.
4. **Compute the bias map**: for each SRTM cell in the overlap, calculate `bias = z_srtm - z_demhf_aggregated`. This captures systematic elevation differences (geoid model offsets, vegetation canopy in SRTM, temporal changes 2000→2017, resolution-induced smoothing).
5. **Characterize the bias**: compute spatial statistics — mean, std, spatial trend (does bias vary systematically N→S or E→W?). If the bias is roughly constant (e.g. SRTM reads ~2m higher everywhere), apply a uniform correction. If it has a spatial gradient, fit a linear trend surface `bias(x,y) = a + bx + cy` and apply that.
6. **Output**: a bias correction function `f(utm_x, utm_y) → Δz` that can be applied to any SRTM cell to bring it into DEMHF-consistent elevation space.

**Phase B — Edge gradient computation (using calibrated data)**

7. **Apply bias correction** to all SRTM cells in the 15km crop: `z_srtm_corrected = z_srtm - f(x,y)`
8. **At DEMHF N and W edges**: using the outermost ~10 rows/cols of DEMHF data (at native 0.7m), compute the terrain slope vector (∂z/∂x, ∂z/∂y) via `terra::terrain(v="slope")` and `terra::terrain(v="aspect")`. This gives the expected slope direction and magnitude at each edge point.
9. **Cross-validate**: for each calibrated SRTM cell immediately adjacent to the DEMHF edge, compare its corrected elevation against the slope-projected elevation from the nearest DEMHF edge point:
   - `z_expected = z_edge + gradient · distance_vector`
   - `residual = z_srtm_corrected - z_expected`
   - Log the residual distribution — this tells us how well the slope extension predicts what SRTM actually shows, and whether the calibration is working

**Phase C — Composite assembly**

10. **Build the composite on a shared 5m grid** covering the full 15km radius:
    - In the DEMHF overlap region: use DEMHF values (aggregated to 5m) — these are ground truth
    - Beyond the DEMHF edges: use bias-corrected SRTM values
    - At the seam (DEMHF edge → SRTM): apply a narrow blending band (~50m) that linearly interpolates between DEMHF-edge and corrected-SRTM to avoid a hard elevation step
11. **Export two heightmaps**:
    - `lc_near_shore.png` — unchanged (DEMHF-only, 0.7m, for NearShore mesh)
    - `lc_far_terrain.png` — composite at 5m resolution, 15km radius, for FarTerrain mesh
12. **Export calibration report** as `data/heightmaps/srtm_calibration.json`:
    - Mean/std bias in overlap
    - Trend surface coefficients (if used)
    - Edge residual statistics (mean, std, max)
    - Number of SRTM cells that exceeded slope-projection tolerance

### Key spatial facts

| | DEMHF mosaic | SRTM (15km crop) |
|---|---|---|
| UTM E | 629,552 – 632,435 | ~616,195 – 646,195 |
| UTM N | 4,893,729 – 4,896,612 | ~4,880,252 – 4,910,252 |
| Resolution | 0.7m | ~27m |
| Size | 2,883 × 2,883m | ~30,000 × 30,000m |

Camera at UTM (631195, 4895252). DEMHF sits in the NE quadrant of the 15km crop. Extension directions: N (more VT shoreline toward Burlington) and W (across lake toward Adirondacks).

### New R functions in `R/dem_functions.R`

**`calibrate_srtm_to_demhf()`** — Phase A calibration:

```r
calibrate_srtm_to_demhf <- function(demhf, srtm, blend_width_m = 50) {
  # 1. Aggregate DEMHF to SRTM resolution in overlap region
  # 2. Compute per-cell bias (z_srtm - z_demhf_agg)
  # 3. Fit trend surface: bias(x,y) = a + bx + cy (or uniform if std < threshold)
  # 4. Return list(corrected_srtm, calibration_report)
  #    where corrected_srtm = srtm - fitted_bias at every cell
}
```

**`validate_edge_slopes()`** — Phase B edge gradient cross-check:

```r
validate_edge_slopes <- function(demhf, corrected_srtm, edge_band_px = 15) {
  # 1. Compute slope/aspect at DEMHF N/W edges (outermost edge_band_px rows/cols)
  # 2. For each corrected SRTM cell adjacent to the edge, compute slope-projected z
  # 3. Compare to actual corrected SRTM elevation
  # 4. Return residual stats (mean, std, max) + per-cell residual raster
}
```

**`extend_dem_with_srtm()`** — Phase C composite assembly:

```r
extend_dem_with_srtm <- function(demhf_tif, srtm_path, cam_lon, cam_lat,
                                  radius_m = 15000, out_res_m = 5,
                                  blend_width_m = 50, edge_band_px = 15) {
  demhf <- terra::rast(demhf_tif)
  srtm  <- terra::project(terra::rast(srtm_path), "EPSG:32618")
  srtm_crop <- crop_dem_to_radius(srtm, cam_lon, cam_lat, radius_m)
  
  # Phase A: calibrate
  cal <- calibrate_srtm_to_demhf(demhf, srtm_crop, blend_width_m)
  
  # Phase B: validate edge slopes (logged, not gating)
  edge_report <- validate_edge_slopes(demhf, cal$corrected_srtm, edge_band_px)
  
  # Phase C: composite on shared 5m grid
  # - DEMHF (aggregated to 5m) wins in overlap
  # - Corrected SRTM fills beyond
  # - Linear blend at seam (blend_width_m)
  # Returns list(composite_raster, calibration_report, edge_report)
}
```

### New targets in `_targets.R`

```r
tar_target(srtm_path, "data/N44W074.SRTMGL1.hgt/N44W074.hgt", format = "file"),
tar_target(far_terrain_composite_tif,
  write_dem_tif(
    extend_dem_with_srtm(near_dem_utm_tif, srtm_path, CAM_LON, CAM_LAT,
                          radius_m = 15000, out_res_m = 5),
    file.path(INT, "far_composite_utm.tif")),
  format = "file"),
tar_target(far_terrain_png,
  export_dem_png(terra::rast(far_terrain_composite_tif),
                 "data/heightmaps/lc_far_terrain.png"),
  format = "file")
```

### Blender rebuild

In `lc_terrain.blend`:
- Keep `NearShore` (DEMHF-only, 2.9km, high-res)
- Add back `FarTerrain` from the new composite heightmap (15km radius, 5m res)
- FarTerrain uses same `TerrainBryce` material
- Position both so camera anchor = world (0,0,0)
- FarTerrain sits "under" NearShore (lower draw priority / slight Z offset) so the high-res near-shore always wins visually where they overlap

### Smoke test update

Re-add `lc_far_terrain` check to `R/tests/test_orientation.R` with updated expected ranges:
- z_min: ~20–30m (lake surface in composite)
- z_max: ~800–1700m (Adirondack peaks within 15km, Mt Marcy is outside 15km but some High Peaks ridges may be within)
- Camera sample: 28–32m (same as near-shore — composite uses DEMHF in the overlap)

---

## Part 2: Blender-Blaster Fork

### Concept

Fork `image-blaster` → `blender-blaster`. Same image analysis and 3D generation pipeline (FAL AI / Hunyuan 3D / World Labs), but instead of serving generated assets through a React web viewer, the end product is a **complete Blender scene** (`.blend` file) ready for rendering.

### Source & destination

- **Copy from**: `/home/revlin/Projects/src/image-blaster` (including `.git`)
- **Copy to**: `/home/revlin/Projects/Currents/blender-blaster`

### What stays (from image-blaster)

- All 6 generation agents (3d, image-edit, plate, sfx, wildcard, world)
- All 8 skills and their scripts
- Core scripts: `generate-single-asset.mjs`, `hunyuan-3d.mjs`, `fal-queue.mjs`, etc.
- Project structure (`worlds/<slug>/source/`, `output/`, indexed naming)
- `.env` configuration (FAL_KEY, WORLD_LABS_API_KEY)
- Setup hooks

### What gets replaced

| image-blaster | blender-blaster |
|---|---|
| `app/` (React/Vite viewer) | Remove entirely |
| `bun run dev` (port 5173) | Blender MCP connection check |
| "show URL" final step | "open .blend" / render still |

### New skills to add

| Skill | Purpose | Key lessons from this session |
|---|---|---|
| `blender-blast-scene` | Create/reset a `.blend` with camera, sky, sun at correct geo anchor | Modular linked-library architecture; Camera as geospatial anchor; +Y=N, +X=E orientation |
| `blender-blast-terrain` | Import heightmap PNG → displaced grid with Bryce-style procedural material | JSON sidecar → Displace modifier; UTM-to-world positioning; lake datum Z=0; altitude/slope-banded ColorRamp |
| `blender-blast-water` | Create Ocean modifier + animated Noise4D shader water surface | TMA shallow-water spectrum; 3 bump layers; shore-distance foam mask; view-independent (no screen-space) |
| `blender-blast-import` | Import GLB meshes at true scale with proper orientation | 180° X rotation (glTF Y-up → Blender Z-up); camera-ray projection placement |
| `blender-blast-material` | Apply/tune PBR materials or procedural shaders | Bryce-3D elevation/slope banding; wet-line debris; Voronoi fine-grain; shore-driven bump |
| `blender-blast-render` | Render stills and animations to file | GPU safety rule (never RENDERED viewport); PNG frames → ffmpeg encode; AgX Punchy view transform |
| `blender-blast-compose` | Link module collections into composition file | Library Override; instance Empty transforms; preservation invariant pattern |

### New agents

| Agent | Purpose |
|---|---|
| `blender-blast-scene` | Non-blocking scene setup |
| `blender-blast-terrain` | Non-blocking terrain import |
| `blender-blast-water` | Non-blocking water creation |
| `blender-blast-render` | Non-blocking render execution |

### Lessons learned (embedded in skills/rules)

These go into `.claude/rules/blender.md`:

1. **MCP scripting wrapper**: all code injected into Scripting workspace `mcp_script` text block before `exec()` — user always sees and can re-run the payload
2. **GPU safety rule**: NEVER switch viewport to RENDERED mode with heavy assets; always render to file via `bpy.ops.render.render(write_still=True)`; viewport stays in MATERIAL or SOLID
3. **GLB import convention**: 180° X rotation after import (`obj.rotation_euler.x = π`)
4. **Orientation contract**: +Y = real North, +X = real East; terrain at rot Z=0; rotate CAMERA for bearing, not terrain
5. **View-independence**: no Window/screen-space texture coordinates — everything must survive camera rotation (critical for VR)
6. **Modular linked libraries**: each element in its own `.blend`, collections marked as assets, linked into composition via collection-instance Empties
7. **Preservation invariant**: comp-side instance Empty transforms are user-tuned; module rebuilds touch ONLY meshes inside the linked files
8. **Lake datum convention**: water surface = Z=0; displacement offset = `z_min - lake_ASL + 0.5 * z_range`
9. **DEM→Blender georef**: JSON sidecar (z_min/z_max/z_range/px_size/UTM bounds) drives grid dimensions + Displace strength + world positioning
10. **Ocean modifier gotchas**: driver expressions corrupt on Blender restart; `wave_scale_min` not `smallest_wave`; no `SPECTRUM_` prefix on spectrum enums
11. **Blender 5.x API changes**: `ShaderNodeCombineColor` not `CombineRGB`; `MULTIPLE_SCATTERING` not `NISHITA`; no `FFMPEG` file format enum
12. **Blender MCP port**: 9876, stays open even when Blender is frozen; `lsof` alive ≠ responsive

### Updated order of operations (in `rules/project.md`)

```
1. Inspect project state and input/
2. Initialize project with slug, stage inputs
3. Check Blender MCP connection (port 9876)
4. Analyze source image (image-blast-uncover)
5. Confirm objects, write object.json files
6. Clean plate decision (image-blast-plate)
7. Generate 3D objects (image-blast-3d per object)
8. Generate SFX (image-blast-sfx)
9. Create Blender scene (blender-blast-scene) — camera, sky, sun
10. Import terrain if heightmap data available (blender-blast-terrain)
11. Create water surface (blender-blast-water)
12. Import GLB objects at real scale (blender-blast-import)
13. Compose into final .blend (blender-blast-compose)
14. Render verification still (blender-blast-render)
15. Report final state, open folder with .blend
```

---

## Critical Files

### Part 1 (ETL reconciliation)
| File | Change |
|---|---|
| `R/dem_functions.R` | Add `extend_dem_with_srtm()` function |
| `_targets.R` | Add `srtm_path`, `far_terrain_composite_tif`, `far_terrain_png` targets |
| `R/tests/test_orientation.R` | Re-add `lc_far_terrain` check with updated ranges |
| `src/assets/modules/lc_terrain.blend` | Add FarTerrain mesh from composite heightmap (via MCP) |

### Part 2 (blender-blaster fork)
| File | Change |
|---|---|
| `/home/revlin/Projects/Currents/blender-blaster/` | New repo (copy of image-blaster) |
| `.claude/rules/blender.md` | NEW — 12 lessons learned as binding rules |
| `.claude/skills/blender-blast-*/SKILL.md` | NEW — 7 Blender skills |
| `.claude/agents/blender-blast-*.md` | NEW — 4 Blender agents |
| `.claude/rules/project.md` | Updated order of operations |
| `CLAUDE.md` | Rewritten for blender-blaster identity |
| `app/` | Deleted (React viewer removed) |

## Verification

### Part 1
1. `tar_make()` completes — produces `lc_far_terrain.png` with slope-reconciliation log
2. `test_orientation.R` passes for both `lc_near_shore` and `lc_far_terrain`
3. Top-down Blender render shows NearShore (2.9km) embedded within FarTerrain (15km radius) with **no visible shoreline seam** at the boundary
4. Camera-view render shows Adirondack ridgeline on the NW horizon

### Part 2
1. `blender-blaster` repo exists with full git history from image-blaster
2. All 7 new skill files have valid SKILL.md with correct tool access
3. `blender.md` rules file contains all 12 lessons
4. Running a test image-blast on a simple image produces a `.blend` file (manual verification)
