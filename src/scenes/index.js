/**
 * Scenes: what the demoscene calls parts. A separate lane from moods: moods can move through
 * phases inside one scene, or hold across a scene change.
 *
 * What is on screen is a SET of scenes, each with a weight 0..1, worked out from the audio time
 * alone by the cue track's scene lane (CueSource.sceneAt): a cut {outline: 1} -> {solid: 1}, a blend
 * {outline: 0.4, solid: 0.6}, or layered {world: 1, outline: 1} (weights need not add up to 1).
 * One scene is a list of length one. No scene cues: { world: 1 }, today's picture.
 *
 * THE CONTRACT. A scene is a factory registered by name: registerScene(name, factory).
 * factory(ctx) returns an instance:
 *   { name, group, prepare(), update(t, dt, inputs, weight), setWeight(w), dispose(),
 *     usesRing?, blends?, lights?, stageLightLevel? }
 *   ctx      { renderer, camera, scene, parent (stationaryContent), audioTexture, world? }
 *   group    a THREE.Group under stationaryContent (not a separate THREE.Scene): one renderer,
 *            one XR layer stack, one audio clock, one VideoPlane, one renderer.render() per frame
 *   inputs   the same for every scene: { mood (the blended mood), hue, features (audio), t (audio
 *            time, s), dt, running, dropAge, cues }, from the conductor (World.conduct), which runs
 *            once per frame whatever is showing
 *   update   called only while the weight is > 0 or the scene is about to start (look-ahead);
 *            the rest cost nothing
 *   setWeight  each scene decides what its weight means. Opaque things cannot fade: such a scene
 *            can only cut (blends: false)
 *   prepare  create and compile everything up front (the director calls it for every registered
 *            scene at start, then compiles the whole scene graph), so a cut causes no stutter
 *   dispose  free everything, including the scene's lights; setupEnvironment runs again after
 *            webglcontextrestored, and scenes must not stack
 *   usesRing the scene shows the ONE shared ring (ring.js), so a cut between two ring scenes
 *            leaves the very same ring in place and a blend never shows two
 *
 * LIGHTS. Stage lights: only the three defaults from setupSceneLights (so the gloves are never
 * black); `stageLightLevel` (default 1) is how strong a scene wants them, weighted across the
 * scenes showing. Scene lights: a scene creates its own, in its own `lights` group, and frees them
 * in dispose(). The mood does not drive lights directly: each scene has its own response (mood in,
 * light settings out; World.lightResponse() is the world scene's, today's formula unchanged).
 * Keep a prepared scene's lights PRESENT at intensity 0 rather than hiding them: the number of
 * lights is part of three's program key, so adding, removing or hiding a light (group.visible
 * hides the lights inside it too) makes every lit material compile another program: a stutter
 * on a cut. The `lights` group therefore stays visible; the scene sets its lights' intensity,
 * scaled by its weight, because three.js has no light linking: a light reaches everything in
 * the scene, the gloves included ("this sun lights only the water" is not available for free;
 * light.layers is only tested against the camera).
 *
 * A .milk-derived scene can register later under its own name without any change to the cue track.
 */
const registry = new Map();

export function registerScene (name, factory) { registry.set(name, factory); }
export function sceneFactories () { return registry; }
