# Plan: Double PNG Resolution + Two-Pass Adaptive LOD Subdivision

## Context

The 6000×6000 (5m/px) heightmap is undersampled relative to the DEMHF data's 0.7m native resolution. Doubling to 12000×12000 (2.5m/px) preserves more DEMHF detail in the SE zone. The 3000×3000 base mesh has 10m cells — too coarse to fully sample even 5m/px. The fix is two-pass: (1) build the base mesh at 3000×3000, (2) subdivide only the DEMHF inscribed circle to 2.5m cells (matching the new PNG), so the single Displace modifier automatically samples the full heightmap resolution where it matters.

---

## Step 1 — Double ETL resolution (`_targets.R`)

Change `out_res_m = 5` → `out_res_m = 2.5` in the `terrain_composite_tif` target:

```r
tar_target(terrain_composite_tif,
  write_dem_tif(
    extend_dem_with_srtm(near_dem_utm_tif, srtm_path, CAM_LON, CAM_LAT,
                          radius_m = 15000, out_res_m = 2.5,   # ← was 5
                          report_path = "data/heightmaps/srtm_calibration.json"),
    file.path(INT, "terrain_composite_utm.tif")),
  format = "file"),
```

Output: `lc_terrain.png` becomes 12000×12000 at 2.5m/px (~112MB as 16-bit PNG). The `export_dem_png()` function has no hardcoded size limit. The `terra::focal()` 3×3 kernels and `cubicspline` resample both handle arbitrary resolutions.

---

## Step 2 — Update smoke test (`R/tests/test_orientation.R`)

The `px_size_m` check will now see 2.5 instead of 5.0 — the existing width/height tolerance check (`abs(expected_W - actual_W) < meta$px_size_m * 2`) still passes since the check is unit-consistent. No changes needed to the test. Run to confirm.

---

## Step 3 — Run pipeline and verify

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
Rscript R/tests/test_orientation.R
```

Expect: 12000×12000 PNG, z values unchanged (~23.4m min, ~618.8m max), camera anchor ~28.8m ASL.

---

## Step 4 — Two-pass Terrain mesh in `lc_terrain.blend` (Blender MCP)

Rebuild `Terrain` in two stages:

**Stage A — Base mesh (same as before, 3000×3000):**
- 3000×3000 grid, 30000.56m × 30000.56m
- location = (offset_x, offset_y, offset_z) from sidecar (offset_z = z_min - 29.5 + 0.5 * z_range)
- Displace modifier: `lc_terrain.png`, strength=z_range, mid_level=0.5, coords=UV
- TerrainBryce material (UV-heightmap driven — see §13 of rules)
- Link into `lc_terrain` collection explicitly

**Stage B — Adaptive LOD subdivision of DEMHF circle:**

After creating the base mesh, enter Edit mode and select the DEMHF inscribed circle using both JSON sidecars:

```python
import bpy, bmesh, math, json

TERRAIN_JSON  = ".../data/heightmaps/lc_terrain.png.json"
NEARSHORE_JSON = ".../data/heightmaps/lc_near_shore.png.json"
CAM_E, CAM_N = 631195.0, 4895252.0

terrain   = json.load(open(TERRAIN_JSON))
nearshore = json.load(open(NEARSHORE_JSON))

# DEMHF inscribed circle — same as ETL circular blend boundary
cx_utm = (nearshore['xmin'] + nearshore['xmax']) / 2
cy_utm = (nearshore['ymin'] + nearshore['ymax']) / 2
r_hires = min(nearshore['xmax'] - nearshore['xmin'],
              nearshore['ymax'] - nearshore['ymin']) / 2  # = 1441.7m

# Terrain mesh LOCAL space: subtract mesh world location
mesh_lx = (terrain['xmin'] + terrain['xmax']) / 2 - CAM_E  # = -10.6
mesh_ly = (terrain['ymin'] + terrain['ymax']) / 2 - CAM_N  # =   7.0
cx_local = (cx_utm - CAM_E) - mesh_lx  # ≈ -191.1
cy_local = (cy_utm - CAM_N) - mesh_ly  # ≈  -88.4

