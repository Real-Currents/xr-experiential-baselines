/**
 * Audio sync for the hidden #audio element.
 *
 * The visual video (#video) is muted and feeds the WebGL texture / XRQuadLayer. The hidden
 * #audio element plays the same file's audio track and is kept in step with the video by
 * seeking it to `video.currentTime + AUDIO_OFFSET_MS`.
 *
 * Seeking is used rather than a Web Audio DelayNode because a DelayNode can only delay
 * audio; seeking lets the offset be negative (audio behind the picture) as well.
 */

/**
 * Audio offset in milliseconds. Positive = audio plays ahead of the video,
 * negative = audio lags behind. Clamped to [-100, 100].
 */
export const AUDIO_OFFSET_MS = 0;

/** Maximum magnitude of the offset, in milliseconds. */
const AUDIO_OFFSET_LIMIT_MS = 100;

/**
 * Drift tolerance in seconds. Correction only fires when the pair has actually drifted,
 * so we do not seek (and glitch) on every frame.
 *
 * This tolerance bounds the accuracy of the offset: with a 20 ms tolerance, a requested
 * 100 ms offset lands somewhere in roughly 80-120 ms. Lower it for finer control at the
 * cost of more seeks (and more audible glitch risk) -- tune on the headset.
 */
export const DRIFT_TOLERANCE_SECONDS = 0.02;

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
 * @param {number} [offsetMs] - audio offset in milliseconds, clamped to +/-100
 * @returns {{ play: function, update: function, offsetMs: number }}
 */
export default function setupAudioSync (videoEl, audioEl, offsetMs = AUDIO_OFFSET_MS) {

    const offsetSeconds = clampAudioOffsetMs(offsetMs) / 1000;

    /** True while a seek correction is in flight, to avoid stacking seeks. */
    let seeking = false;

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
            play();
        });

        // 'playing' fires when playback resumes after a buffering stall. 'play' does NOT
        // fire again at that point, so without this the audio would stay paused for good
        // after the first stall.
        videoEl.addEventListener('playing', () => {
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

        // The video's own seeking does not need handling: the next update() corrects the
        // audio to the new position.

    }

    /**
     * Per-frame drift correction. Cheap: it only seeks when the pair has drifted
     * beyond the tolerance.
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
        if (Math.abs(delta) <= DRIFT_TOLERANCE_SECONDS) return;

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
            if (distanceToLoop < LOOP_GUARD_SECONDS) return;
        }

        // Set the flag only after the assignment succeeds. If the seek throws, the flag
        // stays false so the next frame can retry -- otherwise the flag would latch on
        // forever and drift correction would never run again.
        try {
            audioEl.currentTime = target;
            seeking = true;
            audioEl.addEventListener('seeked', () => { seeking = false; }, { once: true });
        } catch (err) {
            // Seeking can throw if the media is not seekable yet; ignore and retry next frame.
            seeking = false;
        }
    }

    return {
        play,
        update,
        offsetMs: clampAudioOffsetMs(offsetMs),
    };
}
