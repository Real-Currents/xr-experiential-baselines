/** mp4box is loaded on demand so the app bundle only pulls it in when this test source runs. */
let mp4box = null;

/**
 * Test source for EncodedFrameBuffer: streams an mp4 over HTTP range requests, demuxes the
 * video track with mp4box.js and pushes its samples as encoded chunks.
 *
 * Everything file-specific stays here. To exercise the core the way a live WebRTC receiver
 * would, chunks are released to the buffer in real time ("arrival"): a sample is pushed once
 * the audio clock reaches its timestamp minus `arrivalLeadMs`, as if it had just come off
 * the network. Samples fetched further ahead wait here, still compressed, up to
 * `prefetchMs`; fetching pauses beyond that, so memory stays flat.
 *
 * At the end of the file it starts again from the top (test convenience only) and offsets
 * the timestamps by the track duration so the timeline keeps increasing, matching
 * ElementAudioClock's handling of the looping soundtrack.
 */
export default class Mp4FileSource {

    /**
     * @param {object} opts
     * @param {string} opts.url
     * @param {import('../EncodedFrameBuffer.js').default} opts.buffer
     * @param {{nowMs(): (number|null)}} opts.clock
     * @param {number} [opts.arrivalLeadMs=100]
     * @param {number} [opts.prefetchMs=2000]
     * @param {number} [opts.rangeBytes=2 MiB]
     * @param {boolean} [opts.loop=true]
     * @param {() => (number|null)} [opts.loopPeriodUs] - period the clock loops at (the
     *   soundtrack's duration). Defaults to the video track duration, which can differ (the
     *   H.264 encode's video track is 76 ms longer than its audio).
     */
    constructor (opts) {
        this.url = opts.url;
        this.buffer = opts.buffer;
        this.clock = opts.clock;
        this.arrivalLeadMs = opts.arrivalLeadMs ?? 100;
        this.prefetchMs = opts.prefetchMs ?? 2000;
        this.rangeBytes = opts.rangeBytes ?? 2 * 1024 * 1024;
        this.loop = opts.loop ?? true;
        this.loopPeriodUs = opts.loopPeriodUs || null;

        /** Demuxed samples not yet released to the buffer. */
        this.pending = [];
        this.pendingBytes = 0;
        this.loopOffsetUs = 0;
        this.loops = 0;
        this.trimmedAtLoop = 0;
        this.trackDurationUs = 0;
        this.fileSize = null;
        this.fetching = false;
        this.stopped = false;
        this.bytesFetched = 0;
        this.fetchErrors = 0;
        this.lastError = null;
        this.configured = false;
        this.pass = null; // per-pass demux state
    }

    async start () {
        try {
            mp4box = mp4box || await import('mp4box');
        } catch (err) {
            this.lastError = `mp4box failed to load: ${err && err.message || err}`;
            return;
        }
        this.startPass();
    }

    startPass () {
        const file = mp4box.createFile();
        const pass = { file, nextPos: 0, trackId: null, nbSamples: 0, samplesSeen: 0, done: false };
        this.pass = pass;

        file.onError = (module, message) => {
            this.lastError = `${module}: ${message}`;
        };
        file.onReady = (info) => {
            const track = info.videoTracks[0];
            if (!track) { this.lastError = 'no video track'; return; }
            pass.trackId = track.id;
            pass.nbSamples = track.nb_samples;
            this.trackDurationUs = track.duration / track.timescale * 1e6;
            // Edit list: presentation time 0 is media time `media_time` (e.g. a B-frame delay
            // of 100 ms in the H.264 encode). The <audio> clock is in presentation time.
            const elst = file.getTrackById(track.id).edts?.elst?.entries?.[0];
            pass.editShiftUs = elst && elst.media_time > 0 ? elst.media_time / track.timescale * 1e6 : 0;
            if (!this.configured) {
                this.configured = true;
                this.buffer.configure({
                    codec: track.codec,
                    codedWidth: track.video.width,
                    codedHeight: track.video.height,
                    description: this.decoderDescription(file, track.id),
                });
            }
            file.setExtractionOptions(track.id, null, { nbSamples: 90 });
            file.start();
        };
        file.onSamples = (id, user, samples) => {
            const offset = this.loopOffsetUs - (pass.editShiftUs || 0);
            const period = this.loop && this.loopPeriodUs ? this.loopPeriodUs() : null;
            for (const s of samples) {
                // Looping test file only: the decode-order tail that lies past the end of the
                // soundtrack would overlap the next pass; nothing before it depends on it.
                if (period > 0 && s.dts * 1e6 / s.timescale - (pass.editShiftUs || 0) >= period) {
                    this.trimmedAtLoop++;
                    continue;
                }
                this.pending.push({
                    type: s.is_sync ? 'key' : 'delta',
                    timestampUs: offset + s.cts * 1e6 / s.timescale,
                    // Files may reorder (B-frames); the buffer feeds the decoder by decode time.
                    decodeTimestampUs: offset + s.dts * 1e6 / s.timescale,
                    durationUs: s.duration * 1e6 / s.timescale,
                    data: s.data,
                });
                this.pendingBytes += s.data.byteLength;
            }
            pass.samplesSeen += samples.length;
            file.releaseUsedSamples(id, samples[samples.length - 1].number + 1);
            if (pass.samplesSeen >= pass.nbSamples) pass.done = true;
        };
    }

