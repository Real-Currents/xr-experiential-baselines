/**
 * Video delay by our own buffer of compressed frames (opt-in with `?pipeline=buffer`).
 *
 * Source-agnostic core. A source adapter pushes encoded video chunks with timestamps; this
 * holds them compressed and hands each one to a WebCodecs VideoDecoder only shortly before
 * it is due, so that a frame is shown when
 *
 *     clock.nowMs() - delayMs  >=  frame timestamp (mapped onto the clock's timeline)
 *
 * The sound is the clock and is never touched: nothing here sets playbackRate or seeks.
 * Raising the delay holds the current picture until the clock catches up. Lowering it
 * decodes forward through the queue and skips showing the frames that are already late.
 * A chunk is never dropped before decoding while the decoder can still use it, because
 * later frames depend on it. Chunks are dropped only when they cannot be decoded (no key
 * frame since a decoder (re)start) or when a live source overruns the queue limit; both are
 * counted in stats().
 *
 * Nothing in here knows about files, mp4, durations, looping or keyframe spacing. Source
 * adapters live in ./sources/, clocks in ./AudioClock.js, display in ./FrameSink.js.
 *
 * Chunk shape accepted by push():
 *   { type: 'key' | 'delta', timestampUs: number, durationUs?: number, data: Uint8Array,
 *     decodeTimestampUs?: number,   // only for streams with reordering (B-frames in a file);
 *                                   // WebRTC never reorders, so live sources leave it out
 *     discontinuity?: boolean }     // set by the source on the first chunk after a loss; if
 *                                   // that chunk is not a key frame, decoding waits for one
 *
 * Decode look-ahead: a chunk is handed to the decoder up to `decodeLeadMs` before it is due,
 * and the decoded frame waits (at most `maxReadyFrames` of them) until its time, so it is on
 * screen on time rather than late by the decode time.
 *
 * Decoded frames are VideoFrames backed by scarce decoder memory (a 4128x2208 frame is about
 * 14 MB; 1.5 s at 90 fps would be about 1.8 GB). At most `maxReadyFrames` decoded frames are
 * kept waiting, every frame that is not shown is closed at once, and the sink closes the
 * frame it replaces.
 */

import { DEFAULT_VIDEO_DELAY_MS } from '../config/videoDelay.js';

const DEFAULTS = {
    delayMs: DEFAULT_VIDEO_DELAY_MS,
    /** Decoded frames allowed to wait for their turn (not counting the one on screen). */
    maxReadyFrames: 3,
    /** Chunks handed to the decoder whose frames have not come out yet. */
    maxDecodesInFlight: 6,
    /** Hand a chunk to the decoder this long before it is due, to absorb decode time. */
    decodeLeadMs: 120,
    /** A live source that gets this far ahead of what is shown is cut back to a key frame. */
    maxQueueMs: 6000,
    /** Window for the min/max/mean of the measured delay in stats(). */
    delayWindowMs: 2000,
    /** An unshown frame more than this past due counts as droppedLate, else skippedDisplayRate. */
    lateThresholdMs: 40,
    /** Repeat an unanswered key frame request after this long. */
    keyRequestRetryMs: 1000,
    hardwareAcceleration: 'prefer-hardware',
};

export default class EncodedFrameBuffer {

