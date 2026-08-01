# Plan: Unified Single-Dataset Terrain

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
