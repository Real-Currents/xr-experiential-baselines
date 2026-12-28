/**
 * RTP time helpers for the WebRTC path.
 *
 * Audio and video travel as separate RTP streams with independent, random timestamp bases
 * (video 90 kHz, audio usually 48 kHz). To show a picture "delay ms after the sound", both
 * must be mapped onto one timeline. The common timeline used here is the SENDER's clock
 * (absolute ms: performance.timeOrigin + performance.now() on the sending side).
 *
 * Mapping sources, in order of generality:
 *   1. RTCP sender reports (RTP <-> NTP). The standard answer, but browsers do not expose
 *      them to script. Not usable.
 *   2. abs-capture-time header extension: per-frame capture time on the sender's clock
 *      (RTCEncodedVideoFrame metadata captureTime; RTCRtpSynchronizationSource
 *      captureTimestamp). Needs the extension negotiated and a sender that sets it.
 *      NOT implemented or tested here.
 *   3. Loopback side channel (implemented, test page only): the sending page taps its own
 *      encoded frames and reports (RTP timestamp, time) pairs directly.
 *
 * Anything providing { videoOffsetUs(), audioRtpToTimelineMs(rtp) } can be used by
 * RtcEncodedSource / RtcAudioClock.
 */

/** Unwraps 32-bit RTP timestamps into a monotonic number. */
export class RtpUnwrapper {
    constructor () {
        this.last = null;
        this.cycles = 0;
    }

    unwrap (ts) {
        if (this.last !== null) {
            const diff = ts - this.last;
            if (diff < -0x80000000) this.cycles++;
            else if (diff > 0x80000000) this.cycles--;
        }
        this.last = ts;
        return ts + this.cycles * 0x100000000;
    }
}

/** Sliding-window minimum (monotonic deque). */
class WindowMin {
    constructor (windowMs) {
        this.windowMs = windowMs;
        this.items = []; // {t, v}, v increasing
    }

    add (t, v) {
        while (this.items.length && this.items[this.items.length - 1].v >= v) this.items.pop();
        this.items.push({ t, v });
        while (this.items.length && this.items[0].t < t - this.windowMs) this.items.shift();
    }

    get value () {
        return this.items.length ? this.items[0].v : null;
    }
}

/**
 * Mapping 3: built from the sender's own (rtp, time) reports. For each stream the offset
 * (time - rtp/clockRate) is the time a frame left the encoder minus its RTP time; the
 * minimum over a sliding window is the best estimate of capture time (least encode delay)
 * and follows slow drift between the audio sample clock and the system clock.
 */
export class LoopbackSenderTimeline {
    constructor ({ videoClockRate = 90000, audioClockRate = 48000, windowMs = 10000 } = {}) {
        this.rate = { video: videoClockRate, audio: audioClockRate };
        this.unwrap = { video: new RtpUnwrapper(), audio: new RtpUnwrapper() };
        this.min = { video: new WindowMin(windowMs), audio: new WindowMin(windowMs) };
        this.samples = { video: 0, audio: 0 };
    }

    setAudioClockRate (rate) {
        if (rate > 0) this.rate.audio = rate;
    }

    addSenderSample (kind, rtp, tAbsMs) {
        const u = this.unwrap[kind].unwrap(rtp);
        this.min[kind].add(tAbsMs, tAbsMs - u / this.rate[kind] * 1000);
        this.samples[kind]++;
    }

    /** µs to add to a video chunk timestamp (unwrapped RTP in µs) to reach the timeline. */
    videoOffsetUs () {
        const off = this.min.video.value;
        return off === null ? null : off * 1000;
    }

    /** Sender time (ms) of an unwrapped audio RTP timestamp. */
    audioRtpToTimelineMs (rtpUnwrapped) {
        const off = this.min.audio.value;
        return off === null ? null : rtpUnwrapped / this.rate.audio * 1000 + off;
    }

    stats () {
        return {
            kind: 'loopback-sender-side-channel',
            senderSamples: { ...this.samples },
            audioClockRate: this.rate.audio,
            videoOffsetMs: this.min.video.value,
            audioOffsetMs: this.min.audio.value,
        };
    }
}
