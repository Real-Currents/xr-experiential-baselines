import { RtpUnwrapper } from './rtc/RtpTimeline.js';

/**
 * Audio clocks for EncodedFrameBuffer. The sound is the clock: a clock only reads time, it
 * never seeks the audio or changes its rate.
 *
 * Interface (all a clock needs):
 *   nowMs(): number | null   - current audio time on the clock's timeline, null if unknown
 *   stats(): object          - optional, for debugging
 *
 * ElementAudioClock is the file test source's clock; RtcAudioClock is the WebRTC one.
 */

/**
 * Reads an <audio> element's currentTime. Read-only: never writes currentTime or playbackRate.
 *
 * When the element loops (test file only), its currentTime jumps back to 0. The clock keeps
 * counting forward across the jump by adding the element's duration, so the timeline stays
 * monotonic; the file source does the same for its timestamps. Live sources never loop.
 */
export class ElementAudioClock {
    constructor (audioElement) {
        this.el = audioElement;
        this.loops = 0;
        this.lastRawSec = 0;
        this.loopPeriodSec = 0;
    }

    nowMs () {
        const el = this.el;
        if (!el || el.readyState < 1) return null; // HAVE_METADATA
        const raw = el.currentTime;
        // Wrapped around (loop): more than 1 s backwards while near the end before.
        if (raw + 1 < this.lastRawSec && Number.isFinite(el.duration) && this.lastRawSec > el.duration - 2) {
            this.loops++;
            this.loopPeriodSec = el.duration;
        }
        this.lastRawSec = raw;
        const period = Number.isFinite(el.duration) ? el.duration : this.loopPeriodSec;
        return (raw + this.loops * period) * 1000;
    }

    stats () {
        return {
            kind: 'element',
            paused: this.el ? this.el.paused : null,
            loops: this.loops,
            loopPeriodMs: Number.isFinite(this.el?.duration) ? this.el.duration * 1000 : null,
        };
    }
}

/**
 * WebRTC audio clock: the sender-clock time (ms) of the sound being played out now.
 *
 * Received audio plays through an <audio srcObject> element (or Web Audio). The receiver's
 * getSynchronizationSources() reports the RTP timestamp of the most recently played-out
 * audio and when that happened; between updates (every 10-20 ms) the clock extrapolates with
 * the local clock. `timeline.audioRtpToTimelineMs` maps audio RTP time onto the common
 * timeline (see RtpTimeline.js). Read-only: it never touches the audio.
 *
 * Not included: the audio output device's own latency after playout (constant; applies to
 * the file path's currentTime too).
 */
export class RtcAudioClock {
    constructor ({ receiver, timeline }) {
        this.receiver = receiver;
        this.timeline = timeline;
        this.unwrapper = new RtpUnwrapper();
        this.last = null;
        this.lastSource = null;
        this.timestampBase = null; // 'epoch' | 'performance'
    }

    nowMs () {
        const sources = this.receiver.getSynchronizationSources();
        if (!sources || !sources.length) return null;
        const src = sources[0];
        if (src.rtpTimestamp === undefined) return null;
        const absNow = performance.timeOrigin + performance.now();
        // The spec's DOMHighResTimeStamp base has differed between versions/browsers:
        // accept either an epoch-based or a performance.now()-based value.
        let playoutAbs = src.timestamp;
        if (Math.abs(src.timestamp - absNow) < 60000) {
            this.timestampBase = 'epoch';
        } else if (Math.abs(src.timestamp - performance.now()) < 60000) {
            this.timestampBase = 'performance';
            playoutAbs = performance.timeOrigin + src.timestamp;
        } else {
            this.timestampBase = 'unknown';
            return null;
        }
        const senderMs = this.timeline.audioRtpToTimelineMs(this.unwrapper.unwrap(src.rtpTimestamp));
        if (senderMs === null) return null;
        let v = senderMs + (absNow - playoutAbs);
        // Smooth tiny backwards steps from the coarse playout updates; follow real jumps.
        if (this.last !== null && v < this.last && this.last - v < 100) v = this.last;
        this.last = v;
        this.lastSource = { rtpTimestamp: src.rtpTimestamp, playoutAgeMs: absNow - playoutAbs, audioLevel: src.audioLevel };
        return v;
    }

    stats () {
        return { kind: 'rtc', timestampBase: this.timestampBase, lastSource: this.lastSource };
    }
}
