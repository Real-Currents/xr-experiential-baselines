/**
 * Arrangement cues: what part of the song is playing, and what comes next, on the audio clock.
 *
 * CueSource interface (all the world needs):
 *   update(clockMs)         advance to the audio clock's current time (ms, monotonic)
 *   now                     { t, section, sectionIndex, progress, mood, kind }
 *                           t = position on the cue timeline (s); progress = 0..1 within section
 *   next(type?)             the next cue (optionally of a type) at or after now: { t, in, ...cue }
 *   nextSection(k = 1)      the k-th section after the current one (null past the end)
 *   lookAt(section?, t?)    the look in force at t within the section: { from, to, w, index },
 *                           look = mix(from, to, w), from the section's `phases` (see below)
 *   tempo, beatOffset       beat grid (s); beatPhase(t) gives 0..1 within the current beat
 *   onCue(fn)               fn(cue) for every cue crossed by update() (in order), and
 *                           fn({ type: 'resync', t, sectionIndex, owner, ownerSince }) when the
 *                           clock is discontinuous (first update, a backward jump, a loop wrap,
 *                           a forward jump > MAX_STEP_S): the state at t, rebuilt from the cue
 *                           map, never carried forward. Cues skipped over are not replayed.
 *
 * Cue schema (shared with the future WebRTC data channel):
 *   { t, type: 'section'|'drop'|'build'|'breakdown'|'lift', kind?, mood?, until? }
 *   { t, type: 'section', kind, mood, until?, strength?, toward?, phases? }
 *       until    the section's end (s). Optional; a later section cue with the same `t` may revise
 *                it (a DJ extending a build). A revision re-anchors progress where it stands, so
 *                it never jumps or runs backwards. Without `until`, progress holds until known.
 *       toward   the mood a build or gap leads into, named when it starts (the look-ahead); with
 *                none (microphone, undecided DJ) the world intensifies in place without morphing.
 *       phases   an ordered list of looks within the section: [{ mood, bar, blendBars? }], `bar`
 *                counted from the section start on the tempo grid, `blendBars` the morph length
 *                from the previous look (blends must not overlap). Worked out from the audio time
 *                alone. A phase changes the look only: the owner changes at drops, never at
 *                phases. `mood` names a look; nothing in the schema is tied to this world.
 *                A section cue with the same `t` may add or replace phases while it plays.
 *   { t, type: 'grid', tempo, beatOffset }    the beat grid (tempo in BPM, beatOffset in s)
 *   sections: [{ start, end, kind, mood, label, strength?, toward?, phases? }]
 *
 * FileCueTrack: a JSON cue track generated offline by scripts/arrangement-analyze.mjs.
 *   The file loops with the soundtrack, so the clock is taken modulo the track's duration
 *   (file-only knowledge, kept inside this class).
 * DataChannelCueSource: the same cues arriving over an RTCDataChannel from the source, each
 *   stamped on the media clock (the sender's audio time). No looping, no known duration: cues
 *   arrive ahead of time (look-ahead) and are applied when the audio clock reaches them.
 *
 * Clocks (not built yet; document only until there is a peer connection): cue times are the
 * SENDER's audio time. A viewer must convert that to its own playback clock (the time of the audio
 * it is hearing now, after network and jitter-buffer delay) before calling update(), e.g. from the
 * RTP timestamps of the audio track and RTCRtpReceiver.getSynchronizationSources(). Calling
 * update() with the viewer's raw clock would apply every cue early or late by that offset.
 */

/** A clock step larger than this (s) between two updates is a jump, not playback. */
export const MAX_STEP_S = 1.0;

const sortPhases = (ph) => [...ph].sort((a, b) => a.bar - b.bar);

/** Scene weights from a cue's `scenes`: a name, a list of names (weight 1 each), or { name: weight }. */
export function sceneWeights (v) {
    if (typeof v === 'string') return { [v]: 1 };
    if (Array.isArray(v)) return Object.fromEntries(v.map(n => [n, 1]));
    return { ...(v || {}) };
}
const sceneEntry = (e) => ({ start: e.start ?? e.t, weights: sceneWeights(e.scenes), transition: e.transition || { style: 'cut' }, ...(e.id !== undefined ? { id: e.id } : {}) });