# Select faces inside DEMHF circle (with small buffer for clean boundary)
obj = bpy.data.objects["Terrain"]
bpy.context.view_layer.objects.active = obj
bpy.ops.object.mode_set(mode='EDIT')
bm = bmesh.from_edit_mesh(obj.data)
bpy.ops.mesh.select_all(action='DESELECT')
bpy.ops.mesh.select_mode(type='VERT')
for v in bm.verts:
    dist = math.sqrt((v.co.x - cx_local)**2 + (v.co.y - cy_local)**2)
    v.select_set(dist <= r_hires)
bmesh.update_edit_mesh(obj.data)
bpy.ops.mesh.select_mode(type='FACE')      # switch to face: only fully-enclosed faces stay selected
bpy.ops.mesh.subdivide(number_cuts=3)      # 4 cuts/edge → 16 sub-faces → 10m/4 = 2.5m cells
bpy.ops.object.mode_set(mode='OBJECT')
```

`number_cuts=3` gives 16 sub-faces per original face → 2.5m cells in the DEMHF zone, matching the 2.5m/px PNG exactly. The DEMHF circle (~1441m radius) has ~65,600 base faces, adding ~1M vertices, for a total of ~10M vertices.

After subdivision, the single existing Displace modifier automatically samples the heightmap at 2.5m resolution in the denser zone — no second modifier needed. The UV coordinates of new vertices are interpolated by the subdivide operator and sample the correct heightmap pixels.

Link `Terrain` to the `lc_terrain` collection and save.

---

## Step 5 — Reload comp + top-down render

Open `Lake_Champlain_detail.blend` to refresh linked library. Render 1024×1024 top-down ortho. Expect: DEMHF zone (SE quadrant, ~2.9km circle) shows visibly finer terrain ridges vs the SRTM background.

---

## Step 6 — Update `blender-blast-terrain` skill

Add "Adaptive LOD Circle Subdivision" section:

> When the scene has a high-res DEM zone embedded in a lower-res extension, subdivide the mesh in the high-res circle BEFORE the Displace modifier applies. Use Edit mode vertex selection + `bpy.ops.mesh.subdivide(number_cuts=N)` where N is chosen so the sub-face size matches the heightmap px_size in that zone. The UV interpolation of subdivide ensures new vertices sample the correct heightmap pixels automatically — no second modifier needed. Always compute the circle center and radius from the DEM sidecar JSONs rather than hardcoding.

---

## Verification

- `lc_terrain.png`: 12000×12000, px_size=2.5m, z unchanged
- Smoke tests pass (px_size check uses consistent units)
- Blender Terrain: 3000×3000 base + ~1M subdivided vertices in DEMHF circle ≈ 10M total
- `lc_terrain` collection: `Terrain` object present, Displace modifier enabled
- Top-down render: finer detail visible in DEMHF circle vs SRTM background

---

# Plan: SRTM Cubic-Spline Upsampling + Gradient-Consistent Blending

## Context

The SRTM data is natively ~30m resolution. In `extend_dem_with_srtm()`, it is resampled to 5m/px using `method = "bilinear"`, which at a 6:1 ratio produces blocky implied contours — smooth but not terrain-realistic. Additionally, the 50m linear blend zone only matches elevations at the DEMHF boundary, not slopes: the SRTM contours can enter the blend zone at an angle inconsistent with the DEMHF slope direction.

Fix: (1) switch SRTM resample to `cubicspline`, which fits smooth B-spline curves through the 30m SRTM samples — preserving implied contours as they'd look in reality; (2) add a slope-extrapolation correction in the blend zone so the upsampled SRTM contours inherit the DEMHF trend at the boundary.

Also increase mesh subdivisions from 1000×1000 (30m cells) to 3000×3000 (10m cells) so Blender can actually represent the 5m PNG detail.

---

## Step 1 — Cubic spline upsampling (`R/dem_functions.R`, line ~300)

Change both the SRTM projection and resample calls to use `cubicspline`:

```r
# Line ~289: project SRTM to UTM with cubic spline
srtm  <- terra::project(terra::rast(srtm_path), "EPSG:32618", method = "cubicspline")

