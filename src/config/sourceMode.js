/**
 * Where the visualization's sound comes from, chosen with the radio selector in the panel.
 *
 *   'live'      the device microphone, analysed in real time; all video planes hidden
 *               (the hole-punch quad stays). Default.
 *   'playback'  the recorded video and its soundtrack, as before.
 *
 * WebRTC-applicable: 'live' reads a MediaStream (getUserMedia today; a received WebRTC
 * audio track later), never a file.
 */
export const SOURCE_MODES = Object.freeze({ LIVE: 'live', PLAYBACK: 'playback' });

let mode = SOURCE_MODES.LIVE;
const listeners = new Set();

export function getSourceMode () { return mode; }
export function isLiveMode () { return mode === SOURCE_MODES.LIVE; }

export function setSourceMode (next) {
    if (next !== SOURCE_MODES.LIVE && next !== SOURCE_MODES.PLAYBACK) return;
    if (next === mode) return;
    const prev = mode;
    mode = next;
    for (const fn of listeners) {
        try { fn(mode, prev); } catch (e) { console.error('[sourceMode] listener failed:', e); }
    }
}

/** fn(mode, previousMode) on every change. Returns an unsubscribe function. */
export function onSourceModeChange (fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}