/**
 * The look a section starts with (at bar 0): its first phase if that starts at bar 0 with no
 * blend, else the section's own mood. What a drop snaps to and what a build heads for.
 */
export function moodAtStart (s) {
    const ph = s && s.phases && sortPhases(s.phases);
    if (ph && ph.length && ph[0].bar <= 0 && !(ph[0].blendBars > 0)) return ph[0].mood;
    return s ? s.mood : null;
}

/** Scenes shown when no scene cue applies: today's world. */
export const DEFAULT_SCENES = Object.freeze({ world: 1 });

class BaseCueSource {
    constructor () {
        this.tempo = 120; this.beatOffset = 0;
        this.now = { t: 0, section: null, sectionIndex: -1, progress: 0, mood: 'void', kind: 'silence' };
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
     * owner = the mood of the last drop at or before t in this pass ('void' before the first).
     */
    stateAt (t) {
        const secs = this.sections;
        let sectionIndex = -1, owner = 'void', ownerSince = -1e9;
        for (let i = 0; i < secs.length; i++) {
            const sc = secs[i];
            if (sc.start > t) break;
            if (sc.kind === 'drop') { owner = sc.mood; ownerSince = sc.start; }
            if (t < sc.end) sectionIndex = i;
        }
        if (sectionIndex < 0 && secs.length) sectionIndex = secs.length - 1;
        return { sectionIndex, owner, ownerSince };
    }

    /**
     * Progress 0..1 through section s at t. A section whose end was revised while it played
     * carries an anchor (_t0, _p0): progress continues from there to 1 at the new end, so a
     * revision never makes it jump or run backwards. No known end: it holds.
     */
    _progress (s, t) {
        if (!s) return 0;
        const p0 = s._p0 ?? 0, t0 = s._t0 ?? s.start;
        if (!Number.isFinite(s.end)) return p0;
        return Math.min(1, Math.max(0, p0 + (1 - p0) * (t - t0) / Math.max(1e-3, s.end - t0)));
    }

    /**
     * The look in force at t within section s, from its `phases` (ordered by bar, counted from
     * the section start on the tempo grid). Worked out from t alone, never from stored progress,
     * so a seek, loop or resync lands in the right phase and blend. No phases (or before the
     * first): the section's own mood. Returns a reused { from, to, w, index, fromStart, toStart }:
     * look = mix(from, to, w); fromStart/toStart = the audio times (s) at which those looks began
     * (the section start, or a phase's bar), for anything that evolves within a look (hue drift).
     */
    lookAt (s = this.now.section, t = this.now.t) {
        const r = this._look || (this._look = { from: 'void', to: 'void', w: 1, index: -1, fromStart: 0, toStart: 0 });
        const own = s ? s.mood : this.now.mood, start = s ? s.start : 0;
        r.from = r.to = own; r.w = 1; r.index = -1; r.fromStart = r.toStart = start;
        const ph = s && s.phases;
        if (!ph || !ph.length) return r;
        const barS = 240 / this.tempo, bars = (t - s.start) / barS;
        let j = -1;
        for (let i = 0; i < ph.length && ph[i].bar <= bars; i++) j = i;
        if (j < 0) return r;
        const bl = ph[j].blendBars || 0;
        r.index = j; r.to = ph[j].mood; r.toStart = start + ph[j].bar * barS;
        if (bl > 0 && bars < ph[j].bar + bl) {
            r.from = j > 0 ? ph[j - 1].mood : own; r.w = (bars - ph[j].bar) / bl;
            r.fromStart = j > 0 ? start + ph[j - 1].bar * barS : start;
        } else { r.from = r.to; r.fromStart = r.toStart; }
        return r;
    }

    /**
     * The scenes shown at t, with their weights, from the scene lane (audio time alone, like
     * phases): the last entry at or before t, blended from the previous one over its
     * `transition.bars` when style is 'blend'. Weights need not add up to 1 (layered scenes).
     * No entries, or before the first: DEFAULT_SCENES. Also a look-ahead: the next entry, so a
     * scene can be prepared before it is needed. Returns a reused
     * { weights, index, next: { t, in, weights } | null }.
     */
    sceneAt (t = this.now.t) {
        const r = this._scene || (this._scene = { weights: {}, index: -1, next: null, _next: { t: 0, in: 0, weights: null } });
        const list = this.scenes || [];
        let j = -1;
        for (let i = 0; i < list.length && list[i].start <= t; i++) j = i;
        for (const k in r.weights) delete r.weights[k];
        const cur = j >= 0 ? list[j].weights : DEFAULT_SCENES;
        const tr = j >= 0 ? list[j].transition : null;
        const span = tr && tr.style === 'blend' ? (tr.bars || 0) * 240 / this.tempo : 0;
        if (span > 0 && t < list[j].start + span) {
            const k = (t - list[j].start) / span, prev = j > 0 ? list[j - 1].weights : DEFAULT_SCENES;
            for (const n in prev) r.weights[n] = prev[n] * (1 - k);
            for (const n in cur) r.weights[n] = (r.weights[n] || 0) + cur[n] * k;
        } else Object.assign(r.weights, cur);
        r.index = j;
        const nx = list[j + 1];
        if (nx) { r._next.t = nx.start; r._next.in = nx.start - t; r._next.weights = nx.weights; r.next = r._next; } else r.next = null;
        return r;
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
        this.sections = track.sections.map(x => x.phases ? { ...x, phases: sortPhases(x.phases) } : x);
        this.scenes = (track.scenes || []).map(sceneEntry).sort((a, b) => a.start - b.start);
        // the grid is set above; grid cues are for the live route (a receiver has no track header)
        this.cues = track.cues.filter(c => c.type !== 'grid').sort((a, b) => a.t - b.t);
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
        n.t = t; n.section = s; n.sectionIndex = i; n.kind = s.kind; n.mood = s.mood;
        n.progress = this._progress(s, t);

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
                r.t = c.t; r.in = c.t + wrap - t; r.type = c.type; r.mood = c.mood; r.kind = c.kind; r.until = c.until;
                return r;
            }
        }
        return null;
    }

    /** The section after the current one (for look-ahead: which mood a build leads into). */
    nextSection (offset = 1) {
        const i = (this.now.sectionIndex + offset) % this.sections.length;
        return this.sections[i];
    }
}

