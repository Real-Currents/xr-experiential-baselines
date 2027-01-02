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

// Audio is the clock; the video follows at audio.currentTime - delay. The audio must never
// be seeked or rate-changed by the sync.

// ---- 1. a video seek error must not permanently disable drift correction ----
{
    const { video, audio, sync } = makePair(0);
    audio.currentTime = 12;
    let v = 10;
    Object.defineProperty(video, 'currentTime', { configurable: true, get () { return v; }, set (x) { throw new Error('InvalidStateError'); } });
    sync.update();
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 10 });
    sync.update();
    results.t1_recovery_after_seek_error = { videoTime: video.currentTime, audioTime: audio.currentTime, ok: Math.abs(video.currentTime - 12) < 0.001 && audio.currentTime === 12 };
}

// ---- 2. transport: audio drives the video; a browser pause of the video pauses the audio ----
{
    const { video, audio, sync } = makePair(0);
    video.paused = true; audio.paused = true;
    audio.paused = false; audio.dispatch('play');
    const a1 = !video.paused;                       // audio play starts the video
    audio.paused = true; audio.dispatch('pause');
    const a2 = video.paused;                        // audio pause freezes the video
    video.dispatch('pause');                        // ...whose own pause event must not loop back
    audio.paused = false; audio.dispatch('play');
    const a3 = !video.paused;
    audio.dispatch('waiting');
    const a4 = video.paused && !audio.paused;       // audio stall freezes video, audio untouched
    video.dispatch('pause');
    const a4b = !audio.paused;
    audio.dispatch('playing');
    const a5 = !video.paused;
    video.paused = true; video.dispatch('pause');   // browser/headset pauses the video
    const a6 = audio.paused;
    video.dispatch('waiting'); video.dispatch('seeking'); video.dispatch('seeked'); video.dispatch('playing');
    results.t2_transport = { play: a1, pause: a2, replay: a3, waiting: a4, ownPauseNoLoop: a4b, playing: a5, browserPause: a6, ok: a1 && a2 && a3 && a4 && a4b && a5 && a6 };
}

// ---- 3. delay both directions: video = audio - delay; audio untouched ----
{
    const p = makePair(100); p.video.currentTime = 10; p.audio.currentTime = 10; p.sync.update();
    const m = makePair(-100); m.video.currentTime = 10; m.audio.currentTime = 10; m.sync.update();
    results.t3_offsets = { plus: +p.video.currentTime.toFixed(3), minus: +m.video.currentTime.toFixed(3), ok: Math.abs(p.video.currentTime - 9.9) < 0.001 && Math.abs(m.video.currentTime - 10.1) < 0.001 && p.audio.currentTime === 10 && m.audio.currentTime === 10 };
}

// ---- 4. loop wrap does not trigger a seek ----
{
    const { video, audio, sync } = makePair(0);
    audio.duration = 20; video.duration = 20; audio.currentTime = 0.01;
    let seeks = 0;
    Object.defineProperty(video, 'currentTime', { configurable: true, get () { return 19.98; }, set () { seeks++; } });
    sync.update();
    results.t4_no_seek_across_loop = { seeks, ok: seeks === 0 };
}

// ---- 5. start of playback: audio - delay < 0 holds the video's first frame ----
{
    const { video, audio, sync } = makePair(750);
    audio.duration = 20; video.duration = 20; audio.currentTime = 0.3; video.currentTime = 0.3;
    sync.update();
    results.t5_start_hold = { videoTime: video.currentTime, videoRate: video.playbackRate, audioRate: audio.playbackRate, ok: Math.abs(video.currentTime) < 0.001 && video.playbackRate === 0 && audio.playbackRate === 1 };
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
    results.t8_clamp = { minZ: tr.minZ, maxZ: tr.maxZ, hi: +hi.toFixed(2), lo: +lo.toFixed(2), ok: Math.abs(hi - 10) < 0.01 && Math.abs(lo + 15) < 0.01 };
}

results.tolerance = DRIFT_TOLERANCE_SECONDS;
results.default_offset = AUDIO_OFFSET_MS;
results.clamp = [clampAudioOffsetMs(0), clampAudioOffsetMs(500), clampAudioOffsetMs(-500)];
results.errors = errors;

window.__PROBE_RESULT__ = JSON.stringify(results, null, 2);