# Line ~300: resample corrected SRTM to output grid
srtm_on_grid  <- terra::resample(cal$corrected_srtm, template, method = "cubicspline")
```

`cubicspline` fits B-spline curves through sample points — produces smooth realistic contours at 6:1 upsampling ratio without bilinear's "pillowed" look.

---

## Step 2 — Gradient-consistent blend zone (`R/dem_functions.R`, `extend_dem_with_srtm()`)

After computing `demhf_on_grid` and `srtm_on_grid` on the 5m template, add a slope-extrapolation correction pass before the composite blend. Insert after the two resample calls (after line ~301):

```r
# --- Gradient-consistent SRTM correction in blend zone ---
# Compute DEMHF slope gradient (dz per meter in X and Y) via central differences.
# Focal kernel: [-1, 0, +1] / (2 * out_res_m)
kx <- matrix(c(0,0,0, -1,0,1, 0,0,0) / (2 * out_res_m), 3, 3)
ky <- matrix(c(0,-1,0,  0,0,0,  0,1,0) / (2 * out_res_m), 3, 3)
demhf_dx <- terra::focal(demhf_on_grid, w = kx, na.rm = TRUE)
demhf_dy <- terra::focal(demhf_on_grid, w = ky, na.rm = TRUE)
srtm_dx  <- terra::focal(srtm_on_grid,  w = kx, na.rm = TRUE)
srtm_dy  <- terra::focal(srtm_on_grid,  w = ky, na.rm = TRUE)

# Slope residual at DEMHF boundary: DEMHF gradient minus SRTM gradient.
# This is how much the SRTM contours deviate from the DEMHF trend.
slope_resid_x <- demhf_dx - srtm_dx
slope_resid_y <- demhf_dy - srtm_dy

# Propagate the gradient residual into the SRTM zone: extrapolate outward
# from the DEMHF boundary. Use a signed distance raster (negative inside DEMHF).
# For cells just outside the boundary, the correction = residual_gradient · distance_vector.
# Approximation: use dist_rast as the scalar distance and the mean edge residual gradient.

# Compute mean gradient residual in the DEMHF edge band (cells within blend_width_m of edge)
in_edge_band <- (dist_from_edge > 0) & (dist_from_edge <= blend_width_m) &
                !is.na(terra::values(demhf_dx))
mean_resid_x <- mean(terra::values(slope_resid_x)[in_edge_band], na.rm = TRUE)
mean_resid_y <- mean(terra::values(slope_resid_y)[in_edge_band], na.rm = TRUE)

# XY displacement from DEMHF boundary into SRTM zone
xy_all <- terra::xyFromCell(template, seq_len(terra::ncell(template)))
# Project displacement onto gradient direction: correction = resid · dist
# (positive outside DEMHF — slopes away from boundary in SRTM zone)
slope_correction <- (mean_resid_x * (xy_all[,1] - mean(xy_all[in_edge_band, 1], na.rm=TRUE)) +
                     mean_resid_y * (xy_all[,2] - mean(xy_all[in_edge_band, 2], na.rm=TRUE)))
# Decay: full correction at boundary, zero at blend_width_m
decay <- pmax(1 - dist_from_edge / blend_width_m, 0)
slope_correction <- slope_correction * decay

