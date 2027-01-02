import * as THREE from 'three';
import { HTMLMesh } from 'three/addons/interactive/HTMLMesh';
import AudioFeatures from './AudioFeatures.js';
import { FileCueTrack, DataChannelCueSource } from './CueSource.js';
import { startMicrophone, LiveAudioClock, LiveCueGenerator } from './LiveSource.js';
import { isLiveMode, onSourceModeChange } from '../config/sourceMode.js';
import ArrangementWorld from './World.js';
import { createArrangementTorus } from './torusMaterial.js';
import { ElementAudioClock } from '../pipeline/AudioClock.js';
import cueTrack from './cues/getup_full.cues.json';
import { registerScene } from '../scenes/index.js';
import createWorldScene from '../scenes/worldScene.js';
import createOutlineScene from '../scenes/outlineScene.js';
import createRaymarchScene from '../scenes/raymarchScene.js';

/**
 * "The world plays the arrangement" / "transitions become moods".
 *
 *   (no query) or ?world=arrangement   on (the default since 2026-12-31)
 *   ?world=baseline                    off: the baseline world, untouched (any other value too)
 *   &debug=1                           plus a readout: section/mood, next cue + countdown, band levels
 *   &scenes=1                          the running order (scene lane + its phases, from the cue
 *                                      file's runningOrder) and the scenes outline, solid,
 *                                      solid-raymarched; off by default until John has seen it
 *
 * Two sound sources, chosen with the panel's radio selector (config/sourceMode.js):
 *   live      the microphone (startLive(), called on Enter XR); LiveCueGenerator writes the
 *             arrangement as it happens into a DataChannelCueSource; clock = the AudioContext.
 *   playback  the recording: the cue track and the analysis follow #audio (ElementAudioClock,
 *             read-only).
 * Sound is the clock in both. For WebRTC later: AudioFeatures.fromMediaStream(track stream),
 * RtcAudioClock, and a DataChannelCueSource fed by the sender; the world itself does not change.
 */
export function isArrangementRequested () {
    const q = new URLSearchParams(window.location.search);
    return !q.has('world') || q.get('world') === 'arrangement';
}

