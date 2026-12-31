/**
 * Arrangement cues: what part of the song is playing, and what comes next, on the audio clock.
 *
 * CueSource interface (all the world needs):
 *   update(clockMs)         advance to the audio clock's current time (ms, monotonic)
 *   now                     { t, section, sectionIndex, progress, place, kind }
 *                           t = position on the cue timeline (s); progress = 0..1 within section
 *   next(type?)             the next cue (optionally of a type) at or after now: { t, in, ...cue }
 *   tempo, beatOffset       beat grid (s); beatPhase(t) gives 0..1 within the current beat
 *   onCue(fn)               fn(cue) for every cue crossed by update() (in order), and
 *                           fn({ type: 'resync', t, sectionIndex, owner, ownerSince }) when the
 *                           clock is discontinuous (first update, a backward jump, a loop wrap,
 *                           a forward jump > MAX_STEP_S): the state at t, rebuilt from the cue
 *                           map, never carried forward. Cues skipped over are not replayed.
 *
 * Cue schema (shared with the future WebRTC data channel):
 *   { t, type: 'section'|'drop'|'build'|'breakdown'|'lift', kind?, place?, until? }
 *   sections: [{ start, end, kind, place, label, strength? }]
 *
 * FileCueTrack: a JSON cue track generated offline by scripts/arrangement-analyze.mjs.
 *   The file loops with the soundtrack, so the clock is taken modulo the track's duration
 *   (file-only knowledge, kept inside this class).
 * DataChannelCueSource: the same cues arriving over an RTCDataChannel from the source, each
 *   stamped on the media clock (the sender's audio time). No looping, no known duration: cues
 *   arrive ahead of time (look-ahead) and are applied when the audio clock reaches them.
 */

/** A clock step larger than this (s) between two updates is a jump, not playback. */
export const MAX_STEP_S = 1.0;

class BaseCueSource {
    constructor () {
        this.tempo = 120; this.beatOffset = 0;
        this.now = { t: 0, section: null, sectionIndex: -1, progress: 0, place: 'void', kind: 'silence' };
        this._listeners = [];
        this._lastT = null;
    }
    onCue (fn) { this._listeners.push(fn); return () => { this._listeners = this._listeners.filter(f => f !== fn); }; }
    _emit (cue) { for (const fn of this._listeners) fn(cue); }
    beatPhase (t = this.now.t) {
        const b = 60 / this.tempo;
        const x = (t - this.beatOffset) / b;
        return x - Math.floor(x);
    }
    beatIndex (t = this.now.t) { return Math.floor((t - this.beatOffset) / (60 / this.tempo)); }

    /** True if going from prev to t (s) is not continuous playback. */
    _isJump (prev, t) { return prev === null || t < prev - 0.05 || t - prev > MAX_STEP_S; }

    /**
     * The state in force at time t, from the sections known: the section containing t, and the
     * owner = the place of the last drop at or before t in this pass ('void' before the first).
     */
    stateAt (t) {
        const secs = this.sections;
        let sectionIndex = -1, owner = 'void', ownerSince = -1e9;
        for (let i = 0; i < secs.length; i++) {
            const sc = secs[i];
            if (sc.start > t) break;
            if (sc.kind === 'drop') { owner = sc.place; ownerSince = sc.start; }
            if (t < sc.end) sectionIndex = i;
        }
        if (sectionIndex < 0 && secs.length) sectionIndex = secs.length - 1;
        return { sectionIndex, owner, ownerSince };
    }

    _resync (t) {
        const st = this.stateAt(t);
        this._emit({ type: 'resync', t, sectionIndex: st.sectionIndex, owner: st.owner, ownerSince: st.ownerSince });
    }
}

export class FileCueTrack extends BaseCueSource {
    /** @param {object} track parsed JSON from scripts/arrangement-analyze.mjs */
    constructor (track) {
        super();
        this.track = track;
        this.duration = track.duration;
        this.tempo = track.tempo || 120;
        this.beatOffset = track.beatOffset || 0;
        this.sections = track.sections;
        this.cues = [...track.cues].sort((a, b) => a.t - b.t);
        this._cueIdx = 0;
        this._nextResults = {};
    }

    update (clockMs) {
        if (clockMs == null) return this.now;
        const t = ((clockMs / 1000) % this.duration + this.duration) % this.duration;
        const prev = this._lastT;
        this._lastT = t;
        // section lookup (few sections: linear scan from the current one)
        let i = Math.max(0, this.now.sectionIndex);
        if (!(this.sections[i] && t >= this.sections[i].start && t < this.sections[i].end)) {
            i = this.sections.findIndex(s => t >= s.start && t < s.end);
            if (i < 0) i = this.sections.length - 1;
        }
        const s = this.sections[i];
        const n = this.now;
        n.t = t; n.section = s; n.sectionIndex = i; n.kind = s.kind; n.place = s.place;
        n.progress = Math.min(1, Math.max(0, (t - s.start) / Math.max(1e-3, s.end - s.start)));

        if (this._isJump(prev, t)) {
            // first update, seek, loop wrap or a stalled tab catching up: rebuild the state at t
            // from the cue map, and continue from the first cue after t (nothing is replayed)
            this._cueIdx = this.cues.findIndex(c => c.t > t); if (this._cueIdx < 0) this._cueIdx = this.cues.length;
            this.jumps = (this.jumps || 0) + 1;
            this._resync(t);
            return n;
        }
        // continuous playback: emit the cues crossed since the last update, in order
        while (this._cueIdx < this.cues.length && this.cues[this._cueIdx].t <= t) this._emit(this.cues[this._cueIdx++]);
        return n;
    }