# Apply correction to SRTM values (shifts SRTM surface to follow DEMHF slope trend)
srtm_corrected <- srtm_on_grid
terra::values(srtm_corrected) <- terra::values(srtm_on_grid) + slope_correction
```

Then use `srtm_corrected` instead of `srtm_on_grid` in the composite blend.

**Also increase `blend_width_m` default from 50m to 300m** — gives the gradient correction more room to work, and at 5m/px a 300m feather is only 60 pixels (negligible cost, big visual benefit).

---

## Step 3 — Re-run pipeline

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
Rscript R/tests/test_orientation.R
```

Only `terrain_composite_tif` and `terrain_png` rebuild (upstream unchanged). Smoke test must still pass (camera anchor ~29m ASL).

---

## Step 4 — Increase Blender mesh subdivisions to 3000×3000 (Blender MCP)

Delete existing `Terrain` and re-add at 3000×3000. Parameters from sidecar (unchanged since last build):

```
width_m = height_m = 30000.56
offset_x = -10.6, offset_y = 7.0, offset_z = 292.97
Displace: lc_terrain.png, strength=599.6, mid_level=0.5, coords=UV
Material: TerrainBryce
```

Save `lc_terrain.blend`. Open `Lake_Champlain_detail.blend` — auto-refreshes.

---

## Step 5 — Top-down render to verify

1024×1024 ortho. Expect: smoother, more natural SRTM contours in the NW zone; VT shoreline ridge in SE corner with improved detail; no seam at DEMHF/SRTM boundary.

---

## Step 6 — Update blender-blast-terrain skill

Add to `blender-blast-terrain/SKILL.md` under the Resolution Heuristic section:

> **SRTM Upsampling Rule**: When upsampling low-resolution elevation data (e.g. SRTM 30m → 5m output), always use `cubicspline` resampling (not bilinear). Cubic B-splines fit smooth curves through sample points and produce realistic implied contours at high upsampling ratios. After upsampling, apply a gradient-consistent blend correction in the transition zone: compute the DEMHF slope vector at the boundary, extrapolate it into the SRTM zone as a decaying additive correction so SRTM contours inherit the high-res terrain's trend direction. Use a blend feather of 200–500m (not 50m) to give this correction room to work.

---

## Verification

- `lc_terrain.png` regenerated with cubicspline upsampling
- `srtm_calibration.json` still shows finite stats
- `test_orientation.R` exits 0, camera anchor ~29m ASL
- Blender: Terrain mesh is 3000×3000 (~9M vertices, ~10m cells)
- Top-down render: smoother NW terrain contours, no blocky SRTM artifacts

---

# Completed: Unified Single-Dataset Terrain

## Context

The two-PNG / two-mesh approach (NearShore + FarTerrain) was wrong in principle. The correct architecture is:

- **ONE output PNG**: `lc_terrain.png` — the SE corner is pure DEMHF (averaged to 5m), the rest is calibrated SRTM (interpolated to 5m), with a 50m linear blend at the DEMHF boundary.
- **ONE Blender mesh**: `Terrain` — 1000×1000 grid, 30km×30km, displaced by this single heightmap.

The ETL logic inside `extend_dem_with_srtm()` is already correct — DEMHF wins inside its footprint (blend_weight = 0 there), SRTM fills the rest. The only changes are: rename the output, retire `lc_near_shore.png` from the Blender pipeline, and collapse to one mesh.

**General heuristic (to encode in blender-blast-terrain)**: Always start with the highest-resolution authoritative data for the region of interest, then extend outward with progressively lower-resolution data as needed. Never let the extension data bleed into or replace the high-resolution zone.

---

## Step 1 — ETL rename (`_targets.R`)

Rename `far_terrain_composite_tif` → `terrain_composite_tif` and `far_terrain_png` → `terrain_png`, output to `data/heightmaps/lc_terrain.png`. Keep `near_shore_png` in the pipeline for Quarto/rayshader preview only — it is NOT used in Blender.