    /**
     * @param {object} opts
     * @param {{nowMs(): (number|null)}} opts.clock - the audio clock (see AudioClock.js)
     * @param {{kind: string, show(frame: VideoFrame): void, dispose?(): void, stats?(): object}} opts.sink
     * @param {(reason: string) => void} [opts.onKeyFrameNeeded] - ask the source for a key frame
     *   (WebRTC: picture loss indication); called at most once per need
     * @param {Function} [opts.VideoDecoder] - injectable for tests
     * @param {Function} [opts.EncodedVideoChunk] - injectable for tests
     * @param {() => number} [opts.now] - wall clock in ms, injectable for tests
     */
    constructor (opts = {}) {
        this.opts = { ...DEFAULTS, ...opts };
        this.clock = opts.clock;
        this.sink = opts.sink;
        this.onKeyFrameNeeded = opts.onKeyFrameNeeded || null;
        this.VideoDecoderImpl = opts.VideoDecoder || globalThis.VideoDecoder;
        this.EncodedVideoChunkImpl = opts.EncodedVideoChunk || globalThis.EncodedVideoChunk;
        this.wallNow = opts.now || (() => performance.now());

        this.delayMs = this.opts.delayMs;
        /** Added to a chunk timestamp to put it on the clock's timeline (µs). null = not known
         *  yet (a live source sets it once its timestamp mapping is established). */
        this.timelineOffsetUs = opts.timelineOffsetUs === undefined ? 0 : opts.timelineOffsetUs;
        this.lastKeyRequestAt = -Infinity;

        /** Compressed chunks not yet handed to the decoder, in decode order. */
        this.queue = [];
        this.queueBytes = 0;
        /** Decoded frames waiting to be shown, ordered by timestamp. */
        this.ready = [];
        /** Timestamp (µs) of the frame on screen, or null. */
        this.shownTimestampUs = null;

        this.decoder = null;
        this.config = null;
        this.configState = 'none'; // none | checking | configured | unsupported | error
        this.hwRequested = this.opts.hardwareAcceleration;
        this.hwUsed = null;
        this.hwSupported = null;
        this.needKey = true;
        this.keyRequestPending = false;
        this.inDecoder = 0;
        this.disposed = false;

        this.counts = {
            pushed: 0,
            decodeCalls: 0,
            decoded: 0,
            shown: 0,
            /** Decoded but never shown because it was already late (catch-up after lowering the delay, or slow decode). */
            droppedLate: 0,
            /** Decoded on time but replaced by a newer frame before the next render: the display
             *  runs slower than the video (e.g. 90 fps video on a 60 Hz screen). Not a pipeline loss. */
            skippedDisplayRate: 0,
            droppedOverCap: 0,
            droppedNoKey: 0,
            droppedOverflow: 0,
            decoderErrors: 0,
            decoderRestarts: 0,
            keyFrameRequests: 0,
            starvedTicks: 0,
            /** 1 once the first frame was shown ahead of the clock (preroll). */
            prerollShown: 0,
        };
        /** True while the preroll frame is on screen and playback has not reached a due frame. */
        this.prerollActive = false;
        this.lastError = null;
        this.delaySamples = [];
        this.lastActualDelayMs = null;
    }

    // ---- configuration ---------------------------------------------------------------------

    /**
     * @param {VideoDecoderConfig} config - codec, codedWidth, codedHeight, description?
     *   hardwareAcceleration is filled in from the constructor option.
     */
    async configure (config) {
        this.config = { ...config };
        this.configState = 'checking';
        const VD = this.VideoDecoderImpl;
        let accel = this.hwRequested;
        try {
            const res = await VD.isConfigSupported({ ...this.config, hardwareAcceleration: accel });
            this.hwSupported = !!res.supported;
            if (!res.supported && accel !== 'no-preference') {
                accel = 'no-preference';
                const res2 = await VD.isConfigSupported({ ...this.config, hardwareAcceleration: accel });
                if (!res2.supported) {
                    this.configState = 'unsupported';
                    this.lastError = `codec not supported: ${this.config.codec}`;
                    return false;
                }
            }
        } catch (err) {
            this.configState = 'error';
            this.lastError = String(err && err.message || err);
            return false;
        }
        if (this.disposed) return false;
        this.hwUsed = accel;
        this.startDecoder();
        return true;
    }

    startDecoder () {
        if (this.decoder && this.decoder.state !== 'closed') {
            try { this.decoder.close(); } catch (e) { /* already closed */ }
        }
        this.inDecoder = 0;
        this.needKey = true;
        this.decoder = new this.VideoDecoderImpl({
            output: (frame) => this.onOutput(frame),
            error: (err) => this.onDecoderError(err),
        });
        this.decoder.configure({ ...this.config, hardwareAcceleration: this.hwUsed });
        this.configState = 'configured';
    }

    /** Map source timestamps onto the clock's timeline (µs added to every chunk timestamp; null = unknown, nothing is shown). */
    setTimelineOffsetUs (us) {
        this.timelineOffsetUs = us;
    }

    setDelayMs (ms) {
        this.delayMs = Math.max(0, Number(ms) || 0);
    }

    // ---- input -----------------------------------------------------------------------------

