// WebRTC loopback test for the compressed-frame video buffer. Dev only: served by Vite at
// /dev/webrtc-loopback.html and not listed in vite.config.js build inputs.

import EncodedFrameBuffer from '../src/pipeline/EncodedFrameBuffer.js';
import { DEFAULT_VIDEO_DELAY_MS, VIDEO_DELAY_STEP_MS, VIDEO_DELAY_MIN_MS, VIDEO_DELAY_MAX_MS } from '../src/config/videoDelay.js';
import { RtcAudioClock } from '../src/pipeline/AudioClock.js';
import { LoopbackSenderTimeline } from '../src/pipeline/rtc/RtpTimeline.js';
import RtcEncodedSource from '../src/pipeline/sources/RtcEncodedSource.js';

const q = new URLSearchParams(location.search);
const CODEC = (q.get('codec') || 'av1').toLowerCase();
const HW = q.get('hw') || 'prefer-hardware';
const INITIAL_DELAY = q.has('delay') ? Number(q.get('delay')) : DEFAULT_VIDEO_DELAY_MS;
const W = 640, H = 360, FPS = 30;
const CODE_BITS = 24, CODE_BLOCK = 20; // time code strip: 24 blocks of 20x20 px, top left
const absNow = () => performance.timeOrigin + performance.now();

const $ = (id) => document.getElementById(id);
const delayInput = $('delay');
// a range input snaps to min + n * step: min/max on the grid keep the default a valid value
delayInput.min = VIDEO_DELAY_MIN_MS;
delayInput.max = VIDEO_DELAY_MAX_MS;
delayInput.step = VIDEO_DELAY_STEP_MS;
delayInput.value = INITIAL_DELAY;
$('delayValue').textContent = INITIAL_DELAY;

// ---- sender: generated picture --------------------------------------------------------

const senderCanvas = $('sender');
const sctx = senderCanvas.getContext('2d');
let frameCounter = 0;

function drawSenderFrame () {
    const t = absNow();
    const flash = (t % 1000) < 66; // white flash on each whole second, with the beep
    sctx.fillStyle = flash ? '#fff' : '#203040';
    sctx.fillRect(0, 0, W, H);
    // 24-bit time code (sender ms mod 2^24), MSB first, read back by the receiver.
    const code = Math.floor(t) % (1 << CODE_BITS);
    for (let i = 0; i < CODE_BITS; i++) {
        const bit = (code >> (CODE_BITS - 1 - i)) & 1;
        sctx.fillStyle = bit ? '#fff' : '#000';
        sctx.fillRect(i * CODE_BLOCK, 0, CODE_BLOCK, CODE_BLOCK);
    }
    // Moving bar: one sweep per second.
    sctx.fillStyle = '#e33';
    sctx.fillRect(((t % 1000) / 1000) * (W - 20), 60, 20, 40);
    sctx.fillStyle = flash ? '#000' : '#fff';
    sctx.font = 'bold 48px monospace';
    sctx.fillText(`${(t / 1000 % 1000).toFixed(3)} s`, 20, 180);
    sctx.font = '28px monospace';
    sctx.fillText(`frame ${frameCounter++}`, 20, 240);
}

// ---- sender: generated sound ----------------------------------------------------------

function makeAudio () {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const tone = ctx.createOscillator();
    tone.frequency.value = 220;
    const toneGain = ctx.createGain();
    toneGain.gain.value = 0.03;
    tone.connect(toneGain).connect(dest);
    tone.start();

    const beep = ctx.createOscillator();
    beep.frequency.value = 880;
    const beepGain = ctx.createGain();
    beepGain.gain.value = 0;
    beep.connect(beepGain).connect(dest);
    beep.start();

    // Beep at each whole second of sender time (approximate: ignores Web Audio render latency).
    let scheduledUntil = 0;
    setInterval(() => {
        const now = absNow();
        for (let T = Math.ceil(now / 1000) * 1000; T < now + 1000; T += 1000) {
            if (T <= scheduledUntil) continue;
            const at = ctx.currentTime + (T - now) / 1000;
            beepGain.gain.setValueAtTime(0.25, at);
            beepGain.gain.setValueAtTime(0, at + 0.06);
            scheduledUntil = T;
        }
    }, 200);
    return { ctx, track: dest.stream.getAudioTracks()[0] };
}

// ---- receiver display: canvas sink that also reads the time code -----------------------

