/**
 * Audio sync for the hidden #audio element.
 *
 * The visual video (#video) is muted and feeds the WebGL texture / XRQuadLayer. The hidden
 * #audio element plays the same file's audio track and is kept in step with the video's
 * `currentTime + AUDIO_OFFSET_MS`:
 *
 *  - On start, resume and video seeks it is seeked once into place.
 *  - After that, small drift is corrected by nudging `audio.playbackRate` a few percent,
 *    which is inaudible (pitch is preserved) and never stalls.
 *  - Only a large drift (HARD_SEEK_SECONDS) triggers another seek, at most once per
 *    SEEK_COOLDOWN_SECONDS.
 *
 * Seeking on every small drift does not work: a seek stalls the audio ('waiting') for longer
 * than the tolerance on desktop browsers, so it lands behind again and seeks again, in a loop
 * (observed: ~2 seeks/s, audio running at ~0.9x with a glitch on every seek).
 *
 * Seeking is used rather than a Web Audio DelayNode because a DelayNode can only delay
 * audio; seeking lets the offset be negative (audio behind the picture) as well.
 */

/**
 * Audio offset in milliseconds. Positive = audio plays ahead of the video,
 * negative = audio lags behind. Clamped to [-1500, 1500]. A positive offset is the same as
 * delaying the video: the "Video delay" slider on the Welcome panel sets it via setOffsetMs().
 * 750: on desktop Chromium the audio was heard ~750 ms behind the picture (tuned by ear).
 */
export const AUDIO_OFFSET_MS = 750;

/** Maximum magnitude of the offset, in milliseconds. */
export const AUDIO_OFFSET_LIMIT_MS = 1500;

/** After the offset stops changing for this long, re-seek the audio into place. */
const OFFSET_CHANGE_SETTLE_MS = 300;

/**
 * Drift tolerance in seconds (dead band). Within it the audio plays at the video's rate;
 * beyond it the rate is nudged. This bounds the accuracy of the offset: with 20 ms, a
 * requested 100 ms offset lands somewhere in roughly 80-120 ms.
 */
export const DRIFT_TOLERANCE_SECONDS = 0.02;

/**
 * Rate correction: playbackRate = videoRate * (1 + clamp(drift * GAIN, +/-MAX)).
 * With GAIN 0.5 and MAX 0.05, a 100 ms drift plays the audio 5% fast/slow and closes in ~2 s.
 */
export const RATE_CORRECTION_GAIN = 0.5;
export const RATE_CORRECTION_MAX = 0.05;

/** Drift beyond which rate nudging would take too long and we seek instead. */
export const HARD_SEEK_SECONDS = 0.5;

/**
 * A seek stalls the audio while it rebuffers (~0.6 s on desktop Chromium, measured), so a
 * seek aimed at the video's current time lands that far behind. Each seek is therefore aimed
 * ahead by the measured stall, averaged over recent seeks and capped at this value.
 */
const SEEK_LEAD_MAX_SECONDS = 1.5;

/** Minimum time between drift-triggered seeks, so a slow seek cannot start a seek loop. */
export const SEEK_COOLDOWN_SECONDS = 2;

/**
 * Guard against the audio and video landing on opposite sides of the loop point.
 * When the video is within this distance of the start or the end, the two elements can
 * be on opposite sides of the loop, so a correction would be a needless seek across the
 * whole clip. We skip the correction in that window; the next loop iteration re-syncs.
 */
const LOOP_GUARD_SECONDS = 0.05;

/**
 * Clamp a raw offset value to the allowed range.
 *
 * @param {number} value - offset in milliseconds
 * @returns {number} clamped offset in milliseconds
 */
export function clampAudioOffsetMs (value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(-AUDIO_OFFSET_LIMIT_MS, Math.min(AUDIO_OFFSET_LIMIT_MS, value));
}

/**
 * Resolve the seek target for the audio element.
 *
 * A target before the start of the clip is clamped to 0 rather than wrapped to the tail.
 * Wrapping would make the audio jump to the end of the clip, which is audibly wrong -- at
 * the start of playback with a negative offset it would briefly play the clip's tail.
 * A target past the end is wrapped, which is the normal looping case.
 *
 * @param {number} rawTarget - desired audio position in seconds
 * @param {number} duration - media duration in seconds
 * @returns {number} a time within the media
 */