```r
tar_target(terrain_composite_tif,
  write_dem_tif(
    extend_dem_with_srtm(near_dem_utm_tif, srtm_path, CAM_LON, CAM_LAT,
                          radius_m = 15000, out_res_m = 5,
                          report_path = "data/heightmaps/srtm_calibration.json"),
    file.path(INT, "terrain_composite_utm.tif")),
  format = "file"),

tar_target(terrain_png,
  export_dem_png(
    terra::rast(terrain_composite_tif),
    "data/heightmaps/lc_terrain.png"),
  format = "file"),
```

No changes to `extend_dem_with_srtm()` itself — the composite logic is correct.

## Step 2 — Smoke test update (`R/tests/test_orientation.R`)

Replace the two `check_layer` calls with one unified check:

```r
# Single unified terrain: SE corner = DEMHF, extension = calibrated SRTM
# z_min ~lake level (22m), z_max ~Adirondack peaks (600m+)
# Camera anchor falls in the DEMHF zone → sample should be ~29m ASL
check_layer("lc_terrain",
            expected_z_min_range = c(0, 30),
            expected_z_max_range = c(400, 1700),
            sample_z_at_cam_range = c(25, 35))
```

Keep the `lc_near_shore` check (still produced for preview, still valid to verify).

## Step 3 — Run pipeline + smoke test

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
Rscript R/tests/test_orientation.R
```

Expected: `lc_terrain` check passes; camera anchor samples ~29m ASL (DEMHF data).

## Step 4 — Blender: single Terrain mesh (`lc_terrain.blend`)

Open `lc_terrain.blend` via Blender MCP. Remove `NearShore` and `FarTerrain`. Add one mesh named `Terrain`:
- Read `lc_terrain.png.json` for dims, z_range, UTM bounds
- 1000×1000 grid, scaled to `(xmax-xmin) × (ymax-ymin)` m
- Position: `offset_x = mesh_center_E - CAM_E`, `offset_y = mesh_center_N - CAM_N`, `offset_z = z_min - 29.5 + 0.5 * z_range`
- Displace modifier: `lc_terrain.png`, strength = z_range, mid_level = 0.5, coords = UV
- TerrainBryce material
- Save module

## Step 5 — Verify in comp file

Open `Lake_Champlain_detail.blend` — linked library auto-refreshes. Confirm `Terrain` appears as a linked object; NearShore and FarTerrain are gone.

## Step 6 — Top-down render

Render 1024×1024 top-down ortho at 35km scale. Expect: single continuous terrain, lake basin visible, VT shore visible as subtle ridge in SE corner, no seam.

## Step 7 — Update blender-blast-terrain skill

Add the heuristic to `blender-blast-terrain/SKILL.md` (in both `blender-blaster/.claude/skills/blender-blast-terrain/SKILL.md` — the symlink means only one file to edit):

> **Resolution heuristic**: Always start with the highest-resolution authoritative source for the scene's region of interest. Extend outward with progressively lower-resolution data (SRTM, regional DEMs, etc.) as needed to fill the scene extent. Never let the extension data bleed into or override the high-resolution zone. In the ETL composite, the high-res zone should win with blend_weight=0 at its boundary, transitioning linearly to the low-res source over a short feather distance (50–200m depending on scale). In Blender, this unified composite maps to ONE mesh — not separate overlapping meshes.

---

## Already completed (do not redo)

- `R/dem_functions.R`: calibration + `extend_dem_with_srtm` composite logic (correct as-is)
- `lc_near_shore.png` pipeline: stays, for Quarto preview
- `blender-blaster` fork: all 7 skills, 4 agents, rules, install scripts

---

## Part 1: Finish Far Terrain Pipeline + Blender

### Step 1 — Re-run pipeline (picks up NaN fix)

```bash
cd /home/revlin/Projects/Currents/webxr-champlain-portal
Rscript -e 'targets::tar_make()'
```

Only `far_terrain_composite_tif` and `far_terrain_png` will rebuild (upstream changed). The new `srtm_calibration.json` should show finite edge residual stats.

### Step 2 — Smoke test

```bash
Rscript R/tests/test_orientation.R
```

Expected: both `lc_near_shore` and `lc_far_terrain` pass. Far terrain camera sample should be ~28–32m (DEMHF wins in the overlap region at the camera anchor).

### Step 3 — Add FarTerrain to `lc_terrain.blend` (Blender MCP)

Open `src/assets/modules/lc_terrain.blend`. The existing `NearShore` mesh stays untouched.

Add a new `FarTerrain` mesh:
- Read `lc_far_terrain.png.json` for dims (6000×6000), px_size (5m), z_range (599.6m), UTM bounds
- Create a 1000×1000 subdivided grid (manageable vertex count for 30km span)
- Scale to 30,000×30,000m (the full 15km-radius square)
- Apply Displace modifier: texture = `lc_far_terrain.png`, strength = z_range (599.6m), mid_level = 0.5, coords = UV
- Position: camera anchor UTM (631195, 4895252) → world (0,0); z offset = `z_min - 29.5 + z_range * 0.5`
- Assign `TerrainBryce` material (same as NearShore)
- Set `FarTerrain` to render behind NearShore: give it a very slight negative Z bias (-0.1m) or rely on NearShore's higher detail to visually win

Save the module. Open `Lake_Champlain_detail.blend` — linked terrain auto-refreshes.

### Step 4 — Top-down verification render

Render a 1024×1024 top-down ortho at ~32km width from `Lake_Champlain_detail.blend` (hiding water and VideoPlane). Should show:
- Large FarTerrain tile (30km, Bryce material with lake basin visible)
- NearShore tile (2.9km) sitting inside it at the correct position
- **No visible seam** at the NearShore/FarTerrain boundary
- Lake basin (low elevation = dark) clearly west of the VT shoreline

---

## Part 2: Blender-Blaster Fork

### Step 1 — Copy image-blaster

```bash
cp -r /home/revlin/Projects/src/image-blaster /home/revlin/Projects/Currents/blender-blaster
```

This preserves the full `.git` history. Then:
- Remove `app/` (React/Vite web viewer — not needed)
- Update `package.json` name field to `blender-blaster`

### Step 2 — New rules file: `.claude/rules/blender.md`

Create with all 12 lessons learned from this session:

1. **MCP scripting wrapper** (REQUIRED): all code injected into Scripting workspace `mcp_script` text block before `exec()` — user sees and can re-run the payload
2. **GPU safety rule** (CRITICAL): NEVER switch viewport to RENDERED mode with heavy assets; always render to file via `bpy.ops.render.render(write_still=True)`
3. **GLB import**: 180° X rotation after import (glTF Y-up → Blender Z-up)
4. **Orientation contract**: +Y = real North, +X = real East; terrain rot Z=0; rotate CAMERA for bearing, never terrain
5. **View-independence**: no Window/screen-space texture coordinates — all materials must survive camera rotation (VR requirement)
6. **Modular linked libraries**: each element in its own `.blend`, collections marked as assets, linked via collection-instance Empties
7. **Preservation invariant**: comp-side instance Empty transforms are user-tuned; module rebuilds touch ONLY meshes inside linked files — never comp Empties/Camera/VideoPlane
8. **Lake/water datum**: water surface = Z=0; displacement z_offset = `z_min - water_ASL + 0.5 * z_range`
9. **DEM→Blender georef**: JSON sidecar (z_min/z_max/z_range/px_size/UTM bounds) drives grid dimensions, Displace strength, and world positioning
10. **Ocean modifier gotchas**: drivers corrupt on restart; `wave_scale_min` not `smallest_wave`; spectrum values have no `SPECTRUM_` prefix
11. **Blender 5.x API changes**: `ShaderNodeCombineColor` not `CombineRGB`; `MULTIPLE_SCATTERING` not `NISHITA`; no `FFMPEG` enum for file format
12. **MCP port 9876**: stays open even when Blender is frozen — `lsof` alive ≠ responsive; must split `wm.open_mainfile` and subsequent operations into separate MCP calls

### Step 3 — New skills (7 files in `.claude/skills/blender-blast-*/SKILL.md`)

| Skill | One-liner |
|---|---|
| `blender-blast-scene` | Create/reset a `.blend` with Camera at geo anchor, sky (Hosek-Wilkie), Sun |
| `blender-blast-terrain` | PNG heightmap + JSON sidecar → displaced grid with Bryce procedural material |
| `blender-blast-water` | Ocean modifier (TMA) + 3-layer Noise4D bump + shore-distance foam, view-independent |
| `blender-blast-import` | Import GLB at true scale, 180° X rotation, camera-ray projection placement |
| `blender-blast-material` | Apply/tune PBR or procedural shaders (Bryce elevation/slope bands, wet-line, Voronoi grain) |
| `blender-blast-render` | Render stills + animations to file (PNG frames → ffmpeg); never live viewport |
| `blender-blast-compose` | Link module collections into composition file via collection-instance Empties |

Each SKILL.md follows the existing image-blast skill format: `background: true`, `model: inherit`, tool access list, then the skill body describing exactly how to invoke the relevant Blender MCP pattern.

### Step 4 — New agents (4 files in `.claude/agents/blender-blast-*.md`)

`blender-blast-scene.md`, `blender-blast-terrain.md`, `blender-blast-water.md`, `blender-blast-render.md` — same format as existing image-blast agents (background, inherit, focused tool list).

### Step 5 — Update `CLAUDE.md`

Rewrite project identity section: blender-blaster takes image + optional DEM/data → produces a `.blend` file ready for rendering, not a web viewer. Keep the "hypeman" tone, CGI colloquialisms.

### Step 6 — Update `.claude/rules/project.md` order of operations

Replace the `bun run dev` / "show URL" steps with:
```
3. Check Blender MCP connection (port 9876 responsive)
...
9.  Create Blender scene    [blender-blast-scene]
10. Import terrain           [blender-blast-terrain]  (if heightmap available)
11. Create water surface     [blender-blast-water]    (if water body in scene)
12. Import GLB objects       [blender-blast-import]   (per confirmed object)
13. Compose modules          [blender-blast-compose]
14. Render verification      [blender-blast-render]
15. Report + open .blend folder
```

### Step 7 — Update `setup-check.sh` hook

Add Blender MCP port check alongside the existing API key validation:
```bash
lsof -i :9876 -sTCP:LISTEN -n -P > /dev/null 2>&1 && echo "Blender MCP: connected" || echo "Blender MCP: NOT running (start Blender with MCP add-on)"
```

---

## Critical Files

| File | Action |
|---|---|
| `webxr-champlain-portal/R/dem_functions.R` | Already updated — NaN fix in place |
| `webxr-champlain-portal/_targets.R` | Already updated — SRTM targets present |
| `webxr-champlain-portal/R/tests/test_orientation.R` | Already updated — far terrain check present |
| `webxr-champlain-portal/src/assets/modules/lc_terrain.blend` | Add FarTerrain mesh (MCP) |
| `/home/revlin/Projects/Currents/blender-blaster/` | New repo (Part 2) |
| `blender-blaster/.claude/rules/blender.md` | NEW — 12 rules |
| `blender-blaster/.claude/skills/blender-blast-*/SKILL.md` | NEW — 7 skills |
| `blender-blaster/.claude/agents/blender-blast-*.md` | NEW — 4 agents |
| `blender-blaster/CLAUDE.md` | Rewritten |
| `blender-blaster/.claude/rules/project.md` | Updated order of operations |
| `blender-blaster/app/` | Deleted |

## Verification

1. `tar_make()` completes; `srtm_calibration.json` shows finite edge residual stats
2. `test_orientation.R` exits 0 for both layers
3. Top-down Blender render: FarTerrain visible at 30km span, NearShore embedded within, no seam
4. `blender-blaster` repo exists with `.git` history, all 7 skills and 4 agents present
