// Node simulation of EncodedFrameBuffer with a fake clock, decoder and sink.
// Run: node src/pipeline/__sim.mjs
// No browser, no real decoding: it checks the scheduling logic only.

import EncodedFrameBuffer from './EncodedFrameBuffer.js';
import RtcEncodedSource from './sources/RtcEncodedSource.js';
import { RtcAudioClock } from './AudioClock.js';
import { LoopbackSenderTimeline, RtpUnwrapper } from './rtc/RtpTimeline.js';

let failures = 0;
function check (name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

// ---- fakes -----------------------------------------------------------------------------

let simNowMs = 0;
let openFrames = 0;
let maxOpenFrames = 0;

class FakeFrame {
    constructor (timestamp) { this.timestamp = timestamp; this.closed = false; openFrames++; maxOpenFrames = Math.max(maxOpenFrames, openFrames); }
    close () { if (!this.closed) { this.closed = true; openFrames--; } }
}

class FakeChunk {
    constructor ({ type, timestamp, data }) { this.type = type; this.timestamp = timestamp; this.byteLength = data.byteLength; }
}

/** Decodes `fps` frames per second of sim time after `latencyMs`; errors on a delta after (re)configure. */
function makeDecoderClass ({ fps = 300, latencyMs = 5, failAtTimestamp = null } = {}) {
    const instances = [];
    class FakeDecoder {
        static async isConfigSupported (cfg) { return { supported: true, config: cfg }; }
        constructor ({ output, error }) {
            this.output = output; this.error = error; this.state = 'unconfigured';
            this.pending = []; this.nextFreeMs = 0; this.needKey = true; this.decodedTs = [];
            instances.push(this);
        }
        get decodeQueueSize () { return this.pending.length; }
        configure () { this.state = 'configured'; this.needKey = true; }
        reset () { this.pending = []; this.state = 'unconfigured'; }
        close () { this.pending = []; this.state = 'closed'; }
        decode (chunk) {
            if (this.state !== 'configured') throw new Error('decode on ' + this.state);
            if (this.needKey && chunk.type !== 'key') {
                this.state = 'closed';
                queueMicrotask(() => this.error(new Error('key frame required')));
                return;
            }
            this.needKey = false;
            const start = Math.max(simNowMs, this.nextFreeMs);
            this.nextFreeMs = start + 1000 / fps;
            this.pending.push({ ts: chunk.timestamp, readyAt: this.nextFreeMs + latencyMs });
        }
        step () {
            while (this.state === 'configured' && this.pending.length && this.pending[0].readyAt <= simNowMs) {
                const p = this.pending.shift();
                if (failAtTimestamp !== null && p.ts === failAtTimestamp) {
                    this.state = 'closed'; this.pending = [];
                    this.error(new Error('injected decode error'));
                    return;
                }
                this.decodedTs.push(p.ts);
                this.output(new FakeFrame(p.ts));
            }
        }
    }
    FakeDecoder.instances = instances;
    return FakeDecoder;
}

class FakeSink {
    constructor () { this.kind = 'fake'; this.current = null; this.shownTs = []; }
    show (frame) { if (this.current) this.current.close(); this.current = frame; this.shownTs.push(frame.timestamp); }
}

// ---- harness ---------------------------------------------------------------------------

const FPS = 90;
const FRAME_US = 1e6 / FPS;

/**
 * Live-like source: frame i (timestamp i*FRAME_US) arrives when the clock reaches
 * timestamp - arrivalLeadMs. Key frame every keyEvery frames. Render ticks at renderHz.
 */
async function run ({ schedule, durationMs, decoder = {}, keyEvery = 180, arrivalLeadMs = 100, bufferOpts = {}, renderHz = 60, onTick = null, clockStartMs = 0 }) {
    simNowMs = 0; openFrames = 0; maxOpenFrames = 0;
    // The audio clock sits at 0 (paused, before play) until clockStartMs, then runs.
    const clock = { nowMs: () => Math.max(0, simNowMs - clockStartMs) };
    const clockNow = () => Math.max(0, simNowMs - clockStartMs);
    const sink = new FakeSink();
    const Dec = makeDecoderClass(decoder);
    const keyRequests = [];
    const buf = new EncodedFrameBuffer({
        clock, sink, VideoDecoder: Dec, EncodedVideoChunk: FakeChunk, now: () => simNowMs,
        onKeyFrameNeeded: (r) => keyRequests.push({ t: simNowMs, r }), ...bufferOpts,
    });
    await buf.configure({ codec: 'av01.0.16M.08', codedWidth: 4128, codedHeight: 2208 });

    let nextFrame = 0;
    let nextRender = 0;
    let maxQueueMs = 0;
    const samples = []; // {t, target, actual}
    const pushed = [];
    let si = 0;
    for (simNowMs = 0; simNowMs <= durationMs; simNowMs += 1) {
        while (si < schedule.length && schedule[si].t <= simNowMs) { buf.setDelayMs(schedule[si].delayMs); si++; }
        while ((nextFrame * FRAME_US) / 1000 - arrivalLeadMs <= clockNow()) {
            const ts = Math.round(nextFrame * FRAME_US);
            const type = nextFrame % keyEvery === 0 ? 'key' : 'delta';
            buf.push({ type, timestampUs: ts, durationUs: FRAME_US, data: new Uint8Array(40000) });
            pushed.push(ts);
            nextFrame++;
        }
        for (const d of Dec.instances) d.step();
        await Promise.resolve(); // let microtask errors fire
        if (simNowMs >= nextRender) {
            nextRender += 1000 / renderHz;
            buf.tick();
            if (onTick) onTick(buf, simNowMs);
            const s = buf.stats();
            maxQueueMs = Math.max(maxQueueMs, s.queue.ms);
            if (s.actualDelayMs !== null) samples.push({ t: simNowMs, target: s.targetDelayMs, actual: s.actualDelayMs });
        }
    }
    const decodedTs = Dec.instances.flatMap((d) => d.decodedTs);
    return { buf, sink, samples, maxQueueMs, pushed, decodedTs, keyRequests, Dec };
}

function windowStats (samples, fromMs, toMs) {
    const w = samples.filter((s) => s.t >= fromMs && s.t < toMs).map((s) => s.actual - s.target);
    return { min: Math.min(...w), max: Math.max(...w), mean: w.reduce((a, b) => a + b, 0) / w.length, n: w.length };
}

/** ms after `changeAt` until |actual - target| <= tol for good. */
function settleMs (samples, changeAt, endAt, tol = 50) {
    const w = samples.filter((s) => s.t >= changeAt && s.t < endAt);
    let lastBad = changeAt;
    for (const s of w) if (Math.abs(s.actual - s.target) > tol) lastBad = s.t;
    return lastBad - changeAt;
}

const fmt = (o) => Object.entries(o).map(([k, v]) => `${k}=${typeof v === 'number' ? v.toFixed(1) : v}`).join(' ');

// ---- 1. steady delays and slider moves ------------------------------------------------

{
    const schedule = [
        { t: 0, delayMs: 750 },
        { t: 10000, delayMs: 250 },
        { t: 20000, delayMs: 1250 },
        { t: 30000, delayMs: 750 },
        { t: 40000, delayMs: 0 },
        { t: 45000, delayMs: 1500 },
    ];
    const r = await run({ schedule, durationMs: 52000 });
    const s = r.buf.stats();

    for (const [from, to, label] of [[5000, 10000, 750], [15000, 20000, 250], [25000, 30000, 1250], [35000, 40000, 750], [42000, 45000, 0], [50000, 52000, 1500]]) {
        const w = windowStats(r.samples, from, to);
        check(`steady delay ${label} ms within 0..+12 ms (one 90 fps frame)`, w.min >= -0.5 && w.max <= 12, fmt(w));
    }
    for (const [at, end, label] of [[10000, 20000, '750->250'], [20000, 30000, '250->1250'], [30000, 40000, '1250->750'], [40000, 45000, '750->0'], [45000, 52000, '0->1500']]) {
        const ms = settleMs(r.samples, at, end);
        const raising = label === '250->1250' || label === '0->1500';
        // Raising holds the picture until the clock catches up: settles in exactly the step size.
        const limit = raising ? 1600 : 400;
        check(`settle ${label} within ${limit} ms`, ms <= limit, `settled after ${ms} ms`);
    }

    // Every pushed chunk was decoded, in order, none skipped (except the tail still queued).
    const decoded = r.decodedTs;
    let inOrder = true;
    for (let i = 1; i < decoded.length; i++) if (decoded[i] <= decoded[i - 1]) inOrder = false;
    const contiguous = decoded.every((ts, i) => ts === r.pushed[i]);
    check('no chunk dropped before decoding; decode order = push order', inOrder && contiguous && s.droppedNoKey === 0 && s.droppedOverflow === 0,
        `decoded=${decoded.length} pushed=${r.pushed.length} queued=${s.queue.frames} inDecoder=${s.inDecoder}`);
    check('decoded = pushed - still queued - in decoder', decoded.length === r.pushed.length - s.queue.frames - s.inDecoder);
    check('max decoded frames alive <= ready cap + in-flight + 1 on screen', maxOpenFrames <= 3 + 6 + 1, `maxOpen=${maxOpenFrames}`);
    check('every decoded frame closed or on screen at the end', openFrames === s.readyFrames + 1, `open=${openFrames} ready=${s.readyFrames}`);
    check('queue never exceeds delay + arrival lead + 1 frame (max delay 1500)', r.maxQueueMs <= 1500 + 100 + 12 + 1, `maxQueueMs=${r.maxQueueMs.toFixed(1)}`);
    check('no decoder errors', s.decoderErrors === 0);
    console.log('      counts:', fmt({ pushed: s.pushed, decoded: s.decoded, shown: s.shown, droppedLate: s.droppedLate, skippedDisplayRate: s.skippedDisplayRate, droppedOverCap: s.droppedOverCap }));
    // Shown frames are always increasing (never goes back in time on screen).
    let mono = true;
    for (let i = 1; i < r.sink.shownTs.length; i++) if (r.sink.shownTs[i] <= r.sink.shownTs[i - 1]) mono = false;
    check('picture never steps backwards', mono);
    // In steady state at 60 Hz render, nothing is late; only display-rate skips (90 fps > 60 Hz).
}

// ---- 1b. 90 Hz render (headset): steady state shows every frame ------------------------

{
    const r = await run({ schedule: [{ t: 0, delayMs: 750 }], durationMs: 12000, renderHz: 90 });
    const s = r.buf.stats();
    check('90 Hz render, steady 750: no late drops after start-up', s.droppedLate === 0, fmt({ shown: s.shown, droppedLate: s.droppedLate, skippedDisplayRate: s.skippedDisplayRate }));
}

// ---- 2. decoder slower than real time near its limit (90 fps source, 120 fps decode) ---

{
    const r = await run({ schedule: [{ t: 0, delayMs: 750 }, { t: 8000, delayMs: 250 }], durationMs: 16000, decoder: { fps: 120, latencyMs: 15 } });
    const w = windowStats(r.samples, 4000, 8000);
    check('slow decoder: steady 750 within 0..+12 ms', w.min >= -0.5 && w.max <= 12, fmt(w));
    const ms = settleMs(r.samples, 8000, 16000);
    check('slow decoder: 750->250 settles within 2000 ms', ms <= 2000, `settled after ${ms} ms`);
}

// ---- 3. decoder error: restart and recover at the next key frame -----------------------

{
    const failTs = Math.round(500 * FRAME_US); // frame 500, mid-GOP (key every 180)
    const r = await run({ schedule: [{ t: 0, delayMs: 750 }], durationMs: 15000, decoder: { failAtTimestamp: failTs } });
    const s = r.buf.stats();
    const w = windowStats(r.samples, 12000, 15000);
    check('decoder error counted', s.decoderErrors === 1, `errors=${s.decoderErrors} restarts=${s.decoderRestarts}`);
    check('recovers: steady delay again after error', w.min >= -0.5 && w.max <= 12, fmt(w));
    check('undecodable chunks until next key are counted and a key frame requested', s.droppedNoKey > 0 && r.keyRequests.length >= 1,
        `droppedNoKey=${s.droppedNoKey} keyRequests=${r.keyRequests.length}`);
}

// ---- 4. live overflow: source far ahead of the queue limit ------------------------------

{
    const r = await run({ schedule: [{ t: 0, delayMs: 750 }], durationMs: 6000, arrivalLeadMs: 4000, bufferOpts: { maxQueueMs: 2000 } });
    const s = r.buf.stats();
    check('overflow: queue held near limit (<= limit + one GOP of 2 s)', r.maxQueueMs <= 2000 + 2000 + 12, `maxQueueMs=${r.maxQueueMs.toFixed(0)} droppedOverflow=${s.droppedOverflow}`);
    check('overflow: drops counted, cut at key frames (no undecodable chunks)', s.droppedOverflow > 0 && s.droppedNoKey === 0);
}

// ---- 5. reset (reconnect) -------------------------------------------------------------

{
    let didReset = false;
    const r = await run({
        schedule: [{ t: 0, delayMs: 500 }], durationMs: 8000,
        onTick: (b) => { if (!didReset && simNowMs >= 4000) { didReset = true; b.reset(); } },
    });
    const s = r.buf.stats();
    const w = windowStats(r.samples, 7000, 8000);
    check('reset: resumes at steady delay after next key frame', w.min >= -0.5 && w.max <= 12, fmt(w));
    check('reset: no decoder errors', s.decoderErrors === 0, `droppedNoKey=${s.droppedNoKey}`);
}


// ---- 6. WebRTC chain: RtcEncodedSource + LoopbackSenderTimeline + RtcAudioClock ----------
//
// Fakes the browser pieces: worker messages, receiver.getParameters/getSynchronizationSources,
// performance. Sender clock = receiver clock (loopback). RTP bases start just below 2^32 so
// both streams wrap during the run. Ground truth: the sender time of the sound being played
// minus the sender time of the picture on screen.

async function runRtc ({ schedule, durationMs, startAtFrame = 0, lossAt = null, lossCount = 5, renderHz = 60 }) {
    const T0 = 1.766e12;
    const VFPS = 30, AUDIO_PKT_MS = 20;
    const vBase = 2 ** 32 - 90000 * 4;   // video RTP wraps after 4 s
    const aBase = 2 ** 32 - 48000 * 3;   // audio RTP wraps after 3 s
    const ENCODE_MS = 6, NET_MS = 25, AUDIO_OUT_MS = 60;
    const realPerf = globalThis.performance;
    let simMs = 0;
    globalThis.performance = { timeOrigin: T0, now: () => simMs };
    try {
        const timeline = new LoopbackSenderTimeline();
        const playedAudioSenderMs = () => T0 + simMs - AUDIO_OUT_MS; // sender time of sound heard now
        const audioReceiver = {
            getSynchronizationSources () {
                // Last whole packet played out, reported at its playout time.
                const senderMs = Math.floor(playedAudioSenderMs() / AUDIO_PKT_MS) * AUDIO_PKT_MS;
                if (senderMs < T0) return [];
                const rtp = (aBase + Math.round((senderMs - T0) * 48)) % 2 ** 32;
                return [{ rtpTimestamp: rtp, timestamp: T0 + simMs - (playedAudioSenderMs() - senderMs) }];
            },
        };
        const audioClock = new RtcAudioClock({ receiver: audioReceiver, timeline });
        const sink = new FakeSink();
        const Dec = makeDecoderClass({ fps: 300, latencyMs: 4 });
        let source = null;
        const buf = new EncodedFrameBuffer({
            clock: audioClock, sink, VideoDecoder: Dec, EncodedVideoChunk: FakeChunk, now: () => simMs,
            timelineOffsetUs: null, onKeyFrameNeeded: () => source.requestKeyFrame(),
        });
        const videoReceiver = { getParameters: () => ({ codecs: [{ payloadType: 45, mimeType: 'video/AV1', clockRate: 90000 }] }) };
        source = new RtcEncodedSource({ receiver: videoReceiver, buffer: buf, timeline });
        let keyRequested = false;
        source.worker = { postMessage: (m) => { if (m.cmd === 'keyframe') { keyRequested = true; queueMicrotask(() => source.onWorkerMessage({ msg: 'keyframe-result', ok: true })); } } };

        const inFlight = []; // video frames on the network: {arriveAt, msg}
        let nextV = 0, nextA = 0, nextRender = 0, si = 0, dropLeft = 0;
        const truthSamples = [];
        const senderMsOfFrame = new Map(); // unwrapped-µs key -> sender ms
        for (simMs = 0; simMs <= durationMs; simMs += 1) {
            simNowMs = simMs; // the fake decoder runs on simNowMs
            while (si < schedule.length && schedule[si].t <= simMs) { buf.setDelayMs(schedule[si].delayMs); si++; }
            // Sender: video frame captured at nextV/VFPS, leaves encoder ENCODE_MS later.
            while (nextV * 1000 / VFPS + ENCODE_MS <= simMs) {
                const capMs = nextV * 1000 / VFPS;
                const rtp = (vBase + Math.round(capMs * 90)) % 2 ** 32;
                timeline.addSenderSample('video', rtp, T0 + capMs + ENCODE_MS + (nextV % 3));
                const key = nextV === 0 || keyRequested;
                if (key) keyRequested = false;
                if (nextV >= startAtFrame) inFlight.push({ arriveAt: simMs + NET_MS, capMs, msg: { msg: 'video-frame', type: key ? 'key' : 'delta', rtp, payloadType: 45, width: 640, height: 360, data: new ArrayBuffer(1200) } });
                nextV++;
            }
            while (nextA * AUDIO_PKT_MS + 2 <= simMs) {
                timeline.addSenderSample('audio', (aBase + nextA * AUDIO_PKT_MS * 48) % 2 ** 32, T0 + nextA * AUDIO_PKT_MS + 2);
                nextA++;
            }
            while (inFlight.length && inFlight[0].arriveAt <= simMs) {
                const f = inFlight.shift();
                if (lossAt !== null && simMs >= lossAt) { dropLeft = lossCount; lossAt = null; }
                if (dropLeft > 0 && f.msg.type !== 'key') { dropLeft--; source.onWorkerMessage({ msg: 'dropped' }); continue; }
                source.onWorkerMessage(f.msg);
            }
            for (const d of Dec.instances) d.step();
            await Promise.resolve();
            if (simMs >= nextRender) {
                nextRender += 1000 / renderHz;
                buf.tick();
                const st = buf.stats();
                if (sink.current && st.actualDelayMs !== null) {
                    // Ground truth from the known capture time of the frame on screen.
                    const capMs = (sink.current.timestamp - Math.round(new RtpUnwrapper().unwrap(vBase) * 1e6 / 90000)) / 1000;
                    const truth = playedAudioSenderMs() - (T0 + capMs);
                    truthSamples.push({ t: simMs, target: st.targetDelayMs, actual: st.actualDelayMs, truth });
                }
            }
        }
        return { buf, source, truthSamples, clock: audioClock, timeline };
    } finally {
        globalThis.performance = realPerf;
    }
}

{
    const r = await runRtc({ schedule: [{ t: 0, delayMs: 750 }, { t: 8000, delayMs: 250 }, { t: 14000, delayMs: 1250 }], durationMs: 20000 });
    const s = r.buf.stats();
    for (const [from, to, label] of [[4000, 8000, 750], [10000, 14000, 250], [17000, 20000, 1250]]) {
        const w = r.truthSamples.filter((x) => x.t >= from && x.t < to);
        const truthErr = w.map((x) => x.truth - x.target);
        const measErr = w.map((x) => x.actual - x.truth);
        check(`rtc: true delay ${label} within 0..+34 ms (one 30 fps frame)`, w.length > 0 && Math.min(...truthErr) >= -1 && Math.max(...truthErr) <= 34,
            `min=${Math.min(...truthErr).toFixed(1)} max=${Math.max(...truthErr).toFixed(1)}`);
        // The loopback mapping sees when a frame LEFT its encoder, not when it was captured, so
        // stats are off by (video encode delay - audio encode delay) = 6 - 2 = 4 ms here.
        check(`rtc: stats delay matches truth within 5 ms at ${label} (encode-delay difference)`, w.length > 0 && Math.max(...measErr.map(Math.abs)) <= 5, `max |err|=${Math.max(...measErr.map(Math.abs)).toFixed(2)}`);
    }
    check('rtc: RTP wrap crossed with no drops or errors', s.droppedNoKey === 0 && s.decoderErrors === 0 && s.droppedOverflow === 0, fmt({ pushed: s.pushed, decoded: s.decoded, shown: s.shown }));
}
{
    const r = await runRtc({ schedule: [{ t: 0, delayMs: 750 }], durationMs: 6000, startAtFrame: 40 });
    const s = r.buf.stats(), src = r.source.stats();
    const w = r.truthSamples.filter((x) => x.t >= 4000).map((x) => x.truth - x.target);
    check('rtc: start mid-stream -> key frame requested, then steady', src.keyFrameRequests >= 1 && s.droppedNoKey >= 1 && w.length > 0 && Math.min(...w) >= -1 && Math.max(...w) <= 34,
        `keyRequests=${src.keyFrameRequests} droppedNoKey=${s.droppedNoKey} after: min=${Math.min(...w).toFixed(1)} max=${Math.max(...w).toFixed(1)}`);
}
{
    const r = await runRtc({ schedule: [{ t: 0, delayMs: 750 }], durationMs: 8000, lossAt: 3000, lossCount: 5 });
    const s = r.buf.stats(), src = r.source.stats();
    const w = r.truthSamples.filter((x) => x.t >= 6000).map((x) => x.truth - x.target);
    check('rtc: loss -> gap flagged, key frame requested, undecodable deltas skipped, recovers',
        src.gapsDetected === 1 && src.keyFrameRequests >= 1 && s.droppedNoKey >= 1 && s.decoderErrors === 0 && Math.min(...w) >= -1 && Math.max(...w) <= 34,
        `gaps=${src.gapsDetected} keyRequests=${src.keyFrameRequests} droppedNoKey=${s.droppedNoKey} after: min=${Math.min(...w).toFixed(1)} max=${Math.max(...w).toFixed(1)}`);
}

// ---- 7. preroll: first frame on screen before the clock runs ---------------------------

{
    let firstShownAt = null, prerollWhilePaused = true;
    const r = await run({
        schedule: [{ t: 0, delayMs: 750 }], durationMs: 9000, clockStartMs: 3000,
        onTick: (b, t) => {
            const st = b.stats();
            if (firstShownAt === null && st.shown > 0) firstShownAt = t;
            if (t > 200 && t < 3000 && !(st.preroll && st.actualDelayMs === null)) prerollWhilePaused = false;
        },
    });
    const s = r.buf.stats();
    const w = windowStats(r.samples, 6000, 9000);
    const contiguous = r.decodedTs.every((ts, i) => ts === r.pushed[i]);
    check('preroll: first frame shown before play (clock paused at 0)', firstShownAt !== null && firstShownAt < 100 && s.prerollShown === 1, `firstShownAt=${firstShownAt} ms prerollShown=${s.prerollShown}`);
    check('preroll: held while paused, flagged, delay not reported', prerollWhilePaused);
    check('preroll: after play, steady delay and preroll cleared', !s.preroll && w.min >= -0.5 && w.max <= 12, fmt(w));
    check('preroll: no chunk skipped', contiguous && s.droppedNoKey === 0, `decoded=${r.decodedTs.length}`);
}
{
    // Live: no timeline mapping yet (offset null) -> mediaNow is null, first key frame still shows.
    simNowMs = 0;
    const sink = new FakeSink();
    const Dec = makeDecoderClass({});
    const buf = new EncodedFrameBuffer({ clock: { nowMs: () => null }, sink, VideoDecoder: Dec, EncodedVideoChunk: FakeChunk, now: () => simNowMs, timelineOffsetUs: null });
    await buf.configure({ codec: 'vp8' });
    buf.push({ type: 'delta', timestampUs: 0, data: new Uint8Array(10) });   // joined mid-stream
    buf.push({ type: 'key', timestampUs: 33333, data: new Uint8Array(10) });
    buf.push({ type: 'delta', timestampUs: 66666, data: new Uint8Array(10) });
    for (simNowMs = 0; simNowMs < 100; simNowMs++) { for (const d of Dec.instances) d.step(); buf.tick(); }
    const s = buf.stats();
    check('preroll (live, no mapping yet): first key frame shown, earlier delta skipped, rest kept', sink.shownTs.length === 1 && sink.shownTs[0] === 33333 && s.droppedNoKey === 1 && s.queue.frames === 1 && s.preroll,
        `shown=${JSON.stringify(sink.shownTs)} droppedNoKey=${s.droppedNoKey} queued=${s.queue.frames}`);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exitCode = failures ? 1 : 0;
