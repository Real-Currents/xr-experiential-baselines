/**
 * Video delay defaults, shared by every page: the app (default path and ?pipeline=buffer)
 * and the WebRTC loopback test page. The delay is how far the picture trails the sound.
 */

/**
 * Delay every page starts with, in milliseconds (John, 2026-12-31: 333 ms; was 35 ms).
 */
export const DEFAULT_VIDEO_DELAY_MS = 333;

/** Slider step in milliseconds. */
export const VIDEO_DELAY_STEP_MS = 5;

/**
 * The slider's grid is min + n * step, and the default must lie on it (it no longer has to be a
 * multiple of the step). The grid is offset so the default is a valid position: with 333 and a
 * 5 ms step the positions are ..., 328, 333, 338, ... (offset 3). Controls that snap relative to
 * their minimum (HTML range inputs) use VIDEO_DELAY_MIN_MS as min; lil-gui snaps relative to 0,
 * so VideoDelaySlider snaps on this offset itself.
 */
export const VIDEO_DELAY_GRID_OFFSET_MS = ((DEFAULT_VIDEO_DELAY_MS % VIDEO_DELAY_STEP_MS) + VIDEO_DELAY_STEP_MS) % VIDEO_DELAY_STEP_MS;

/** Slider range, both ends on the grid (0..1500 ms rounded inward). */
export const VIDEO_DELAY_MIN_MS = VIDEO_DELAY_GRID_OFFSET_MS;
export const VIDEO_DELAY_MAX_MS = 1500 - ((1500 - VIDEO_DELAY_GRID_OFFSET_MS) % VIDEO_DELAY_STEP_MS);

/** Snap a delay onto the slider grid (min + n * step), within the slider range. */
export function snapVideoDelayMs (ms) {
    const s = VIDEO_DELAY_STEP_MS, o = VIDEO_DELAY_GRID_OFFSET_MS;
    const v = Math.round((ms - o) / s) * s + o;
    return Math.min(VIDEO_DELAY_MAX_MS, Math.max(VIDEO_DELAY_MIN_MS, v));
}
