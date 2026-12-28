/**
 * Audio / video sync: the audio is the clock, the video follows it.
 *
 * The hidden #audio element plays the soundtrack and is never seeked or rate-changed for
 * sync: whatever it plays is the reference timeline. The muted visual #video (which feeds the
 * WebGL texture / XRQuadLayer) is held at
 *
 *     video.currentTime = audio.currentTime - delay
 *
 * so the picture really is delayed behind the sound by the "Video delay" slider (0-1500 ms).
 *
 *  - On start, resume and delay changes the video is seeked once into place.
 *  - After that, small drift is corrected by nudging `video.playbackRate` a few percent.
 *    The video is muted, so this is invisible and inaudible, and it never stalls.
 *  - Only a large drift (HARD_SEEK_SECONDS) seeks the video again, at most once per
 *    SEEK_COOLDOWN_SECONDS, aimed ahead by the seek lead: the error each seek landed with is
 *    folded back into the lead, so it settles on the real stall.
 *  - At the very start (and whenever audio - delay is below 0 before the clip has looped)
 *    the video holds its first frame with playbackRate 0 until the audio has played `delay`.
 *
 * Our own video seeks fire seeking / waiting / playing / seeked on the video. None of those
 * are listened to globally: they must not pause the audio (the clock) and must not request
 * another seek, or a slow seek would start a seek loop. Only transport changes the browser or
 * headset makes (pause / play) are mirrored between the two elements.
 */

import { DEFAULT_VIDEO_DELAY_MS } from '../config/videoDelay.js';

/**
 * Video delay in milliseconds: how far the picture trails the sound. Clamped to [-1500, 1500]
 * (the slider uses 0..1500). Set at runtime with setOffsetMs().
 * Default from src/config/videoDelay.js (shared with the buffer pipeline).
 */
export const AUDIO_OFFSET_MS = DEFAULT_VIDEO_DELAY_MS;

/** Maximum magnitude of the delay, in milliseconds. */
export const AUDIO_OFFSET_LIMIT_MS = 1500;

/** After the delay stops changing for this long, re-seek the video into place. */
const OFFSET_CHANGE_SETTLE_MS = 300;

/**
 * Drift tolerance in seconds (dead band). Within it the video plays at the audio's rate;
 * beyond it the video's rate is nudged.
 */
export const DRIFT_TOLERANCE_SECONDS = 0.02;

/**
 * Rate correction: video.playbackRate = audioRate * (1 + clamp(drift * GAIN, +/-MAX)).
 * With GAIN 0.5 and MAX 0.05, a 100 ms drift plays the video 5% fast/slow and closes in ~2 s.
 */
export const RATE_CORRECTION_GAIN = 0.5;
export const RATE_CORRECTION_MAX = 0.05;

/**
 * Drift beyond which the video is seeked instead of rate-nudged. Kept low: the video is muted,
 * so a seek costs only a brief picture hold, and with the desktop encode's 0.5 s keyframes it
 * is cheap. On desktop the decoder runs at about 1x at best, so a +5% nudge cannot close a
 * lag; with a 0.5 s threshold the video sat a steady 75-360 ms behind its target.
 */
export const HARD_SEEK_SECONDS = 0.15;

/**
 * A seek stalls the video while it rebuffers, while the audio keeps running, so a seek aimed
 * at the current target lands that far behind. Each seek is therefore aimed ahead by a lead,
 * corrected after every seek by the error it landed with and capped at this value.
 */
const SEEK_LEAD_MAX_SECONDS = 1.5;

/** Minimum time between drift-triggered seeks, so a slow seek cannot start a seek loop. */
export const SEEK_COOLDOWN_SECONDS = 2;

/**
 * Near the loop point the audio and the video can be on opposite sides of the wrap for a
 * moment. Inside this distance of the loop point no correction is made; the next frames
 * re-sync once both have wrapped.
 */
const LOOP_GUARD_SECONDS = 0.05;

/**
 * Clamp a raw delay value to the allowed range.
 *
 * @param {number} value - delay in milliseconds
 * @returns {number} clamped delay in milliseconds
 */
export function clampAudioOffsetMs (value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(-AUDIO_OFFSET_LIMIT_MS, Math.min(AUDIO_OFFSET_LIMIT_MS, value));
}

/**
 * Bring a time into [0, duration): a time past the end wraps (the loop case), a time before
 * the start is clamped to 0 (the first frame).
 *
 * @param {number} t - time in seconds
 * @param {number} duration - media duration in seconds
 * @returns {number} a time within the media
 */
function resolveTarget (t, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, t);
    if (t < 0) return 0;
    if (t >= duration) return t % duration;
    return t;
}

/**
 * Shortest signed distance from `from` to `to` on a looping timeline.
 *
 * Comparing raw positions fails across the loop point: a video at 19.98 s and a target of
 * 0.01 s are 0.03 s apart in loop space but 19.97 s apart as raw numbers.
 *
 * @param {number} from - current position in seconds
 * @param {number} to - target position in seconds
 * @param {number} duration - media duration in seconds
 * @returns {number} signed distance in seconds, in [-duration/2, duration/2]
 */
