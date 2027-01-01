/**
 * Live input for the arrangement world: the device microphone instead of the recording.
 *
 * There is no cue map for live sound, so LiveCueGenerator listens to the analysis and writes
 * the arrangement as it happens (silence, intro, build, drop, peak, breakdown) into a
 * DataChannelCueSource, the same cue consumer a WebRTC source will feed. The world cannot
 * tell the difference.
 *
 * WebRTC-applicable: everything here reads a MediaStream (getUserMedia today, a received
 * audio track later) and the Web Audio clock. Nothing seeks, loops or knows a duration.
 */

/** Ask for the microphone with the browser's voice processing off (it would flatten music). */
export function startMicrophone () {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.reject(new Error('getUserMedia is not available (needs HTTPS)'));
    }
    return navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: false,
    });
}

/**
 * Clock for live sound: the analysing AudioContext's own time (ms, monotonic). Read-only.
 * Null until the context runs.
 */
export class LiveAudioClock {
    constructor (features) { this.features = features; }
    nowMs () {
        const ctx = this.features.ctx;
        if (!ctx || ctx.state !== 'running' || !this.features.ready) return null;
        return ctx.currentTime * 1000;
    }
    stats () { return { kind: 'live', state: this.features.ctx ? this.features.ctx.state : null }; }
}

const DROP_PLACES = ['bloom', 'surge', 'crest', 'finale'];

/** Minimum seconds in a section before the next change (drops may cut a build short). */
const MIN_SECTION_S = 4;

/**
 * Writes sections and drops for live sound into a DataChannelCueSource.
 *
 *   silence    quiet input for 2 s                         -> void
 *   intro      sound, low energy                           -> pulse
 *   build      energy rising above its recent average      -> tide
 *   drop       a jump in energy with kicks after a lull    -> bloom, surge, crest, finale (in turn)
 *   peak       still loud 24 s after a drop                -> crest
 *   breakdown  energy falls well below its recent average  -> dusk
 *
 * Also estimates the tempo from the kick onsets and sends it as a 'grid' cue.
 */
export class LiveCueGenerator {
    constructor (cues) {
        this.cues = cues;
        this.kind = null;
        this.since = -1e9;
        this.fast = 0; this.slow = 0; this.prevSlow = 0;
        this.quietFor = 0; this.riseFor = 0; this.fallFor = 0;
        this.drops = 0;
        this.lastKickCount = 0; this.kicks = [];
        this.lastGridAt = -1e9; this.tempo = 120;
    }

    /**
     * @param {number} t seconds on the live clock
     * @param {import('./AudioFeatures.js').default} f analysis (already updated this frame or the last)
     * @param {number} dt render delta (s)
     */
    update (t, f, dt) {
        dt = Math.min(Math.max(dt, 0), 0.1);
        const L = f.level;
        const e = 0.35 * L.bass + 0.25 * L.sub + 0.25 * L.mid + 0.15 * L.high;
        this.fast += (e - this.fast) * (1 - Math.exp(-dt / 0.3));
        this.slow += (e - this.slow) * (1 - Math.exp(-dt / 8));

        // silence from the raw level (the band levels adapt to whatever is there)
        const loudest = Math.max(f.raw.bass, f.raw.mid, f.raw.high);
        this.quietFor = loudest < -75 ? this.quietFor + dt : 0;
        this.riseFor = this.fast > this.slow + 0.08 ? this.riseFor + dt : 0;
        this.fallFor = this.fast < this.slow - 0.12 ? this.fallFor + dt : 0;

        this._tempo(t, f);

        const age = t - this.since;
        const k = this.kind;
        const kickRecent = f.kick > 0.3;

        if (this.quietFor > 2) { if (k !== 'silence') this._section(t, 'silence', 'void'); return; }
        if (k === null || k === 'silence') { this._section(t, 'intro', 'pulse'); return; }

        const lull = k === 'intro' || k === 'build' || k === 'breakdown';
        if (lull && age > 2 && kickRecent && this.fast > Math.max(0.6, this.slow + 0.18)) {
            const place = DROP_PLACES[this.drops++ % DROP_PLACES.length];
            const strength = Math.min(1, Math.max(0.4, (this.fast - this.slow) * 3));
            this._section(t, 'drop', place, strength);
            this.cues.push({ t, type: 'drop', place });
            return;
        }
        if (age < MIN_SECTION_S) return;

        if ((k === 'intro' || k === 'breakdown') && this.riseFor > 3) { this._section(t, 'build', 'tide'); return; }
        if ((k === 'drop' || k === 'peak') && this.fallFor > 3) { this._section(t, 'breakdown', 'dusk'); return; }
        if (k === 'drop' && age > 24 && this.fast > 0.55) { this._section(t, 'peak', 'crest'); return; }
        if (k === 'build' && this.riseFor === 0 && age > 12) { this._section(t, 'intro', 'pulse'); return; }
        if (k === 'breakdown' && this.fast < 0.3 && age > 8) { this._section(t, 'intro', 'pulse'); }
    }

    _section (t, kind, place, strength = 1) {
        this.kind = kind; this.since = t;
        this.cues.push({ t, type: 'section', kind, place, label: kind });
        const s = this.cues.sections[this.cues.sections.length - 1];
        if (s) s.strength = strength;
    }

    /** Tempo from the median interval of the last kicks (70-180 BPM), sent as a 'grid' cue. */
    _tempo (t, f) {
        if (f.kickCount === this.lastKickCount) return;
        this.lastKickCount = f.kickCount;
        this.kicks.push(t);
        if (this.kicks.length > 9) this.kicks.shift();
        if (this.kicks.length < 5) return;
        const iv = [];
        for (let i = 1; i < this.kicks.length; i++) iv.push(this.kicks[i] - this.kicks[i - 1]);
        iv.sort((a, b) => a - b);
        let bpm = 60 / iv[iv.length >> 1];
        while (bpm < 70) bpm *= 2;
        while (bpm > 180) bpm /= 2;
        const beat = 60 / bpm;
        if (Math.abs(bpm - this.tempo) > 1.5 || t - this.lastGridAt > 8) {
            this.tempo = bpm; this.lastGridAt = t;
            this.cues.push({ type: 'grid', tempo: bpm, beatOffset: t % beat });
        }
    }
}