export default function setupArrangementWorld ({ scene, parent, renderer, audioElement, videoLayerManager, getQuadLayer, quadSize, torus, director = null }) {
    const q = new URLSearchParams(window.location.search);
    const debug = q.get('debug') === '1';
    const scenesOn = q.get('scenes') === '1';

    // recording: the default track, or with ?scenes=1 its running order (a complete alternative
    // body written by the analyzer: sections with the running order's phases, cues, scene lane)
    const ro = scenesOn && cueTrack.runningOrder;
    const track = ro ? { ...cueTrack, sections: ro.sections, cues: ro.cues, scenes: ro.scenes } : cueTrack;
    const features = new AudioFeatures();
    const cues = new FileCueTrack(track);
    const clock = new ElementAudioClock(audioElement);
    // live microphone
    const liveFeatures = new AudioFeatures();
    const liveCues = new DataChannelCueSource();
    const liveClock = new LiveAudioClock(liveFeatures);
    const liveGen = new LiveCueGenerator(liveCues);
    let liveState = 'off'; // 'off' | 'starting' | 'on' | 'error: ...'

    const source = () => isLiveMode()
        ? { features: liveFeatures, cues: liveCues }
        : { features, cues };
    const initial = source();
    const world = new ArrangementWorld({
        scene, parent, features: initial.features, cues: initial.cues,
        videoLayerManager, getQuadLayer, quadSize, isLive: isLiveMode,
        isPresenting: () => !!(renderer && renderer.xr && renderer.xr.isPresenting),
    });
    onSourceModeChange(() => { const s = source(); world.setSource(s.features, s.cues); });

    /** Start the microphone (once). Call from a user gesture (Enter XR) so Web Audio may run. */
    function startLive () {
        world.dismissPlayButton(); // the visualizer has been started once: no play triangle until reload
        liveFeatures._ensureContext();
        liveFeatures.resume();
        if (liveState === 'starting' || liveState === 'on') return;
        liveState = 'starting';
        startMicrophone().then((stream) => {
            liveFeatures.fromMediaStream(stream);
            liveFeatures.resume();
            liveState = 'on';
            console.log('[arrangement] live input: microphone on');
        }).catch((e) => {
            liveState = 'error: ' + (e && e.message || e);
            console.warn('[arrangement] live input unavailable:', e);
        });
    }
    if (torus) {
        const { material, geometry } = createArrangementTorus();
        world.attachTorus(torus, material, geometry);
    }

    // ---- scenes: the world is one of them (weight 1 with no scene cues: today's picture). The
    // conductor (world.conduct, in update() below) runs every frame; the director draws the
    // scenes from its result.
    registerScene('world', () => createWorldScene({ world }));
    if (scenesOn) {
        registerScene('outline', createOutlineScene);
        registerScene('solid-raymarched', createRaymarchScene);
    }
    if (director) {
        director.setProviders({
            weights: () => (world.cues.sceneAt ? world.cues.sceneAt(world.cues.now.t) : null),
            inputs: () => world.inputs(),
            ring: () => world.updateRing(),
            stage: () => world.updateStage(),
        });
        director.prepareAll({ world });
        if (debug) window.__scenes = director;   // ?debug=1: inspection and measurements
    }

    // Web Audio may only start from a user gesture; the analysis taps the stream once playing.
    const start = () => { features.fromMediaElement(audioElement); features.resume(); };
    audioElement.addEventListener('playing', start);
    window.addEventListener('pointerdown', () => { features.resume(); liveFeatures.resume(); }, { capture: true });
    if (!audioElement.paused) start();

    // ---- debug readout
    // HTMLMesh (the copy shown in XR) draws each text node as ONE line and ignores line breaks,
    // so the readout is written as one element per row, already wrapped to the panel's width
    // (at a space where possible). The 2D overlay shows the same rows.
    const DBG_WIDTH_PX = 300, DBG_ROWS = 16;
    let dbgCols = 0;
    function setDbgText (text) {
        if (!dbgCols) {
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.font = '12px monospace';
            dbgCols = Math.max(20, Math.floor(DBG_WIDTH_PX / ctx.measureText('M').width));
        }
        const rows = [];
        for (let line of text.split('\n')) {
            while (line.length > dbgCols) {
                const cut = line.lastIndexOf(' ', dbgCols);
                const at = cut > dbgCols / 3 ? cut : dbgCols;
                rows.push(line.slice(0, at));
                line = '  ' + line.slice(at).trimStart();
            }
            rows.push(line);
        }
        dbg.replaceChildren(...rows.slice(0, DBG_ROWS).map((r) => { const d = document.createElement('div'); d.textContent = r || ' '; return d; }));
    }
    let dbg = null, dbgMesh = null, dbgTimer = 0;
    if (debug) {
        dbg = document.createElement('div');
        dbg.id = 'arrangementDebug';
        // A fixed size: HTMLMesh sizes its canvas and plane once, from the element's size when it
        // is made, so a box that grew later would be cut off in XR. Rows: see DBG_ROWS below.
        dbg.style.cssText = `position:fixed;left:8px;bottom:8px;z-index:20;font:12px/1.35 monospace;color:#cff;background:rgba(0,0,0,0.65);padding:6px 9px;border-radius:4px;white-space:pre;pointer-events:none;width:${DBG_WIDTH_PX}px;height:calc(${DBG_ROWS} * 1.35em);overflow:hidden`;
        document.body.appendChild(dbg);
        // the same panel in the scene, for XR (refreshed 4x per second)
        dbgMesh = new HTMLMesh(dbg);
        dbgMesh.position.set(1.6, 0.4, -2.0); dbgMesh.rotation.y = -Math.PI / 5; dbgMesh.scale.setScalar(3);
        scene.add(dbgMesh);
    }
    const bar = (v) => '#'.repeat(Math.round(v * 12)).padEnd(12, '.');
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

    // The readout only exists with ?debug=1, and then it stays visible when the Y button
    // (toggle_grid) hides the grid: in debug mode only the grid goes (src/main.js).

    // with a director the world is drawn as a scene; without one (no setupScene) as before
    const conduct = (dt, ms, running) => { if (director) world.conduct(dt, ms, running); else world.update(dt, ms, running); };

    function update (dt) {
        if (isLiveMode()) {
            const ms = liveClock.nowMs();
            if (ms !== null) liveGen.update(ms / 1000, liveFeatures, dt);
            conduct(dt, ms, ms !== null);
        } else {
            conduct(dt, clock.nowMs(), !audioElement.paused);
        }
        if (dbg && (dbgTimer += dt) > 0.25) {
            dbgTimer = 0;
            const c = world.cues, fs = world.features;
            const n = c.now, nx = c.next(), nd = c.next('drop'), L = fs.level, lk = c.lookAt && c.lookAt();
            setDbgText(
                `source  ${isLiveMode() ? `live (${liveState})` : 'playback'}\n` +
                `t ${mmss(n.t)} (${n.t.toFixed(1)}s)  beat ${(c.beatPhase() * 4 | 0) + 1}  ${c.tempo.toFixed(0)} bpm\n` +
                `section ${n.kind.padEnd(9)} ${(n.progress * 100 | 0)}%\n` +
                `mood    ${n.mood.padEnd(9)} owner ${world.owner}\n` +
                (lk && lk.index >= 0 ? `phase   ${lk.index + 1}: ${lk.w < 1 ? `${lk.from} > ${lk.to} ${(lk.w * 100 | 0)}%` : lk.to}\n` : '') +
                (director ? `scenes  ${Object.entries(director.stats.scenes).filter(([, w]) => w > 0).map(([n, w]) => w < 1 ? `${n} ${w.toFixed(2)}` : n).join(' + ') || '-'}\n` : '') +
                `next    ${nx ? `${nx.type} ${nx.mood || ''} in ${nx.in.toFixed(1)}s` : '-'}\n` +
                `drop    ${nd ? `${nd.mood} in ${nd.in.toFixed(1)}s` : '-'}\n` +
                `sub  ${bar(L.sub)}  bass ${bar(L.bass)}\n` +
                `mid  ${bar(L.mid)}  high ${bar(L.high)}\n` +
                `kick ${bar(fs.kick)}  drum ${bar(fs.drum)}\n` +
                `onsets ${fs.onsetCount}  audio ${fs.mode || '-'} ${fs.ctx ? fs.ctx.state : ''}`);
            if (dbgMesh && dbgMesh.visible) dbgMesh.material.map.update();
        }
    }

    window.__arrangement = Object.freeze({ stats: () => ({ ...world.stats(), source: isLiveMode() ? 'live' : 'playback', live: liveState, scenes: director ? { ...director.stats.scenes } : null, updated: director ? [...director.stats.updated] : null }) });
    /** True if the ray hits the live-input play triangle (shown outside XR until first clicked). */
    const hitPlayButton = (ray) => world.hitPlayButton(ray);
    return { update, world, features, cues, startLive, hitPlayButton };
}