    /** Accept one encoded chunk from a source adapter. Never decodes here. */
    push (chunk) {
        if (this.disposed) return;
        const data = chunk.data;
        this.queue.push({
            type: chunk.type === 'key' ? 'key' : 'delta',
            timestampUs: chunk.timestampUs,
            decodeTimestampUs: chunk.decodeTimestampUs ?? chunk.timestampUs,
            durationUs: chunk.durationUs || 0,
            discontinuity: !!chunk.discontinuity,
            data,
        });
        this.queueBytes += data.byteLength;
        this.counts.pushed++;
        this.enforceQueueLimit();
    }

    /**
     * Drop everything and wait for a key frame. For a source restart or a WebRTC reconnect.
     * The picture on screen stays until a new frame is due.
     */
    reset () {
        this.queue = [];
        this.queueBytes = 0;
        for (const f of this.ready) f.close();
        this.ready = [];
        if (this.decoder && this.decoder.state === 'configured') {
            this.decoder.reset();
            this.decoder.configure({ ...this.config, hardwareAcceleration: this.hwUsed });
        }
        this.inDecoder = 0;
        this.needKey = true;
    }

    /** A live source can run ahead of what we show; cut the queue back to a key frame. */
    enforceQueueLimit () {
        const q = this.queue;
        if (q.length < 2) return;
        const spanUs = q[q.length - 1].timestampUs - q[0].timestampUs;
        if (spanUs <= this.opts.maxQueueMs * 1000) return;
        // Keep the oldest key frame from which the rest fits under the limit.
        const newestAllowedStart = q[q.length - 1].timestampUs - this.opts.maxQueueMs * 1000;
        let k = -1;
        for (let i = 1; i < q.length; i++) {
            if (q[i].type === 'key' && q[i].timestampUs >= newestAllowedStart) { k = i; break; }
        }
        if (k < 0) {
            // No key frame to restart from: drop all and wait for one.
            this.dropQueueHead(q.length, 'droppedOverflow');
            this.needKey = true;
            this.requestKeyFrame('queue overflow without key frame');
        } else {
            this.dropQueueHead(k, 'droppedOverflow');
        }
    }

    dropQueueHead (n, counter) {
        const dropped = this.queue.splice(0, n);
        for (const c of dropped) this.queueBytes -= c.data.byteLength;
        this.counts[counter] += dropped.length;
    }

    requestKeyFrame (reason) {
        // Ask once; ask again if no key frame has arrived after keyRequestRetryMs.
        const now = this.wallNow();
        if (this.keyRequestPending && now - this.lastKeyRequestAt < this.opts.keyRequestRetryMs) return;
        this.keyRequestPending = true;
        this.lastKeyRequestAt = now;
        this.counts.keyFrameRequests++;
        if (this.onKeyFrameNeeded) this.onKeyFrameNeeded(reason);
    }

    // ---- decode ----------------------------------------------------------------------------

    /** Media time that should be on screen now, on the source's timeline (µs), or null. */
    mediaNowUs () {
        if (this.timelineOffsetUs === null) return null;
        const nowMs = this.clock.nowMs();
        if (nowMs === null || nowMs === undefined || Number.isNaN(nowMs)) return null;
        return (nowMs - this.delayMs) * 1000 - this.timelineOffsetUs;
    }

    /** Hand due chunks to the decoder, within the in-flight and ready-frame limits. */
    pump (mediaNowUs = this.mediaNowUs()) {
        if (mediaNowUs === null || this.configState !== 'configured') return;
        if (!this.decoder || this.decoder.state === 'closed') {
            this.counts.decoderRestarts++;
            this.startDecoder();
        }
        // A waiting frame whose successor is already due will never be shown: close it now so
        // catch-up after lowering the delay is not limited to a few frames per render tick.
        while (this.ready.length >= 2 && this.ready[1].timestamp <= mediaNowUs) {
            this.discardUnshown(this.ready.shift(), mediaNowUs);
        }
        const leadUs = this.opts.decodeLeadMs * 1000;
        while (this.queue.length > 0) {
            const next = this.queue[0];
            if (next.discontinuity && next.type !== 'key') this.needKey = true;
            if (this.needKey && next.type !== 'key') {
                // Undecodable without a preceding key frame.
                this.dropQueueHead(1, 'droppedNoKey');
                this.requestKeyFrame('decoder needs a key frame');
                continue;
            }
            if (next.decodeTimestampUs > mediaNowUs + leadUs) break;
            if (this.inDecoder >= this.opts.maxDecodesInFlight) break;
            if (this.ready.length >= this.opts.maxReadyFrames) break;

            this.queue.shift();
            this.queueBytes -= next.data.byteLength;
            if (next.type === 'key') {
                this.needKey = false;
                this.keyRequestPending = false;
            }
            try {
                this.decoder.decode(new this.EncodedVideoChunkImpl({
                    type: next.type,
                    timestamp: next.timestampUs,
                    duration: next.durationUs || undefined,
                    data: next.data,
                }));
                this.inDecoder++;
                this.counts.decodeCalls++;
            } catch (err) {
                this.onDecoderError(err);
                break;
            }
        }
    }

