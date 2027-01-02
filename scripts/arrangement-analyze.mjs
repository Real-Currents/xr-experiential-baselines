#!/usr/bin/env node
/**
 * Offline arrangement analysis -> cue track (JSON) for src/arrangement/FileCueTrack.js.
 *
 *   node scripts/arrangement-analyze.mjs <audio file> [out.json] [--overrides overrides.json]
 *
 * Decodes the audio with ffmpeg (mono, 22050 Hz), computes a 2048-point STFT (hop 512, ~43 fps),
 * per-band energies and onset strength, then detects the arrangement:
 *   - breakdown: the sub-bass (30-60 Hz) drops out for a while (smoothed level well below the
 *     track's "bass present" level);
 *   - build:     the last part of a breakdown where the high band (2.5-8 kHz) and onset density
 *     rise steadily (riser / snare roll), up to the bass return;
 *   - drop:      the moment the sub-bass returns, snapped to the nearest kick onset;
 *   - moods:    each stretch between drops/breakdowns gets a mood id (intro, body, breakdown,
 *     build, drop) that the world maps to an environment preset.
 * Also estimates the tempo (onset autocorrelation) and writes a beat grid phase.
 *
 * The cue schema is the same one a live source would send over a WebRTC data channel:
 *   { version, tempo, beatOffset, duration, sections: [{start, end, kind, mood, label}],
 *     cues: [{t, type, ...}] }      (times in seconds on the audio clock)
 * Detection is a starting point: hand corrections go in an overrides file (see --overrides),
 * which replaces sections by index or start time and is applied after detection.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { moodAtStart } from '../src/arrangement/CueSource.js';

const args = process.argv.slice(2);
const input = args[0];
if (!input) { console.error('usage: arrangement-analyze.mjs <audio> [out.json] [--overrides file]'); process.exit(1); }
const oi = args.indexOf('--overrides');
const overridesFile = oi >= 0 ? args[oi + 1] : null;
const out = (args[1] && !args[1].startsWith('--')) ? args[1]
    : resolve('src/arrangement/cues', basename(input).replace(/\.[^.]+$/, '').replace(/\.audio$/, '') + '.cues.json');

const SR = 22050, N = 2048, HOP = 512, FPS = SR / HOP;

// ---- decode
const ff = spawnSync('ffmpeg', ['-v', 'error', '-i', input, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
if (ff.status !== 0) { console.error(ff.stderr.toString()); process.exit(1); }
const pcm = new Float32Array(ff.stdout.buffer, ff.stdout.byteOffset, ff.stdout.byteLength / 4);
const duration = pcm.length / SR;

// ---- FFT (radix-2, in place)
function fft (re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < len / 2; k++) {
                const a = i + k, b = a + len / 2;
                const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
            }
        }
    }
}

const BANDS = { sub: [30, 60], kick: [60, 120], bass: [120, 250], lowmid: [250, 800], mid: [800, 2500], high: [2500, 8000], air: [8000, 11000] };
const binOf = (hz) => Math.round(hz / (SR / N));
const bandBins = Object.fromEntries(Object.entries(BANDS).map(([k, [a, b]]) => [k, [binOf(a), binOf(b)]]));
const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));

const frames = Math.floor((pcm.length - N) / HOP);
const band = Object.fromEntries(Object.keys(BANDS).map(k => [k, new Float32Array(frames)]));
const flux = { low: new Float32Array(frames), perc: new Float32Array(frames) };
let prevMag = new Float32Array(N / 2);
const re = new Float64Array(N), im = new Float64Array(N);
for (let f = 0; f < frames; f++) {
    const o = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = pcm[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const mag = new Float32Array(N / 2);
    for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    for (const [k, [a, b]] of Object.entries(bandBins)) {
        let s = 0; for (let i = a; i < b; i++) s += mag[i] * mag[i];
        band[k][f] = 10 * Math.log10(s / (b - a) + 1e-12);
    }
    // spectral flux (half-wave rectified, log magnitude): kick region and hand-drum region
    let fl = 0, fp = 0;
    for (let k = binOf(40); k < binOf(150); k++) fl += Math.max(0, Math.log1p(mag[k]) - Math.log1p(prevMag[k]));
    for (let k = binOf(250); k < binOf(6000); k++) fp += Math.max(0, Math.log1p(mag[k]) - Math.log1p(prevMag[k]));
    flux.low[f] = fl; flux.perc[f] = fp;
    prevMag = mag;
}

// ---- helpers
const smooth = (x, sec) => {
    const w = Math.max(1, Math.round(sec * FPS)), y = new Float32Array(x.length);
    let s = 0; const q = [];
    for (let i = 0; i < x.length; i++) { s += x[i]; q.push(x[i]); if (q.length > w) s -= q.shift(); y[i] = s / q.length; }
    // centre the moving average
    const sh = Math.floor(w / 2), z = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) z[i] = y[Math.min(x.length - 1, i + sh)];
    return z;
};
const pct = (x, p) => { const s = Float32Array.from(x).sort(); return s[Math.floor(p * (s.length - 1))]; };
const t2f = (t) => Math.round(t * FPS), f2t = (f) => +(f / FPS).toFixed(3);

// ---- tempo from kick-flux autocorrelation (90-180 BPM)
const env = flux.low.map((v, i) => v - smooth(flux.low, 0.5)[i]).map(v => Math.max(0, v));
let best = { bpm: 0, r: -Infinity };
for (let bpm = 90; bpm <= 180; bpm += 0.25) {
    const lag = 60 / bpm * FPS; let r = 0;
    for (let i = Math.ceil(lag); i < env.length; i++) r += env[i] * env[i - Math.round(lag)];
    // favour the common house/trance range slightly so half/double tempo don't win
    r *= (bpm >= 115 && bpm <= 150) ? 1.15 : 1;
    if (r > best.r) best = { bpm, r };
}
const tempo = best.bpm, beatFrames = 60 / tempo * FPS;
// beat phase: offset maximising kick flux on the grid
let bestPhase = { off: 0, s: -1 };
for (let off = 0; off < beatFrames; off += 0.5) {
    let s = 0; for (let b = off; b < env.length; b += beatFrames) s += env[Math.round(b)] || 0;
    if (s > bestPhase.s) bestPhase = { off, s };
}
const beatOffset = +(bestPhase.off / FPS).toFixed(3);
const snapToBeat = (t) => { const b = 60 / tempo; return +(beatOffset + Math.round((t - beatOffset) / b) * b).toFixed(3); };

// ---- bar grid: origin at the first strong kick after any leading silence
const kickLvl = smooth(band.sub.map((v, i) => Math.max(v, band.bass[i])), 0.25);
const loud = pct(kickLvl, 0.5);
let originF = kickLvl.findIndex(v => v > loud - 12);
originF = snapToKickF(Math.max(0, originF));
function snapToKickF (f, radiusSec = 0.3) {
    let bi = f, bv = -1;
    for (let i = Math.max(0, f - t2f(radiusSec)); i < Math.min(env.length, f + t2f(radiusSec)); i++) if (env[i] > bv) { bv = env[i]; bi = i; }
    return bi;
}
const barF = 4 * beatFrames;
const nBars = Math.floor((frames - originF) / barF);
const barStartF = (b) => Math.round(originF + b * barF);
const mean = (x, a, b) => { let s = 0, n = 0; for (let i = Math.max(0, a); i < Math.min(x.length, b); i++) { s += x[i]; n++; } return n ? s / n : 0; };
const barFeat = (b) => {
    const a = barStartF(b), e = barStartF(b + 1);
    // energy mean (not a mean of dB values: the quiet frames between kicks would dominate)
    const em = (x) => { let s = 0, n = 0; for (let i = a; i < Math.min(x.length, e); i++) { s += 10 ** (x[i] / 10); n++; } return 10 * Math.log10((n ? s / n : 0) + 1e-12); };
    return { sub: em(band.sub), kick: em(band.bass), mid: em(band.mid), high: em(band.high), air: em(band.air), perc: mean(flux.perc, a, e) };
};
const bars = Array.from({ length: nBars }, (_, b) => barFeat(b));
const sounding = bars.map(x => x.kick > pct(bars.map(y => y.kick), 0.5) - 30);
// energy score: mean z of sub, mid, high, perc over sounding bars
const zs = {};
for (const k of ['sub', 'mid', 'high', 'perc']) {
    const v = bars.filter((_, i) => sounding[i]).map(x => x[k]);
    const m = v.reduce((a, b) => a + b, 0) / v.length, sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1;
    zs[k] = (x) => (x - m) / sd;
}
const E = bars.map((x, i) => sounding[i] ? (zs.sub(x.sub) + zs.mid(x.mid) + zs.high(x.high) + zs.perc(x.perc)) / 4 : -3);
const med = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// events on bar boundaries
const events = []; // {bar, type, strength}
// the same event again within 3 bars is the same change still in progress
const repeats = (b, type) => events.some(e => e.type === type && b - e.bar <= 3);
for (let b = 1; b < nBars; b++) {
    if (!sounding[b] && sounding[b - 1]) { events.push({ bar: b, type: 'silence' }); continue; }
    if (sounding[b] && !sounding[b - 1]) { events.push({ bar: b, type: 'start' }); continue; }
    if (!sounding[b]) continue;
    const prevSub = med(bars.slice(Math.max(0, b - 4), b).map(x => x.sub));
    const nextSub = (k) => bars[b + k] ? bars[b + k].sub : bars[b].sub;
    // short gap: the sub dips for 1-2 bars, then returns
    if (bars[b].sub < prevSub - 4.5) {
        const back = [1, 2].find(k => nextSub(k) > bars[b].sub + 4.5 && Math.abs(nextSub(k) - prevSub) < 6);
        if (back) {
            events.push({ bar: b, type: 'gap' });
            events.push({ bar: b + back, type: 'drop', strength: E[b + back] - E[b] });
            b += back; continue;
        }
        // sustained drop-out: breakdown
        if (nextSub(1) < prevSub - 4.5 && nextSub(2) < prevSub - 4.5) { if (!repeats(b, 'breakdown')) events.push({ bar: b, type: 'breakdown' }); continue; }
    }
    // sustained rise of the sub-bass (bass enters)
    if (bars[b].sub > prevSub + 4.5 && nextSub(1) > prevSub + 4.5 && nextSub(2) > prevSub + 4.5) {
        const afterBreak = events.length && ['breakdown'].includes(events[events.length - 1].type);
        if (!repeats(b, 'lift') && !repeats(b, 'drop')) events.push({ bar: b, type: afterBreak ? 'drop' : 'lift', strength: E[b] - E[b - 1] });
        continue;
    }
}
// energy plateau changes without a bass event: intensify / ease. D[b] compares the 4 bars
// after a bar line with the 4 before; keep local extrema above 0.45 (non-maximum suppression
// over +-6 bars), and skip bars near a bass event (those already mark the change).
const D = E.map((_, b) => (b < 4 || b + 4 > nBars) ? 0 : mean(E, b, b + 4) - mean(E, b - 4, b));
const nearEvent = (b) => events.some(e => Math.abs(e.bar - b) <= 3);
for (let b = 4; b + 4 <= nBars; b++) {
    if (Math.abs(D[b]) < 0.45 || !sounding[b] || !sounding[b - 1] || nearEvent(b)) continue;
    let isMax = true;
    for (let k = Math.max(0, b - 6); k <= Math.min(nBars - 1, b + 6); k++) if (k !== b && Math.sign(D[k]) === Math.sign(D[b]) && Math.abs(D[k]) > Math.abs(D[b])) isMax = false;
    if (isMax) events.push({ bar: b, type: D[b] > 0 ? 'intensify' : 'ease', strength: D[b] });
}
events.sort((x, y) => x.bar - y.bar);

if (args.includes('--bars')) {
    console.log('originF', originF, 'origin_s', f2t(originF), 'bar_s', (barF / FPS).toFixed(4));
    bars.forEach((x, b) => console.log(String(b).padStart(3), f2t(barStartF(b)).toFixed(2).padStart(7), 'sub', x.sub.toFixed(1).padStart(6), 'mid', x.mid.toFixed(1).padStart(6), 'perc', x.perc.toFixed(1).padStart(5), 'E', E[b].toFixed(2).padStart(6), sounding[b] ? '' : 'silent'));
    console.log('events', JSON.stringify(events));
}
// refine each boundary to the exact kick onset near the bar line
const refineF = (b) => snapToKickF(barStartF(b), 0.25);

// sections from events
const KIND = { start: 'intro', lift: 'lift', gap: 'gap', drop: 'drop', breakdown: 'breakdown', intensify: 'peak', ease: 'ease', silence: 'silence' };
const sections = [{ startF: 0, kind: 'silence' }];
if (originF > t2f(1)) sections.push({ startF: originF, kind: 'intro' }); else sections[0].kind = 'intro';
for (const e of events) {
    const f = e.type === 'silence' ? barStartF(e.bar) : refineF(e.bar);
    sections.push({ startF: f, kind: KIND[e.type], strength: e.strength });
}
// a breakdown or gap followed by rising high band + percussion before a drop: mark a build
for (let i = 0; i < sections.length - 1; i++) {
    const s = sections[i], n = sections[i + 1];
    if (n.kind === 'drop' && ['breakdown', 'lift', 'intro'].includes(s.kind)) {
        const len = n.startF - s.startF;
        if (len > t2f(12)) {
            const from = n.startF - Math.min(len - t2f(4), t2f(16));
            if (mean(band.high, from, n.startF) > mean(band.high, s.startF, from) + 1) sections.splice(i + 1, 0, { startF: from, kind: 'build' });
        }
    }
}
// a final silence after the last sound, if present
sections.sort((x, y) => x.startF - y.startF);
// mood ids: a counter per kind
const counter = {};
const secOut = sections.map((s, i) => {
    counter[s.kind] = (counter[s.kind] || 0) + 1;
    return {
        start: i === 0 ? 0 : f2t(s.startF),
        end: i + 1 < sections.length ? f2t(sections[i + 1].startF) : +duration.toFixed(3),
        kind: s.kind, mood: `${s.kind}${counter[s.kind]}`,
        ...(s.strength !== undefined ? { strength: +s.strength.toFixed(2) } : {}),
    };
}).filter(s => s.end - s.start > 0.5);
const present = bars; // for --dump
const sub2 = smooth(band.sub, 2.0), high4 = smooth(band.high, 4.0), perc4 = smooth(flux.perc, 4.0);
// ---- overrides (hand corrections)
let overrides = null;
if (overridesFile) {
    overrides = JSON.parse(readFileSync(overridesFile, 'utf8'));
    if (Array.isArray(overrides.sections)) { secOut.length = 0; secOut.push(...overrides.sections); }
}

// ---- look-ahead: a build or gap names the mood it leads into (the look the first drop within
// the next three sections starts with: its bar-0 phase, else its mood), so a live receiver knows
// the destination when the section starts, however long the build is. Sections with no drop ahead
// get no `toward` (the world then intensifies in place).
function setToward (secs) {
    secs.forEach((s, i) => {
        if (s.kind !== 'build' && s.kind !== 'gap') { delete s.toward; return; }
        const d = secs.slice(i + 1, i + 4).find(x => x.kind === 'drop');
        if (d) s.toward = moodAtStart(d); else delete s.toward;
    });
}

// ---- cues: section starts, drop moments, build progress, last bar before a drop
// A section cue carries everything a live receiver needs without the section list: `until` (its
// end; optional on the wire and revisable, e.g. a DJ extending a build), `strength`, `toward`
// and `phases` (an ordered list of looks within the section, when present). Scene cues carry
// the scene lane: { t, type: 'scene', scenes, transition?, id? }.
function buildCues (secs, scenes = []) {
    const cues = [];
    for (const s of secs) {
        cues.push({
            t: s.start, type: 'section', kind: s.kind, mood: s.mood, until: s.end,
            ...(s.strength !== undefined ? { strength: s.strength } : {}),
            ...(s.toward ? { toward: s.toward } : {}),
            ...(s.phases ? { phases: s.phases } : {}),
        });
        if (s.kind === 'drop') cues.push({ t: s.start, type: 'drop', mood: s.mood });
        if (s.kind === 'build') cues.push({ t: s.start, type: 'build', until: s.end, mood: s.mood });
        if (s.kind === 'breakdown' || s.kind === 'gap') cues.push({ t: s.start, type: 'breakdown', until: s.end, mood: s.mood });
        if (s.kind === 'lift' || s.kind === 'peak') cues.push({ t: s.start, type: 'lift', mood: s.mood });
    }
    for (const e of scenes) cues.push({ t: e.start, type: 'scene', scenes: e.scenes, ...(e.transition ? { transition: e.transition } : {}), ...(e.id !== undefined ? { id: e.id } : {}) });
    cues.push({ t: 0, type: 'grid', tempo, beatOffset: +((f2t(originF)) % (60 / tempo)).toFixed(3) });   // for a live receiver
    return cues.sort((a, b) => a.t - b.t);
}
setToward(secOut);
const cues = buildCues(secOut);

// ---- running order (optional, from the overrides): a scene lane plus the phases that go with
// it, written as a complete alternative body (sections, cues, scenes) so the default track above
// stays exactly as it is. The app uses it only with ?scenes=1.
let runningOrder = null;
if (overrides && overrides.runningOrder) {
    const ro = overrides.runningOrder;
    const roSecs = secOut.map(s => {
        const ph = ro.phases && ro.phases[String(s.start)];
        const x = { ...s };
        if (ph) { if (ph.length) x.phases = ph; else delete x.phases; }
        return x;
    });
    setToward(roSecs);
    const roScenes = (ro.scenes || []).map(e => ({ ...e }));
    runningOrder = { ...(ro.note ? { note: ro.note } : {}), sections: roSecs, scenes: roScenes, cues: buildCues(roSecs, roScenes) };
}

// section label for humans: kind + mm:ss
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
for (const s of secOut) s.label = s.label || `${s.kind} ${mmss(s.start)}-${mmss(s.end)}`;

// coarse level envelopes (2 Hz) for the debug overlay and offline checks
const env2 = {};
for (const k of ['sub', 'high']) {
    const sm = smooth(band[k], 0.5), lo = pct(sm, 0.05), hi = pct(sm, 0.95);
    env2[k] = []; for (let t = 0; t < duration; t += 0.5) env2[k].push(+Math.min(1, Math.max(0, (sm[t2f(t)] - lo) / (hi - lo))).toFixed(2));
}

const result = {
    version: 1,
    source: basename(input),
    generatedBy: 'scripts/arrangement-analyze.mjs',
    generatedAt: new Date().toISOString(),
    handCorrected: !!overrides,
    duration: +duration.toFixed(3),
    // beat phase from the bar grid's origin (first kick), as seconds of the first beat >= 0
    tempo, beatOffset: +((f2t(originF)) % (60 / tempo)).toFixed(3), barOrigin: f2t(originF),
    sections: secOut,
    cues,
    ...(runningOrder ? { runningOrder } : {}),
    envelopes: { rateHz: 2, ...env2 },
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(result, null, 1) + '\n');
console.log(`tempo ${tempo} BPM, first kick ${f2t(originF)}s, ${secOut.length} sections -> ${out}`);
for (const s of secOut) console.log(`  ${mmss(s.start).padStart(5)} - ${mmss(s.end).padStart(5)}  ${s.kind.padEnd(13)} ${s.mood}`);
// diagnostics: sub-bass and high band at 2 s resolution, for hand checking
if (args.includes('--dump')) {
    for (let t = 0; t < duration; t += 2) {
        const f = t2f(t);
        console.log(`${mmss(t)} sub ${sub2[f].toFixed(1).padStart(6)} high ${high4[f].toFixed(1).padStart(6)} perc ${perc4[f].toFixed(1).padStart(6)}`);
    }
}
