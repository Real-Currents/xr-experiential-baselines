/**
 * Video delay defaults, shared by every page: the app (default path and ?pipeline=buffer)
 * and the WebRTC loopback test page. The delay is how far the picture trails the sound.
 */

/**
 * Delay every page starts with, in milliseconds (John, 2026-12-28). With hardware decoding,
 * sound and picture measured within about 10 ms of each other at 0 ms (full AV1 file,
 * laptop speakers), so this is a small allowance, not a correction for slow decoding.
 */
export const DEFAULT_VIDEO_DELAY_MS = 35;

/** Slider step in milliseconds. Must divide DEFAULT_VIDEO_DELAY_MS, or the slider can't show it. */
export const VIDEO_DELAY_STEP_MS = 5;