class CanvasFrameSink {
    constructor (canvas) {
        this.kind = 'canvas';
        this.ctx = canvas.getContext('2d');
        const strip = document.createElement('canvas');
        strip.width = CODE_BITS;
        strip.height = 1;
        this.strip = strip.getContext('2d', { willReadFrequently: true });
        this.displayedUs = null;
        this.timeCode = null;
        this.shown = 0;
    }

    show (frame) {
        this.ctx.drawImage(frame, 0, 0, W, H);
        const sx = frame.displayWidth / W, sy = frame.displayHeight / H;
        // Average each code block (inner part) down to one pixel and threshold it.
        this.strip.drawImage(frame, 0, 3 * sy, CODE_BITS * CODE_BLOCK * sx, (CODE_BLOCK - 6) * sy, 0, 0, CODE_BITS, 1);
        const px = this.strip.getImageData(0, 0, CODE_BITS, 1).data;
        let code = 0;
        for (let i = 0; i < CODE_BITS; i++) code = (code << 1) | (px[i * 4 + 1] > 128 ? 1 : 0);
        this.timeCode = code;
        this.displayedUs = frame.timestamp;
        this.shown++;
        frame.close(); // pixels are in the canvas now
    }

    displayedTimestampUs () {
        return this.displayedUs;
    }

    /** Sender time (ms) of the picture on screen, from its own time code. */
    pictureSenderMs () {
        if (this.timeCode === null) return null;
        const now = absNow();
        const mod = 1 << CODE_BITS;
        const age = (((Math.floor(now) % mod) - this.timeCode) % mod + mod) % mod;
        return Math.floor(now) - age;
    }

    stats () {
        return { kind: this.kind, shown: this.shown, timeCode: this.timeCode };
    }
}

// ---- wiring ---------------------------------------------------------------------------

