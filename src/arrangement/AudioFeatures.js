/**
 * Live audio analysis for the arrangement world: band energies, a kick onset and hand-drum
 * onsets, computed in the client with Web Audio.
 *
 * WebRTC-applicable: the analyser reads a MediaStream. Today that stream is the <audio>
 * element's captureStream(), which taps the sound without rerouting it, so #audio keeps
 * playing through its own output with its timing untouched. Later the same code takes the
 * received WebRTC audio track (fromMediaStream). MediaElementSource is only a fallback for
 * browsers without captureStream(): it reroutes the element through Web Audio, so it is
 * connected on to the destination to stay audible.
 *
 * Per frame (update()): no allocations. All buffers are preallocated.
 */

const BANDS = {
    sub: [30, 60],      // sub-bass: the "owner" of a drop
    bass: [60, 150],    // kick and bass body
    lowmid: [150, 500],
    mid: [500, 2500],   // hand-drum body, vocals
    high: [2500, 8000], // hand-drum slaps, hats, risers
    air: [8000, 16000],
};
const BAND_NAMES = Object.keys(BANDS);

export default class AudioFeatures {
    constructor ({ fftSize = 2048 } = {}) {
        this.fftSize = fftSize;
        this.ctx = null;
        this.analyser = null;
        this.source = null;
        this.mode = null;          // 'stream' | 'element' | null
        this.ready = false;
        this.error = null;

        // outputs, 0..1 (adaptively normalised per band)
        this.level = Object.fromEntries(BAND_NAMES.map(k => [k, 0]));
        this.raw = Object.fromEntries(BAND_NAMES.map(k => [k, -100]));   // dB
        this.kick = 0;             // decaying 1 -> 0 envelope after each kick onset
        this.drum = 0;             // decaying envelope after each hand-drum onset
        this.drumBand = 0;         // 0 = mid-dominant hit, 1 = high-dominant hit (where to place it)
        this.onsetCount = 0;       // hand-drum onsets so far (consumers compare to last seen)
        this.kickCount = 0;
        this.lastOnsetClock = -1;  // performance.now() of the last hand-drum onset

        this._bins = null; this._prev = null; this._time = null;
        this._ranges = null; this._norm = null;
        this._fluxAvgP = 0; this._fluxAvgK = 0; this._lastDrumAt = 0; this._lastKickAt = 0;
    }

    /** Start from an <audio> element (today's file source). Call from a user gesture or 'playing'. */
    fromMediaElement (el) {
        if (this.source) return;
        try {
            this._ensureContext();
            const cap = el.captureStream || el.mozCaptureStream;
            if (cap) {
                const stream = cap.call(el);
                const attach = () => {
                    if (this.source || stream.getAudioTracks().length === 0) return false;
                    this._connect(this.ctx.createMediaStreamSource(stream), 'stream');
                    return true;
                };
                // the captured stream has no audio track until the element is playing
                if (!attach()) {
                    stream.addEventListener('addtrack', attach);
                    el.addEventListener('playing', attach);
                }
            } else {
                const src = this.ctx.createMediaElementSource(el);
                src.connect(this.ctx.destination); // keep it audible: the element now plays through Web Audio
                this._connect(src, 'element');
            }
        } catch (e) {
            this.error = String(e && e.message || e);
            console.warn('[arrangement] audio analysis unavailable:', e);
        }
    }

    /** Start from a MediaStream (a received WebRTC audio track). */
    fromMediaStream (stream) {
        if (this.source) return;
        this._ensureContext();
        this._connect(this.ctx.createMediaStreamSource(stream), 'stream');
    }