/**
 * The same interface fed by an RTCDataChannel. Messages are JSON cues in the schema above, with
 * `t` on the media clock (the sender's audio time, s), plus optional
 * { type: 'grid', tempo, beatOffset } and { type: 'section', start, end?, kind, mood } updates.
 * Not wired to a peer connection yet; it is here so the world never depends on the file.
 */
export class DataChannelCueSource extends BaseCueSource {
    constructor (channel = null) {
        super();
        this.pending = [];   // future cues, sorted by t
        this.sections = [];  // sections known so far (end may be unknown until the next one)
        this.scenes = [];    // scene entries known so far, sorted by start
        this._fired = new Set();   // ids of cues that have fired (they can no longer be moved)
        this._nextResult = { t: 0, in: 0, type: null };
        if (channel) channel.addEventListener('message', (e) => { try { this.push(JSON.parse(e.data)); } catch (_) {} });
    }
    push (cue) {
        if (cue.type === 'grid') { this.tempo = cue.tempo; this.beatOffset = cue.beatOffset || 0; return; }
        // ids: a cue with the id of one not yet fired moves or changes it; { id, cancel: true }
        // removes it. A cue that has fired cannot be moved or cancelled (it is ignored).
        if (cue.id !== undefined) {
            if (this._fired.has(cue.id)) return;
            const old = this.pending.find(c => c.id === cue.id);
            if (old) this._unsend(old);
            if (cue.cancel) return;
        } else if (cue.cancel) return;
        if (cue.type === 'section') {
            // a section cue with a known start (and no id) revises that section
            const known = this.sections.find(x => x.start === cue.t);
            if (known) { this._revise(known, cue); this._reflow(); return; }
            const s = { start: cue.t, end: Infinity, kind: cue.kind, mood: cue.mood, label: cue.label || cue.kind };
            this._revise(s, cue);
            this.sections.push(s);
            this._reflow();
        } else if (cue.type === 'scene') {
            const known = cue.id === undefined && this.scenes.find(x => x.start === cue.t);
            if (known) this.scenes.splice(this.scenes.indexOf(known), 1);
            this.scenes.push(sceneEntry({ ...cue, start: cue.t }));
            this.scenes.sort((a, b) => a.start - b.start);
            if (known) return;   // a revision: its cue is already pending
        }
        this.pending.push(cue); this.pending.sort((a, b) => a.t - b.t);
    }
    /** Take back a cue that has not fired, and what it put in the section or scene lists. */
    _unsend (c) {
        this.pending.splice(this.pending.indexOf(c), 1);
        if (c.type === 'section') {
            const s = this.sections.find(x => x.start === c.t);
            if (s && !(this._lastT !== null && this._lastT >= s.start)) { this.sections.splice(this.sections.indexOf(s), 1); this._reflow(); }
        } else if (c.type === 'scene') {
            const e = this.scenes.find(x => x.start === c.t && x.id === c.id);
            if (e) this.scenes.splice(this.scenes.indexOf(e), 1);
        }
    }
    _revise (s, cue) {
        if (cue.until !== undefined) { if (cue.until === null) delete s._until; else s._until = cue.until; }
        if (cue.strength !== undefined) s.strength = cue.strength;
        if (cue.toward !== undefined) { if (cue.toward) s.toward = cue.toward; else delete s.toward; }
        if (cue.phases !== undefined) { if (cue.phases && cue.phases.length) s.phases = sortPhases(cue.phases); else delete s.phases; }
    }
    /**
     * Sort the sections and give each its end: its own `until` if sent, else open, and never past
     * the next section's start. Recomputed after any change, so moving or cancelling one section
     * cannot leave a neighbour with a stale end.
     */
    _reflow () {
        this.sections.sort((a, b) => a.start - b.start);
        for (let i = 0; i < this.sections.length; i++) {
            const s = this.sections[i], next = this.sections[i + 1];
            const end = Math.min(s._until ?? Infinity, next ? next.start : Infinity);
            if (end !== s.end) this._setEnd(s, end);
        }
    }
    /** New end for s; if it is playing, anchor its progress where it stands (no jump, no reversal). */
    _setEnd (s, end) {
        const t = this._lastT;
        if (t !== null && t > s.start && t < s.end) { s._p0 = this._progress(s, t); s._t0 = t; }
        s.end = t !== null && t > s.start ? Math.max(end, t) : end;
    }
    /**
     * After a reconnect: replace what we know with the source's snapshot (sections so far, future
     * cues) and rebuild the state at the current time on the next update.
     */
    resync ({ sections = [], scenes = [], cues = [], tempo, beatOffset } = {}) {
        this.sections = sections.map(x => ({ ...x, ...(x.phases ? { phases: sortPhases(x.phases) } : {}) })).sort((a, b) => a.start - b.start);
        this.scenes = scenes.map(sceneEntry).sort((a, b) => a.start - b.start);
        this.pending = cues.filter(c => c.type !== 'section' && c.type !== 'scene').sort((a, b) => a.t - b.t);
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
            if (s) Object.assign(this.now, { section: s, sectionIndex: st.sectionIndex, kind: s.kind, mood: s.mood });
            this.now.t = t; this.now.progress = this._progress(s, t);
            this._resync(t);
            return this.now;
        }
        while (this.pending.length && this.pending[0].t <= t) {
            const c = this.pending.shift();
            if (c.id !== undefined) this._fired.add(c.id);
            if (c.type === 'section') {
                const i = this.sections.findIndex(s => s.start === c.t);
                const s = this.sections[i];
                Object.assign(this.now, { section: s, sectionIndex: i, kind: s.kind, mood: s.mood });
            }
            this._emit(c);
        }
        const s = this.now.section;
        this.now.t = t;
        this.now.progress = this._progress(s, t);
        return this.now;
    }
    next (type = null) {
        const c = this.pending.find(x => type === null || x.type === type);
        if (!c) return null;
        const r = this._nextResult; r.t = c.t; r.in = c.t - this.now.t; r.type = c.type; r.mood = c.mood; r.kind = c.kind; r.until = c.until;
        return r;
    }
    /** The k-th section after the current one (sections are kept sorted by start); null past the end. */
    nextSection (offset = 1) {
        const i = this.now.section ? this.sections.indexOf(this.now.section) : -1;
        return this.sections[i + offset] || null;
    }
}
