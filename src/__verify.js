import * as THREE from 'three';
import setupScene from './setup/setupScene';
import setupAudioSync, { clampAudioOffsetMs, AUDIO_OFFSET_MS, DRIFT_TOLERANCE_SECONDS } from './setup/setupAudioSync';
import { World } from './ecs/World';
import { VideoLayerTransform } from './ecs/components/VideoLayerTransform';
import { VideoLayerMovementSystem } from './ecs/systems/VideoLayerMovementSystem';

const results = {};
const errors = [];
window.addEventListener('error', (e) => errors.push(String(e.message)));
const origError = console.error;
console.error = function (...a) { errors.push(a.map(String).join(' ')); origError.apply(console, a); };

function makeEl (opts = {}) {
    const el = {
        currentTime: 0, duration: 20, readyState: 4, paused: false, seeking: false,
        playbackRate: 1, muted: false, listeners: {}, seekCount: 0,
        play () { this.paused = false; return Promise.resolve(); },
        pause () { this.paused = true; },
        addEventListener (t, fn, o) { (this.listeners[t] = this.listeners[t] || []).push({ fn, once: !!(o && o.once) }); },
        removeEventListener (t, fn) { if (this.listeners[t]) this.listeners[t] = this.listeners[t].filter(x => x.fn !== fn); },
        dispatch (t) {
            for (const entry of (this.listeners[t] || []).slice()) {
                entry.fn({ type: t });
                if (entry.once) this.listeners[t] = (this.listeners[t] || []).filter(x => x !== entry);
            }
        },
    };
    return el;
}
const makePair = (off, opts) => { const v = makeEl(opts), a = makeEl(opts); return { video: v, audio: a, sync: setupAudioSync(v, a, off) }; };

// ---- 1. seek error must not permanently disable drift correction ----
{
    const { video, audio, sync } = makePair(0);
    video.currentTime = 10;
    let v = 12;
    Object.defineProperty(audio, 'currentTime', { configurable: true, get () { return v; }, set (x) { throw new Error('InvalidStateError'); } });
    sync.update();
    Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: 0 });
    audio.currentTime = 12;
    sync.update();
    results.t1_recovery_after_seek_error = { audioTime: audio.currentTime, ok: Math.abs(audio.currentTime - 10) < 0.001 };
}

// ---- 2. video play resumes audio; pause holds it; playing resumes after a stall ----
{
    const { video, audio, sync } = makePair(0);
    video.dispatch('play');
    const a1 = !audio.paused;
    video.dispatch('pause');
    const a2 = audio.paused;
    video.dispatch('play');
    const a3 = !audio.paused;
    video.dispatch('waiting');
    const a4 = audio.paused;
    video.dispatch('playing');
    const a5 = !audio.paused;
    results.t2_transport = { play: a1, pause: a2, replay: a3, waiting: a4, playing: a5, ok: a1 && a2 && a3 && a4 && a5 };
}

// ---- 3. offset both directions ----
{
    const p = makePair(100); p.video.currentTime = 10; p.audio.currentTime = 10; p.sync.update();
    const plus = p.audio.currentTime;
    const m = makePair(-100); m.video.currentTime = 10; m.audio.currentTime = 10; m.sync.update();
    results.t3_offsets = { plus: +plus.toFixed(3), minus: +m.audio.currentTime.toFixed(3), ok: Math.abs(plus - 10.1) < 0.001 && Math.abs(m.audio.currentTime - 9.9) < 0.001 };
}

// ---- 4. loop wrap does not trigger a seek ----
{
    const { video, audio, sync } = makePair(0);
    video.duration = 20; video.currentTime = 19.98; audio.currentTime = 0.01;
    let seeks = 0;
    Object.defineProperty(audio, 'currentTime', { configurable: true, get () { return 0.01; }, set () { seeks++; } });
    sync.update();
    results.t4_no_seek_across_loop = { seeks, ok: seeks === 0 };
}

// ---- 5. negative offset at the start clamps to 0, not the tail ----
{
    const { video, audio, sync } = makePair(-100);
    video.duration = 20; video.currentTime = 0.05; audio.currentTime = 5;
    sync.update();
    results.t5_clamp_to_zero = { audioTime: audio.currentTime, ok: Math.abs(audio.currentTime) < 0.001 };
}

// ---- 6. lights do not stack on repeated setupScene ----
{
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(70, 1, 0.01, 2000);
    const sc = new THREE.Group(); sc.edit = true; scene.add(sc);
    const vm = { video: { play: () => {} } };
    const count = () => { let n = 0; scene.traverse(o => { if (o.isLight) n++; }); return n; };
    await setupScene(scene, cam, { left: null, right: null }, new THREE.Group(), sc, vm, null);
    const a = count();
    await setupScene(scene, cam, { left: null, right: null }, new THREE.Group(), sc, vm, null);
    const b = count();
    results.t6_lights_no_stack = { first: a, second: b, ok: a === 3 && b === 3 };
}

// ---- 7. torus material + render ----
{
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(70, 1, 0.01, 2000);
    const sc = new THREE.Group(); sc.edit = true; scene.add(sc);
    await setupScene(scene, cam, { left: null, right: null }, new THREE.Group(), sc, { video: { play: () => {} } }, null);
    const torus = sc.children.find(c => c.name && c.name.startsWith('spawned-torus-'));
    const r = new THREE.WebGLRenderer({ antialias: true });
    r.setSize(320, 240);
    let render = 'THREW';
    try { r.render(scene, cam); render = 'OK glError=' + r.getContext().getError(); } catch (e) { render = 'THREW: ' + e.message; }
    results.t7_torus = { found: !!torus, lightsFlag: torus?.material.lights === true, type: torus?.material.type, render };
}

// ---- 8. video layer movement clamps at +/-10 ----
{
    const mk = () => { const o = { right: null, left: null, setAxis (v) { this._v = v; } }; return o; };
    let axisY = 0;
    const controllers = { left: null, get right () { return { gamepad: { update () {}, getAxis (id) { return (id === 'THUMBSTICK_Y' || id === 'THUMBSTICK_RIGHT_Y') ? axisY : 0; } } }; } };
    const sc = new THREE.Group(); sc.edit = true;
    const world = new World();
    world.createEntity('videoLayer');
    world.addComponent('videoLayer', VideoLayerTransform.type, VideoLayerTransform.create());
    world.registerSystem(new VideoLayerMovementSystem(controllers, sc));
    const tr = world.getComponent('videoLayer', 'VideoLayerTransform');
    axisY = -1; for (let i = 0; i < 4000; i++) world.update(1 / 60);
    const hi = tr.offset.z;
    axisY = 1; for (let i = 0; i < 8000; i++) world.update(1 / 60);
    const lo = tr.offset.z;
    results.t8_clamp = { maxOffset: tr.maxOffset, hi: +hi.toFixed(2), lo: +lo.toFixed(2), ok: Math.abs(hi - 10) < 0.01 && Math.abs(lo + 10) < 0.01 };
}

results.tolerance = DRIFT_TOLERANCE_SECONDS;
results.default_offset = AUDIO_OFFSET_MS;
results.clamp = [clampAudioOffsetMs(0), clampAudioOffsetMs(500), clampAudioOffsetMs(-500)];
results.errors = errors;

window.__PROBE_RESULT__ = JSON.stringify(results, null, 2);