    onOutput (frame) {
        this.inDecoder = Math.max(0, this.inDecoder - 1);
        this.counts.decoded++;
        if (this.disposed) { frame.close(); return; }
        // Keep `ready` sorted by timestamp (decoders output in presentation order, but be safe).
        let i = this.ready.length;
        while (i > 0 && this.ready[i - 1].timestamp > frame.timestamp) i--;
        this.ready.splice(i, 0, frame);
        // Hard cap: never hold more than this many decoded frames.
        const cap = this.opts.maxReadyFrames + this.opts.maxDecodesInFlight;
        while (this.ready.length > cap) {
            this.ready.shift().close();
            this.counts.droppedOverCap++;
        }
        // Keep the decoder busy between render ticks (catch-up after lowering the delay).
        this.pump();
    }

    onDecoderError (err) {
        this.counts.decoderErrors++;
        this.lastError = String(err && err.message || err);
        this.inDecoder = 0;
        this.needKey = true;
        // The decoder is closed now; pump() restarts it on the next tick.
    }

    // ---- show ------------------------------------------------------------------------------

    /** Call once per rendered frame. Shows the newest due frame, closes late ones, refills. */
    tick () {
        if (this.disposed) return;
        const mediaNowUs = this.mediaNowUs();
        // Before anything has been shown, show the first decodable frame at once, even if the
        // clock is not running yet (file: before play; WebRTC: before the RTP mapping exists).
        if (this.shownTimestampUs === null) this.preroll();
        if (mediaNowUs === null) return;

        this.showDue(mediaNowUs);
        this.pump(mediaNowUs);
        // Frames decoded synchronously by pump (tests) or still due after refill.
        this.showDue(mediaNowUs);

        const onScreenUs = this.onScreenTimestampUs();
        if (onScreenUs !== null && !this.prerollActive) {
            const d = (mediaNowUs - onScreenUs) / 1000 + this.delayMs;
            this.lastActualDelayMs = d;
            const t = this.wallNow();
            this.delaySamples.push({ t, d });
            const cutoff = t - this.opts.delayWindowMs;
            while (this.delaySamples.length && this.delaySamples[0].t < cutoff) this.delaySamples.shift();
        }
        if (this.ready.length === 0 && this.queue.length === 0 && this.configState === 'configured') {
            this.counts.starvedTicks++;
        }
    }

    showDue (mediaNowUs) {
        let pick = -1;
        for (let i = 0; i < this.ready.length; i++) {
            if (this.ready[i].timestamp <= mediaNowUs) pick = i; else break;
        }
        if (pick < 0) return;
        const due = this.ready.splice(0, pick + 1);
        const frame = due.pop();
        for (const late of due) this.discardUnshown(late, mediaNowUs);
        this.prerollActive = false;
        this.shownTimestampUs = frame.timestamp;
        this.counts.shown++;
        this.sink.show(frame); // the sink owns the frame now and closes the one it replaces
    }

