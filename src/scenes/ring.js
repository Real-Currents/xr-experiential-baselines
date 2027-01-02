import rotatingTorus from '../objects/rotatingTorus';

/**
 * The one ring, shared by every scene that shows it (solid, world). Scenes ask for it instead of
 * making their own, so a cut from solid to world leaves the very same ring in place and a blend
 * never shows two. The SceneDirector shows it while any scene that uses it has weight > 0.
 */
export function getRing () { return rotatingTorus; }

/**
 * How much the ring geometry (ring radius 6.5, tube radius 3.0: src/geometry/torusGeometry.js) is
 * scaled in the room. 5 (John, 2027-01-01: the open centre at least 30 m across) gives a hole
 * 35 m across (radius 17.5 m), a ring 65 m across at the tube's centre line and 95 m overall.
 * Why 5 and not 4.3 (hole exactly 30 m): the scene grid's offset moves the whole stationary
 * group, torus included, up to 10 m away, which puts the viewer up to 15 m from the ring's centre.
 * With the audio swell capped at RING_SWELL_MAX_M the inner surface stays >= 17.5 - 0.9 = 16.6 m
 * from the centre, so >= 1.6 m from the viewer at any grid offset and rotation.
 * The ray-marched and outline scenes read this too, so all three stay the same size.
 */
export const RING_SCALE = 5;
/** Largest audio swell of the ring's surface, in metres (world space, whatever RING_SCALE is). */
export const RING_SWELL_MAX_M = 0.9;

/** Radians per second on both axes: the same as q1 in the two torus .glsl files (iTime * 0.6). */
export const RING_SPIN_RAD_PER_S = 0.6;

/**
 * Turn the ring from the audio time alone (the sound is the clock), not by adding a step per
 * frame: it is at the same angle in every scene, after a seek, a loop or a stall. Euler XYZ with
 * both angles = t * 0.6 matches the .glsl files' toWorld() (rotate about Y, then about X).
 * The ring stands still while the audio is paused.
 */
export function spinRing (t) {
    const a = (Number.isFinite(t) ? t : 0) * RING_SPIN_RAD_PER_S;
    rotatingTorus.rotation.set(a, a, 0);
}
