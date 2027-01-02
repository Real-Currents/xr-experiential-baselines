Byte-identical copies of `public/milk/torus-rim-feedback.glsl` and `public/milk/torus-raymarch.glsl`
(the standalone Shadertoy / .milk versions), used by the outline and solid-raymarched scenes.
The `.shadertoy` extension keeps vite's shader plugin (which strips comments, including the
`//==== TAB:` markers) away from them; they are imported with `?raw`. Colours are substituted with
uniforms at load time (src/scenes/*Scene.js), so these files stay exactly as the originals.
`.claude-runs/cuecheck/check-live-cues.mjs` fails if they drift apart from public/milk.