    /** Next cue (of a type) at or after now; reuses one result object (no allocation). */
    next (type = null) {
        const t = this.now.t;
        for (let k = 0; k < this.cues.length * 2; k++) {
            const c = this.cues[(this._cueIdx + k) % this.cues.length];
            const wrap = (this._cueIdx + k) >= this.cues.length ? this.duration : 0;
            if ((type === null || c.type === type) && c.t + wrap >= t) {
                // one reusable result object per type asked for (no allocation after the first call)
                const key = type || '*';
                const r = this._nextResults[key] || (this._nextResults[key] = { t: 0, in: 0, type: null });
                r.t = c.t; r.in = c.t + wrap - t; r.type = c.type; r.place = c.place; r.kind = c.kind; r.until = c.until;
                return r;
            }
        }
        return null;
    }

    /** The section after the current one (for look-ahead: which place a build leads into). */
    nextSection (offset = 1) {
        const i = (this.now.sectionIndex + offset) % this.sections.length;
        return this.sections[i];
    }
}

/**
 * The same interface fed by an RTCDataChannel. Messages are JSON cues in the schema above, with
 * `t` on the media clock (the sender's audio time, s), plus optional
 * { type: 'grid', tempo, beatOffset } and { type: 'section', start, end?, kind, place } updates.
 * Not wired to a peer connection yet; it is here so the world never depends on the file.
 */
export class DataChannelCueSource extends BaseCueSource {
    constructor (channel = null) {
        super();
        this.pending = [];   // future cues, sorted by t
        this.sections = [];  // sections known so far (end may be unknown until the next one)
        this._nextResult = { t: 0, in: 0, type: null };
        if (channel) channel.addEventListener('message', (e) => { try { this.push(JSON.parse(e.data)); } catch (_) {} });
    }
    push (cue) {
        if (cue.type === 'grid') { this.tempo = cue.tempo; this.beatOffset = cue.beatOffset; return; }
        this.pending.push(cue); this.pending.sort((a, b) => a.t - b.t);
        if (cue.type === 'section') {
            const s = { start: cue.t, end: cue.until ?? Infinity, kind: cue.kind, place: cue.place, label: cue.label || cue.kind };
            const last = this.sections[this.sections.length - 1];
            if (last && last.end === Infinity) last.end = cue.t;
            this.sections.push(s);
        }
    }
    /**
     * After a reconnect: replace what we know with the source's snapshot (sections so far, future
     * cues) and rebuild the state at the current time on the next update.
     */
    resync ({ sections = [], cues = [], tempo, beatOffset } = {}) {
        this.sections = sections.map(x => ({ ...x }));
        this.pending = cues.filter(c => c.type !== 'section').sort((a, b) => a.t - b.t);
        if (tempo) { this.tempo = tempo; this.beatOffset = beatOffset || 0; }
        this._lastT = null;
    }

    update (clockMs) {
        if (clockMs == null) return this.now;
        const t = clockMs / 1000;
        const prev = this._lastT;
        this._lastT = t;
        if (this._isJump(prev, t)) {
            // drop cues already behind t; take the state from the known sections
            this.pending = this.pending.filter(c => c.t > t);
            const st = this.stateAt(t), s = this.sections[st.sectionIndex];
            if (s) Object.assign(this.now, { section: s, sectionIndex: st.sectionIndex, kind: s.kind, place: s.place });
            this.now.t = t;
            this._resync(t);
            return this.now;
        }
        while (this.pending.length && this.pending[0].t <= t) {
            const c = this.pending.shift();
            if (c.type === 'section') {
                const i = this.sections.findIndex(s => s.start === c.t);
                const s = this.sections[i];
                Object.assign(this.now, { section: s, sectionIndex: i, kind: s.kind, place: s.place });
            }
            this._emit(c);
        }
        const s = this.now.section;
        this.now.t = t;
        this.now.progress = s && Number.isFinite(s.end) ? Math.min(1, (t - s.start) / Math.max(1e-3, s.end - s.start)) : 0;
        return this.now;
    }
    next (type = null) {
        const c = this.pending.find(x => type === null || x.type === type);
        if (!c) return null;
        const r = this._nextResult; r.t = c.t; r.in = c.t - this.now.t; r.type = c.type; r.place = c.place; r.kind = c.kind; r.until = c.until;
        return r;
    }
    nextSection () { return this.sections[this.now.sectionIndex + 1] || null; }
}