function resolveTarget (rawTarget, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return rawTarget;
    if (rawTarget < 0) return 0;
    if (rawTarget >= duration) return rawTarget % duration;
    return rawTarget;
}

/**
 * Shortest signed distance from `from` to `to` on a looping timeline.
 *
 * Comparing raw positions fails across the loop point: a video at 19.98 s and an audio
 * at 0.01 s are 0.03 s apart in loop space, but 19.97 s apart as raw numbers. That
 * difference would trigger a needless seek across the whole clip on every loop.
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
 * Create the video/audio sync pair.
 *
 * @param {HTMLVideoElement} videoEl - the muted visual video
 * @param {HTMLVideoElement} audioEl - the hidden unmuted audio video
 * @param {number} [offsetMs] - audio offset in milliseconds, clamped to +/-1500
 * @returns {{ play: function, update: function, setOffsetMs: function, offsetMs: number }}
 */
export default function setupAudioSync (videoEl, audioEl, offsetMs = AUDIO_OFFSET_MS) {

    let offsetMsValue = clampAudioOffsetMs(offsetMs);
    let offsetSeconds = offsetMsValue / 1000;
    let offsetSettleTimer = 0;

    /**
     * Change the audio offset while playing. The new value applies at once to the drift
     * target; once it stops changing (slider released) the audio is re-seeked into place
     * instead of being rate-nudged across a large step.
     *
     * @param {number} ms - offset in milliseconds, clamped to +/-1500
     */
    function setOffsetMs (ms) {
        offsetMsValue = clampAudioOffsetMs(ms);
        offsetSeconds = offsetMsValue / 1000;
        clearTimeout(offsetSettleTimer);
        offsetSettleTimer = setTimeout(() => { needsHardSync = true; }, OFFSET_CHANGE_SETTLE_MS);
    }

    /** True while a seek correction is in flight, to avoid stacking seeks. */
    let seeking = false;

    /** Seek into place on the next update (start, resume, video seek) instead of nudging. */
    let needsHardSync = true;

    /** performance.now() of the last drift-triggered seek, for the cooldown. */
    let lastSeekAt = -Infinity;

    /** Estimated audio stall per seek, in seconds; the next seek aims this far ahead. */
    let seekLeadSeconds = 0;

    /** The rate the audio should play at when in sync: the video's own rate. */
    function baseRate () {
        return videoEl ? videoEl.playbackRate : 1;
    }

    function setAudioRate (rate) {
        // Avoid redundant assignments: each one fires 'ratechange' on the audio element.
        if (Math.abs(audioEl.playbackRate - rate) > 1e-4) audioEl.playbackRate = rate;
    }

    /**
     * Start the audio. Called from user gestures and from the video's own 'play' event.
     * @returns {void}
     */
    function play () {
        if (!audioEl) return;

        if (videoEl) {
            audioEl.playbackRate = videoEl.playbackRate;
        }

        const result = audioEl.play();
        if (result && typeof result.catch === 'function') {
            result.catch((err) => {
                console.warn("Audio playback was blocked or failed:", err);
            });
        }
    }

    if (videoEl && audioEl) {

        // Mirror the video's transport state onto the audio element so the pair stays together.

        // The video can be paused and resumed by the browser or the headset (session start,
        // tab hidden, headset taken off). On 'play' we must restart the audio, otherwise it
        // stays silent for the rest of the session.
        videoEl.addEventListener('play', () => {
            audioEl.playbackRate = videoEl.playbackRate;
            needsHardSync = true;
            play();
        });

        // 'playing' fires when playback resumes after a buffering stall. 'play' does NOT
        // fire again at that point, so without this the audio would stay paused for good
        // after the first stall.
        videoEl.addEventListener('playing', () => {
            needsHardSync = true;
            play();
        });

        videoEl.addEventListener('pause', () => {
            if (!audioEl.paused) audioEl.pause();
        });

        videoEl.addEventListener('ended', () => {
            if (!audioEl.paused) audioEl.pause();
        });

        // While the video is stalled for buffering, hold the audio too so the pair
        // does not drift apart during the stall. 'playing' resumes it.
        videoEl.addEventListener('waiting', () => {
            if (!audioEl.paused) audioEl.pause();
        });

        // Keep the audio rate locked to the video's.
        videoEl.addEventListener('ratechange', () => {
            audioEl.playbackRate = videoEl.playbackRate;
        });

        // After the video seeks, put the audio straight into place rather than nudging.
        videoEl.addEventListener('seeked', () => {
            needsHardSync = true;
        });

    }

    /**
     * Per-frame drift correction. Cheap: it adjusts playbackRate, and seeks only on
     * start/resume or a large drift.
     */
    function update () {
        if (!audioEl || !videoEl) return;
        if (audioEl.paused || audioEl.seeking || seeking) return;
        if (videoEl.readyState < videoEl.HAVE_CURRENT_DATA) return;

        const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
        const rawTarget = videoEl.currentTime + offsetSeconds;
        const target = resolveTarget(rawTarget, duration);

        // Compare positions in loop space so being on opposite sides of the loop point
        // is not mistaken for a huge drift.
        const delta = loopDelta(audioEl.currentTime, target, duration);
        if (Math.abs(delta) <= DRIFT_TOLERANCE_SECONDS) {
            needsHardSync = false;
            setAudioRate(baseRate());
            return;
        }

        // Near the loop point the two elements can still be on opposite sides of the
        // wrap, so a correction would be a seek across the whole clip. Skip it; the
        // next loop iteration re-syncs naturally.
        //
        // Measure the distance to the nearest loop boundary (0 or duration) using the
        // WRAPPED target, so a negative offset at the start of the clip -- whose raw
        // target is below zero and would otherwise wrap to the tail -- is caught too.
        if (duration > 0) {
            const wrapped = ((rawTarget % duration) + duration) % duration;
            const distanceToLoop = Math.min(wrapped, duration - wrapped);
            if (distanceToLoop < LOOP_GUARD_SECONDS) {
                setAudioRate(baseRate());
                return;
            }
        }

        const now = performance.now();
        const largeDrift = Math.abs(delta) >= HARD_SEEK_SECONDS;
        const cooledDown = (now - lastSeekAt) >= SEEK_COOLDOWN_SECONDS * 1000;

        if (!needsHardSync && !(largeDrift && cooledDown)) {
            // Small drift, or a large one inside the cooldown: nudge the rate. Positive
            // delta means the audio is behind, so play it slightly faster.
            const correction = Math.max(-RATE_CORRECTION_MAX,
                Math.min(RATE_CORRECTION_MAX, delta * RATE_CORRECTION_GAIN));
            setAudioRate(baseRate() * (1 + correction));
            return;
        }

        // Set the flag only after the assignment succeeds. If the seek throws, the flag
        // stays false so the next frame can retry -- otherwise the flag would latch on
        // forever and drift correction would never run again.
        try {
            setAudioRate(baseRate());
            audioEl.currentTime = resolveTarget(target + seekLeadSeconds * baseRate(), duration);
            needsHardSync = false;
            lastSeekAt = now;
            seeking = true;
            audioEl.addEventListener('seeked', () => { seeking = false; }, { once: true });
            // Measure how long the audio was stalled by this seek ('playing' fires when it
            // resumes; if it never stalled, the 'seeked' time is used) and fold it into the lead.
            const measure = () => {
                audioEl.removeEventListener('playing', measure);
                audioEl.removeEventListener('seeked', onSeeked);
                const stall = Math.min(SEEK_LEAD_MAX_SECONDS, (performance.now() - now) / 1000);
                seekLeadSeconds = seekLeadSeconds === 0 ? stall : 0.5 * seekLeadSeconds + 0.5 * stall;
            };
            const onSeeked = () => {
                // No stall: resume was immediate.
                if (!audioEl.paused && audioEl.readyState >= audioEl.HAVE_FUTURE_DATA) measure();
            };
            audioEl.addEventListener('playing', measure);
            audioEl.addEventListener('seeked', onSeeked);
        } catch (err) {
            // Seeking can throw if the media is not seekable yet; ignore and retry next frame.
            seeking = false;
        }
    }

    return {
        play,
        update,
        setOffsetMs,
        get offsetMs () { return offsetMsValue; },
    };
}