    /**
     * Preroll: decode the first key frame as soon as it is queued and show it as soon as it is
     * decoded, whatever the clock says. It stays on screen until playback reaches frames that
     * are due; the chunks after it are decoded normally, so nothing is skipped.
     */
    preroll () {
        if (this.configState !== 'configured') return;
        if (!this.decoder || this.decoder.state === 'closed') {
            this.counts.decoderRestarts++;
            this.startDecoder();
        }
        if (this.ready.length > 0) {
            const frame = this.ready.shift();
            this.shownTimestampUs = frame.timestamp;
            this.prerollActive = true;
            this.counts.prerollShown++;
            this.counts.shown++;
            this.sink.show(frame);
            return;
        }
        if (this.inDecoder > 0) return; // first frame on its way
        while (this.queue.length && this.queue[0].type !== 'key') {
            this.dropQueueHead(1, 'droppedNoKey');
            this.requestKeyFrame('waiting for a first key frame');
        }
        if (!this.queue.length) return;
        const first = this.queue.shift();
        this.queueBytes -= first.data.byteLength;
        this.needKey = false;
        this.keyRequestPending = false;
        try {
            this.decoder.decode(new this.EncodedVideoChunkImpl({
                type: 'key', timestamp: first.timestampUs, duration: first.durationUs || undefined, data: first.data,
            }));
            this.inDecoder++;
            this.counts.decodeCalls++;
        } catch (err) {
            this.onDecoderError(err);
        }
    }

    /** Close a frame that will never be shown and count why. */
    discardUnshown (frame, mediaNowUs) {
        const lateUs = mediaNowUs - frame.timestamp;
        frame.close();
        if (lateUs > this.opts.lateThresholdMs * 1000) this.counts.droppedLate++;
        else this.counts.skippedDisplayRate++;
    }

    /** Timestamp of the picture actually on screen: the sink's answer if it knows, else the last frame handed to it. */
    onScreenTimestampUs () {
        if (this.sink && this.sink.displayedTimestampUs) {
            const ts = this.sink.displayedTimestampUs();
            if (ts !== null && ts !== undefined) return ts;
        }
        return this.shownTimestampUs;
    }

    // ---- stats -----------------------------------------------------------------------------

    stats () {
        const q = this.queue;
        const queueMs = q.length
            ? (q[q.length - 1].timestampUs + q[q.length - 1].durationUs - q[0].timestampUs) / 1000
            : 0;
        const nowMs = this.clock.nowMs();
        const ds = this.delaySamples.map((s) => s.d);
        const onScreenUs = this.onScreenTimestampUs();
        const actualDelayMs = (nowMs !== null && onScreenUs !== null && this.timelineOffsetUs !== null && !this.prerollActive)
            ? nowMs - (onScreenUs + this.timelineOffsetUs) / 1000
            : null;
        return {
            targetDelayMs: this.delayMs,
            actualDelayMs,
            actualDelayWindowMs: ds.length ? {
                min: Math.min(...ds),
                max: Math.max(...ds),
                mean: ds.reduce((a, b) => a + b, 0) / ds.length,
                windowMs: this.opts.delayWindowMs,
            } : null,
            clockMs: nowMs,
            timelineOffsetUs: this.timelineOffsetUs,
            queue: { frames: q.length, bytes: this.queueBytes, ms: queueMs },
            preroll: this.prerollActive,
            readyFrames: this.ready.length,
            inDecoder: this.inDecoder,
            decodeQueueSize: this.decoder ? this.decoder.decodeQueueSize : 0,
            ...this.counts,
            dropped: this.counts.droppedLate + this.counts.droppedOverCap + this.counts.droppedNoKey + this.counts.droppedOverflow,
            hardwareAcceleration: {
                requested: this.hwRequested,
                used: this.hwUsed,
                supportedAsRequested: this.hwSupported,
            },
            decoderState: this.decoder ? this.decoder.state : this.configState,
            configState: this.configState,
            config: this.config ? { codec: this.config.codec, codedWidth: this.config.codedWidth, codedHeight: this.config.codedHeight } : null,
            needKey: this.needKey,
            lastError: this.lastError,
            sink: this.sink && this.sink.stats ? this.sink.stats() : (this.sink ? { kind: this.sink.kind } : null),
        };
    }

    dispose () {
        this.disposed = true;
        this.queue = [];
        this.queueBytes = 0;
        for (const f of this.ready) f.close();
        this.ready = [];
        if (this.decoder && this.decoder.state !== 'closed') {
            try { this.decoder.close(); } catch (e) { /* ignore */ }
        }
        if (this.sink && this.sink.dispose) this.sink.dispose();
    }
}