    /** Web Audio needs a user gesture to run; call this from one (click, Enter XR). */
    resume () { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); }

    _ensureContext () {
        if (this.ctx) return;
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC({ latencyHint: 'interactive' });
    }

    _connect (src, mode) {
        const ctx = this.ctx;
        const an = ctx.createAnalyser();
        an.fftSize = this.fftSize;
        an.smoothingTimeConstant = 0; // our own smoothing, so onsets stay sharp
        an.minDecibels = -100; an.maxDecibels = -10;
        src.connect(an);
        // An analyser must be pulled by the graph to keep processing: route it to the
        // destination through a silent gain. Nothing extra becomes audible.
        const mute = ctx.createGain(); mute.gain.value = 0;
        an.connect(mute); mute.connect(ctx.destination);

        const n = an.frequencyBinCount, hz = ctx.sampleRate / this.fftSize;
        this._bins = new Float32Array(n);
        this._prev = new Float32Array(n);
        this._time = new Float32Array(this.fftSize);
        this._ranges = BAND_NAMES.map(k => [Math.max(1, Math.round(BANDS[k][0] / hz)), Math.min(n, Math.round(BANDS[k][1] / hz))]);
        this._norm = BAND_NAMES.map(() => ({ lo: -70, hi: -30 }));
        this._percRange = [Math.round(250 / hz), Math.round(6000 / hz)];
        this._midSplit = Math.round(2500 / hz);
        this._kickRange = [Math.max(1, Math.round(40 / hz)), Math.round(150 / hz)];
        this.analyser = an; this.source = src; this.mode = mode; this.ready = true;
    }

    /** Waveform (time-domain, -1..1) for waveform geometry; valid after update(). */
    get waveform () { return this._time; }
    /** Frequency magnitudes in dB, per bin; valid after update(). */
    get spectrum () { return this._bins; }

    /**
     * @param {number} dt seconds since the last call (render delta)
     * @param {boolean} running false while the audio clock is paused (levels decay to rest)
     */
    update (dt, running = true) {
        const decay = Math.exp(-dt * 6);
        this.kick *= Math.exp(-dt * 7);
        this.drum *= Math.exp(-dt * 9);
        if (!this.ready || !running) {
            for (const k of BAND_NAMES) this.level[k] *= decay;
            return;
        }
        const an = this.analyser, bins = this._bins, prev = this._prev;
        an.getFloatFrequencyData(bins);
        an.getFloatTimeDomainData(this._time);
        // silence reads as -Infinity dB; floor it so differences and averages stay finite
        for (let i = 0; i < bins.length; i++) if (!(bins[i] > -100)) bins[i] = -100;

        // band levels (energy mean in dB), adaptive normalisation with slow-moving bounds
        for (let b = 0; b < BAND_NAMES.length; b++) {
            const [lo, hi] = this._ranges[b];
            let e = 0;
            for (let i = lo; i < hi; i++) e += Math.pow(10, bins[i] / 10);
            const db = 10 * Math.log10(e / Math.max(1, hi - lo) + 1e-12);
            const name = BAND_NAMES[b];
            this.raw[name] = db;
            const nm = this._norm[b];
            // bounds follow the signal: fast toward new extremes, slow back (~20 s)
            nm.hi = db > nm.hi ? nm.hi + (db - nm.hi) * 0.2 : nm.hi - dt * 0.6;
            nm.lo = db < nm.lo ? nm.lo + (db - nm.lo) * 0.2 : nm.lo + dt * 0.6;
            if (nm.hi - nm.lo < 18) nm.lo = nm.hi - 18;
            const v = Math.min(1, Math.max(0, (db - nm.lo) / (nm.hi - nm.lo)));
            // attack fast, release slower
            const cur = this.level[name];
            this.level[name] = v > cur ? cur + (v - cur) * 0.6 : cur + (v - cur) * (1 - decay);
        }

        // onsets: half-wave rectified spectral flux (dB domain), adaptive threshold
        let fluxP = 0, fluxK = 0, fluxMid = 0, change = 0;
        for (let i = this._percRange[0]; i < this._percRange[1]; i++) {
            const d = bins[i] - prev[i];
            change += d < 0 ? -d : d;
            if (d > 0) { fluxP += d; if (i < this._midSplit) fluxMid += d; }
        }
        // the analyser has not produced a new block since the last frame: nothing to compare
        if (change === 0) return;
        for (let i = this._kickRange[0]; i < this._kickRange[1]; i++) { const d = bins[i] - prev[i]; if (d > 0) fluxK += d; }
        prev.set(bins);
        this._fluxP = fluxP; this._fluxK = fluxK;
        const now = performance.now();
        const a = 1 - Math.exp(-dt * 2);
        this._fluxAvgP += (fluxP - this._fluxAvgP) * a;
        this._fluxAvgK += (fluxK - this._fluxAvgK) * a;
        // hand drums: mid/high flux spike, refractory 90 ms
        if (fluxP > this._fluxAvgP * 1.9 + 40 && now - this._lastDrumAt > 90) {
            this._lastDrumAt = now;
            this.onsetCount++;
            this.lastOnsetClock = now;
            this.drum = Math.min(1, (fluxP / (this._fluxAvgP * 1.9 + 40) - 1) * 0.8 + 0.4);
            this.drumBand = fluxMid > fluxP * 0.5 ? 0 : 1;
        }
        // kick: low flux spike, refractory 300 ms (under one beat at up to ~190 BPM; keeps
        // low hand-drum tones between kicks from counting as kicks)
        if (fluxK > this._fluxAvgK * 2.2 + 15 && now - this._lastKickAt > 300) {
            this._lastKickAt = now;
            this.kickCount++;
            this.kick = 1;
        }
    }

    stats () {
        const r = (x) => Math.round(x * 100) / 100;
        return {
            mode: this.mode, ready: this.ready, ctx: this.ctx ? this.ctx.state : null, error: this.error,
            level: Object.fromEntries(Object.entries(this.level).map(([k, v]) => [k, r(v)])),
            onsets: this.onsetCount, kicks: this.kickCount,
            flux: { p: Math.round(this._fluxP || 0), avgP: Math.round(this._fluxAvgP), k: Math.round(this._fluxK || 0), avgK: Math.round(this._fluxAvgK) },
        };
    }
}

export { BAND_NAMES };