async function start () {
    $('start').disabled = true;

    const timeline = new LoopbackSenderTimeline();
    const tapWorker = new Worker(new URL('../src/pipeline/rtc/rtcEncodedWorker.js', import.meta.url), { type: 'module' });
    tapWorker.onmessage = (e) => {
        const m = e.data;
        if (m.msg === 'sender-rtp') timeline.addSenderSample(m.kind, m.rtp, m.t);
        else if (m.msg === 'error' || (m.msg === 'generate-keyframe-result' && !m.ok)) console.warn('[sender tap]', m);
    };

    // Sender media.
    const videoTrack = senderCanvas.captureStream(0).getVideoTracks()[0];
    setInterval(() => { drawSenderFrame(); videoTrack.requestFrame(); }, 1000 / FPS);
    const audio = makeAudio();
    await audio.ctx.resume();

    const pc1 = new RTCPeerConnection();
    const pc2 = new RTCPeerConnection();
    pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate);

    // Separate MediaStreams: the browser only lip-syncs tracks of the same stream, and that
    // would fight our delay.
    const videoSender = pc1.addTrack(videoTrack, new MediaStream([videoTrack]));
    const audioSender = pc1.addTrack(audio.track, new MediaStream([audio.track]));
    videoSender.transform = new RTCRtpScriptTransform(tapWorker, { role: 'send-video' });
    audioSender.transform = new RTCRtpScriptTransform(tapWorker, { role: 'send-audio' });

    const videoTransceiver = pc1.getTransceivers().find((t) => t.sender === videoSender);
    // setCodecPreferences takes receiver capabilities (Chromium rejects sender-only codecs).
    const caps = RTCRtpReceiver.getCapabilities('video').codecs;
    const wanted = caps.filter((c) => c.mimeType.toLowerCase() === `video/${CODEC}`);
    let codecNote = `requested ${CODEC}`;
    if (wanted.length && videoTransceiver.setCodecPreferences) {
        videoTransceiver.setCodecPreferences([...wanted, ...caps.filter((c) => !wanted.includes(c))]);
    } else {
        codecNote += ' (not available; browser default used)';
    }

    // Receiver.
    let audioClock = null;
    const clock = { nowMs: () => (audioClock ? audioClock.nowMs() : null), stats: () => (audioClock ? audioClock.stats() : null) };
    const sink = new CanvasFrameSink($('receiver'));
    let source = null;
    const buffer = new EncodedFrameBuffer({
        clock,
        sink,
        delayMs: INITIAL_DELAY,
        hardwareAcceleration: HW,
        timelineOffsetUs: null, // set by the source once the RTP mapping is known
        onKeyFrameNeeded: () => source && source.requestKeyFrame(),
    });

    pc2.ontrack = (e) => {
        if (e.track.kind === 'audio') {
            const el = $('rxAudio');
            el.srcObject = new MediaStream([e.track]);
            el.play().catch((err) => console.warn('audio play', err));
            audioClock = new RtcAudioClock({ receiver: e.receiver, timeline });
        } else if (e.track.kind === 'video') {
            source = new RtcEncodedSource({
                receiver: e.receiver,
                buffer,
                timeline,
                // Only if sendKeyFrameRequest is missing: ask our own sender directly.
                fallbackKeyFrameRequest: () => tapWorker.postMessage({ cmd: 'generate-keyframe' }),
            });
            if (!source.start()) console.error('[loopback]', source.lastError);
        }
    };

    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await pc2.setRemoteDescription(offer);
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await pc1.setRemoteDescription(answer);

    const audioCodec = audioSender.getParameters().codecs?.[0];
    if (audioCodec) timeline.setAudioClockRate(audioCodec.clockRate);

    // Controls.
    delayInput.oninput = () => {
        buffer.setDelayMs(Number(delayInput.value));
        $('delayValue').textContent = delayInput.value;
    };
    $('loss').onclick = () => source && source.simulateLoss(5);
    $('reset').onclick = () => buffer.reset();
    $('key').onclick = () => source && source.requestKeyFrame();
    for (const id of ['loss', 'reset', 'key']) $(id).disabled = false;

    function frame () {
        buffer.tick();
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);

    // The browser's own receiver: its key frame requests (PLI) and what it decoded itself.
    let browserReceiver = null;
    setInterval(async () => {
        const all = await pc2.getStats();
        all.forEach((s) => {
            if (s.type === 'inbound-rtp' && s.kind === 'video') {
                browserReceiver = { pliCount: s.pliCount, firCount: s.firCount, framesDecoded: s.framesDecoded, keyFramesDecoded: s.keyFramesDecoded };
            }
        });
    }, 500);

    function stats () {
        const b = buffer.stats();
        const audioNow = clock.nowMs();
        const picMs = sink.pictureSenderMs();
        const onScreen = sink.displayedTimestampUs();
        return {
            ...b,
            clock: clock.stats(),
            source: source ? source.stats() : null,
            timeline: timeline.stats(),
            codecRequested: codecNote,
            browserReceiver,
            // Independent check from the picture's own time code (does not use the RTP mapping
            // for the picture; still uses it for the audio clock).
            pictureCheck: {
                delayByTimeCodeMs: (audioNow !== null && picMs !== null) ? audioNow - picMs : null,
                videoMappingErrorMs: (picMs !== null && onScreen !== null && b.timelineOffsetUs !== null)
                    ? (onScreen + b.timelineOffsetUs) / 1000 - picMs : null,
            },
            jsHeapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
        };
    }
    window.__videoBuffer = Object.freeze({ stats });
    window.__loopback = { pc1, pc2, source: () => source }; // for getStats() while testing

    setInterval(() => {
        const s = stats();
        const r = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);
        $('stats').textContent = JSON.stringify({
            targetDelayMs: s.targetDelayMs,
            actualDelayMs: r(s.actualDelayMs),
            window2s: s.actualDelayWindowMs && { min: r(s.actualDelayWindowMs.min), max: r(s.actualDelayWindowMs.max), mean: r(s.actualDelayWindowMs.mean) },
            pictureCheck: { delayByTimeCodeMs: r(s.pictureCheck.delayByTimeCodeMs), videoMappingErrorMs: r(s.pictureCheck.videoMappingErrorMs) },
            queue: s.queue,
            counts: { pushed: s.pushed, decoded: s.decoded, shown: s.shown, dropped: s.dropped, droppedLate: s.droppedLate, skippedDisplayRate: s.skippedDisplayRate, droppedNoKey: s.droppedNoKey, decoderErrors: s.decoderErrors },
            hardwareAcceleration: s.hardwareAcceleration,
            decoder: { state: s.decoderState, config: s.config, needKey: s.needKey, lastError: s.lastError },
            source: s.source,
            clock: s.clock,
            timeline: s.timeline,
            codecRequested: s.codecRequested,
            browserReceiver: s.browserReceiver,
        }, null, 2);
    }, 250);
}

$('start').onclick = () => start().catch((err) => {
    console.error(err);
    $('stats').textContent = `start failed: ${err && err.message || err}`;
});