    /** codec-specific config box (av1C / avcC / hvcC / vpcC) without its 8-byte box header. */
    decoderDescription (file, trackId) {
        const trak = file.getTrackById(trackId);
        for (const entry of trak.mdia.minf.stbl.stsd.entries) {
            const box = entry.av1C || entry.avcC || entry.hvcC || entry.vpcC;
            if (box) {
                const stream = new mp4box.DataStream(undefined, 0, mp4box.Endianness.BIG_ENDIAN);
                box.write(stream);
                return new Uint8Array(stream.buffer, 8);
            }
        }
        return undefined;
    }

    /** Call once per rendered frame: release arrived samples, keep the prefetch topped up. */
    tick () {
        if (this.stopped) return;
        const nowMs = this.clock.nowMs();
        if (nowMs !== null) {
            const arriveBeforeUs = (nowMs + this.arrivalLeadMs) * 1000;
            while (this.pending.length && this.pending[0].decodeTimestampUs <= arriveBeforeUs) {
                const s = this.pending.shift();
                this.pendingBytes -= s.data.byteLength;
                this.buffer.push(s);
            }
        }
        this.maybeFetch(nowMs);
    }

    maybeFetch (nowMs) {
        if (this.fetching || !this.pass) return;
        const pass = this.pass;
        if (pass.done) {
            if (!this.loop) return;
            // Demux the file again from the top; its samples queue up behind this pass's.
            this.loops++;
            const period = this.loopPeriodUs && this.loopPeriodUs();
            this.loopOffsetUs += (period > 0 ? period : this.trackDurationUs);
            this.startPass();
            return;
        }
        const aheadUs = this.pending.length
            ? this.pending[this.pending.length - 1].timestampUs - ((nowMs ?? 0) * 1000)
            : 0;
        if (pass.trackId !== null && aheadUs > this.prefetchMs * 1000) return;
        this.fetchRange(pass);
    }

    async fetchRange (pass) {
        this.fetching = true;
        const start = pass.nextPos;
        if (this.fileSize !== null && start >= this.fileSize) {
            pass.file.flush();
            pass.done = true;
            this.fetching = false;
            return;
        }
        const end = this.fileSize !== null
            ? Math.min(start + this.rangeBytes, this.fileSize) - 1
            : start + this.rangeBytes - 1;
        try {
            const res = await fetch(this.url, { headers: { Range: `bytes=${start}-${end}` } });
            if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
            const total = res.headers.get('Content-Range')?.split('/')[1];
            if (total && total !== '*') this.fileSize = Number(total);
            const ab = await res.arrayBuffer();
            if (this.stopped || pass !== this.pass) return;
            this.bytesFetched += ab.byteLength;
            const last = this.fileSize !== null && start + ab.byteLength >= this.fileSize;
            const next = pass.file.appendBuffer(mp4box.MP4BoxBuffer.fromArrayBuffer(ab, start), last);
            pass.nextPos = (typeof next === 'number' && next > start) ? next : start + ab.byteLength;
            if (last) {
                pass.file.flush();
                pass.done = true;
            }
        } catch (err) {
            this.fetchErrors++;
            this.lastError = String(err && err.message || err);
        } finally {
            this.fetching = false;
        }
    }

    stats () {
        const p = this.pending;
        return {
            kind: 'mp4-file',
            url: this.url,
            pendingFrames: p.length,
            pendingBytes: this.pendingBytes,
            pendingMs: p.length ? (p[p.length - 1].timestampUs - p[0].timestampUs) / 1000 : 0,
            bytesFetched: this.bytesFetched,
            fileSize: this.fileSize,
            loops: this.loops,
            trimmedAtLoop: this.trimmedAtLoop,
            trackDurationMs: this.trackDurationUs / 1000,
            fetchErrors: this.fetchErrors,
            lastError: this.lastError,
        };
    }

    stop () {
        this.stopped = true;
        this.pending = [];
        this.pendingBytes = 0;
        if (this.pass) this.pass.file.stop();
    }
}