function loopDelta (from, to, duration) {
    let delta = to - from;
    if (!Number.isFinite(duration) || duration <= 0) return delta;
    if (delta > duration / 2) delta -= duration;
    else if (delta < -duration / 2) delta += duration;
    return delta;
}

/**
 * Create the audio/video sync pair. The audio is the clock; the video follows it.
 *
 * @param {HTMLVideoElement} videoEl - the muted visual video (follower)
 * @param {HTMLVideoElement} audioEl - the hidden unmuted audio element (clock)
 * @param {number} [offsetMs] - video delay in milliseconds, clamped to +/-1500
 * @returns {{ play: function, update: function, setOffsetMs: function, offsetMs: number }}
 */
export default function setupAudioSync (videoEl, audioEl, offsetMs = AUDIO_OFFSET_MS) {

    let offsetMsValue = clampAudioOffsetMs(offsetMs);
    let offsetSeconds = offsetMsValue / 1000;
    let offsetSettleTimer = 0;

    /** True while one of our video seeks is in flight, to avoid stacking seeks. */
    let seeking = false;

    /** Seek the video into place on the next update (start, resume, delay change). */
    let needsHardSync = true;

    /** performance.now() of the last seek, for the cooldown. */
    let lastSeekAt = -Infinity;

    /** Estimated video stall per seek, in seconds; the next seek aims this far ahead. */
    let seekLeadSeconds = 0;

    /**
     * Where the last drift seek went, while where it landed has not been checked yet
     * (null otherwise).
     */
    let leadCheckFrom = null;

    /**
     * How far past the seek position the video must have played before the landing is
     * checked. Right after a seek `currentTime` already reports the new position while the
     * picture is still frozen decoding from the previous keyframe (about a second with this
     * desktop H.264 encode), so the error is only real once the video is moving again.
     */
    const LEAD_CHECK_ADVANCE_SECONDS = 0.1;

    /**
     * Number of 'pause' events on the video that we caused ourselves (mirroring an audio
     * pause or stall). The pause event is dispatched asynchronously, so a flag set around
     * videoEl.pause() would already be cleared; the handler consumes this count instead.
     */
    let ownVideoPauses = 0;

    /**
     * Change the video delay while playing. The new value applies at once to the drift
     * target; once it stops changing (slider released) the video is re-seeked into place
     * instead of being rate-nudged across a large step.
     *
     * @param {number} ms - delay in milliseconds, clamped to +/-1500
     */
    function setOffsetMs (ms) {
        offsetMsValue = clampAudioOffsetMs(ms);
        offsetSeconds = offsetMsValue / 1000;
        clearTimeout(offsetSettleTimer);
        offsetSettleTimer = setTimeout(() => { needsHardSync = true; }, OFFSET_CHANGE_SETTLE_MS);
    }

    /** The rate the video should play at when in sync: the audio's own rate. */
    function baseRate () {
        return audioEl ? audioEl.playbackRate : 1;
    }

    function setVideoRate (rate) {
        // Avoid redundant assignments: each one fires 'ratechange' on the video element.
        if (Math.abs(videoEl.playbackRate - rate) > 1e-4) videoEl.playbackRate = rate;
    }

    function pauseVideoForAudio () {
        if (!videoEl.paused) {
            ownVideoPauses++;
            videoEl.pause();
        }
    }

    function playQuietly (el, label) {
        const result = el.play();
        if (result && typeof result.catch === 'function') {
            result.catch((err) => console.warn(`${label} playback was blocked or failed:`, err));
        }
    }

    /**
     * Start the audio (the clock). Called from user gestures; the audio 'play' event then
     * starts the video if it is not already running.
     * @returns {void}
     */
    function play () {
        if (!audioEl) return;
        playQuietly(audioEl, "Audio");
    }

    if (videoEl && audioEl) {

        // ---- The clock's transport drives the video ---------------------------------------

        // Audio started or resumed: run the video too and seek it into place.
        audioEl.addEventListener('play', () => {
            needsHardSync = true;
            if (videoEl.paused) playQuietly(videoEl, "Video");
        });

        // 'playing' fires when the audio resumes after a buffering stall ('play' does not).
        audioEl.addEventListener('playing', () => {
            needsHardSync = true;
            if (videoEl.paused) playQuietly(videoEl, "Video");
        });

        // Audio paused, ended or stalled: freeze the picture with it.
        audioEl.addEventListener('pause', pauseVideoForAudio);
        audioEl.addEventListener('ended', pauseVideoForAudio);
        audioEl.addEventListener('waiting', pauseVideoForAudio);

        // ---- Browser / headset transport on the video -------------------------------------

        // The browser or headset can pause the video (tab hidden, session start, headset
        // taken off). Pause the clock with it so the pair stays together. Pauses we caused
        // ourselves are skipped. Our own seeks never fire 'pause'.
        videoEl.addEventListener('pause', () => {
            if (ownVideoPauses > 0) { ownVideoPauses--; return; }
            if (!audioEl.paused) audioEl.pause();
        });

        // The video was (re)started by the page, the browser or the headset: make sure the
        // clock runs too, then seek the video into place.
        videoEl.addEventListener('play', () => {
            needsHardSync = true;
            if (audioEl.paused) playQuietly(audioEl, "Audio");
        });

    }

    /**
     * Seek the video. Our own seek events are handled here, per seek, and never reach the
     * transport handlers above.
     *
     * @param {number} time - where to seek, in seconds
     * @param {boolean} measureLead - check where this seek lands and correct seekLeadSeconds
     * @param {number} now - performance.now() of this frame
     */
    function seekVideo (time, measureLead, now) {
        // Set the flags only after the assignment succeeds. If the seek throws (media not
        // seekable yet), they stay clear so the next frame can retry.
        try {
            videoEl.currentTime = time;
        } catch (err) {
            seeking = false;
            return;
        }
        needsHardSync = false;
        lastSeekAt = now;
        seeking = true;
        leadCheckFrom = measureLead ? time : null;
        videoEl.addEventListener('seeked', () => { seeking = false; }, { once: true });
    }

    /**
     * Per-frame sync: moves the video toward audio.currentTime - delay. Never touches the audio.
     */
    function update () {
        if (!audioEl || !videoEl) return;
        if (audioEl.paused || videoEl.paused || videoEl.seeking || seeking) return;
        if (audioEl.readyState < audioEl.HAVE_CURRENT_DATA) return;

        const duration = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
        const rawTarget = audioEl.currentTime - offsetSeconds;
        const now = performance.now();

        let target;
        if (rawTarget < 0) {
            if (duration > 0 && videoEl.currentTime >= duration / 2) {
                // The audio has looped but the video, `delay` behind, is still in the tail of
                // the previous pass: its target is in that tail. Let it run on to its own loop.
                target = rawTarget + duration;
            } else {
                // Start of playback (or a delay longer than the audio has played so far): hold
                // the first frame. playbackRate 0 freezes the picture without a 'pause' event,
                // so the audio is unaffected.
                setVideoRate(0);
                const cooledDown = (now - lastSeekAt) >= SEEK_COOLDOWN_SECONDS * 1000;
                if (videoEl.currentTime > DRIFT_TOLERANCE_SECONDS && (needsHardSync || cooledDown)) {
                    seekVideo(0, false, now);
                }
                return;
            }
        } else {
            target = resolveTarget(rawTarget, duration);
        }

        // Compare positions in loop space so being on opposite sides of the loop point is not
        // mistaken for a huge drift.
        const delta = loopDelta(videoEl.currentTime, target, duration);

        // Once the video is playing again after a drift seek, the remaining error is how far
        // the lead was off (the audio ran on during the seek's stall), so correct the lead by
        // it. Measuring the error directly, rather than timing 'seeked' / 'playing', also
        // covers seeks that report 'seeked' long before the picture moves, or never 'playing'.
        if (leadCheckFrom !== null
            && loopDelta(leadCheckFrom, videoEl.currentTime, duration) >= LEAD_CHECK_ADVANCE_SECONDS) {
            leadCheckFrom = null;
            const measured = Math.min(SEEK_LEAD_MAX_SECONDS, Math.max(0, seekLeadSeconds + delta / baseRate()));
            seekLeadSeconds = 0.5 * seekLeadSeconds + 0.5 * measured;
        }

        if (Math.abs(delta) <= DRIFT_TOLERANCE_SECONDS) {
            needsHardSync = false;
            setVideoRate(baseRate());
            return;
        }

        // Right at the loop point a correction could seek across the whole clip. Skip it.
        if (duration > 0) {
            const wrapped = ((target % duration) + duration) % duration;
            if (Math.min(wrapped, duration - wrapped) < LOOP_GUARD_SECONDS) {
                setVideoRate(baseRate());
                return;
            }
        }

        const largeDrift = Math.abs(delta) >= HARD_SEEK_SECONDS;
        const cooledDown = (now - lastSeekAt) >= SEEK_COOLDOWN_SECONDS * 1000;

        if (!needsHardSync && !(largeDrift && cooledDown)) {
            // Small drift, or a large one inside the cooldown: nudge the video's rate.
            // Positive delta means the video is behind its target, so play it slightly faster.
            const correction = Math.max(-RATE_CORRECTION_MAX,
                Math.min(RATE_CORRECTION_MAX, delta * RATE_CORRECTION_GAIN));
            setVideoRate(baseRate() * (1 + correction));
            return;
        }

        setVideoRate(baseRate());
        seekVideo(resolveTarget(target + seekLeadSeconds * baseRate(), duration), true, now);
    }

    /**
     * Pause the clock. The audio 'pause' handler above freezes the video with it.
     * @returns {void}
     */
    function pause () {
        if (audioEl && !audioEl.paused) audioEl.pause();
    }

    return {
        play,
        pause,
        /** True while the clock (the audio) is not running, including before the first play. */
        get paused () { return !audioEl || audioEl.paused; },
        update,
        setOffsetMs,
        get offsetMs () { return offsetMsValue; },
    };
}
