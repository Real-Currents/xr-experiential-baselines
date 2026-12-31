import * as THREE from 'three';
import { HTMLMesh } from 'three/addons/interactive/HTMLMesh';
import AudioFeatures from './AudioFeatures.js';
import { FileCueTrack } from './CueSource.js';
import ArrangementWorld from './World.js';
import { createArrangementTorus } from './torusMaterial.js';
import { ElementAudioClock } from '../pipeline/AudioClock.js';
import cueTrack from './cues/getup_full.cues.json';

/**
 * "The world plays the arrangement" / "transitions become places".
 *
 *   (no query) or ?world=arrangement   on (the default since 2026-12-31)
 *   ?world=baseline                    off: the baseline world, untouched (any other value too)
 *   &debug=1                           plus a readout: section/place, next cue + countdown, band levels
 *
 * Sound is the clock: the cue track and the live analysis both follow #audio (ElementAudioClock,
 * read-only). For WebRTC later: AudioFeatures.fromMediaStream(track stream), RtcAudioClock, and a
 * DataChannelCueSource instead of FileCueTrack; the world itself does not change.
 */
export function isArrangementRequested () {
    const q = new URLSearchParams(window.location.search);
    return !q.has('world') || q.get('world') === 'arrangement';
}

export default function setupArrangementWorld ({ scene, parent, renderer, audioElement, videoLayerManager, getQuadLayer, quadSize, torus }) {
    const q = new URLSearchParams(window.location.search);
    const debug = q.get('debug') === '1';

    const features = new AudioFeatures();
    const cues = new FileCueTrack(cueTrack);
    const clock = new ElementAudioClock(audioElement);

    const world = new ArrangementWorld({ scene, parent, features, cues, videoLayerManager, getQuadLayer, quadSize });
    if (torus) {
        const { material, geometry } = createArrangementTorus();
        world.attachTorus(torus, material, geometry);
    }

    // Web Audio may only start from a user gesture; the analysis taps the stream once playing.
    const start = () => { features.fromMediaElement(audioElement); features.resume(); };
    audioElement.addEventListener('playing', start);
    window.addEventListener('pointerdown', () => features.resume(), { capture: true });
    if (!audioElement.paused) start();

    // ---- debug readout
    let dbg = null, dbgMesh = null, dbgTimer = 0;
    if (debug) {
        dbg = document.createElement('div');
        dbg.id = 'arrangementDebug';
        dbg.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:20;font:12px/1.35 monospace;color:#cff;background:rgba(0,0,0,0.65);padding:6px 9px;border-radius:4px;white-space:pre;pointer-events:none;width:300px';
        document.body.appendChild(dbg);
        // the same panel in the scene, for XR (refreshed 4x per second)
        dbgMesh = new HTMLMesh(dbg);
        dbgMesh.position.set(1.6, 0.4, -2.0); dbgMesh.rotation.y = -Math.PI / 5; dbgMesh.scale.setScalar(3);
        scene.add(dbgMesh);
    }
    const bar = (v) => '#'.repeat(Math.round(v * 12)).padEnd(12, '.');
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

    // The readout is shown only while the grid lines are: the left controller's Y button
    // (toggle_grid in setupScene.js) hides and shows both.
    const gridMeshes = Object.values((parent && parent.gridMeshes) || {});
    const gridVisible = () => gridMeshes.length === 0 || gridMeshes[0].visible;

    function update (dt) {
        const running = !audioElement.paused;
        world.update(dt, clock.nowMs(), running);
        if (dbg) {
            const show = gridVisible();
            if (dbgMesh.visible !== show) { dbgMesh.visible = show; dbg.style.visibility = show ? '' : 'hidden'; }
        }
        if (dbg && (dbgTimer += dt) > 0.25) {
            dbgTimer = 0;
            const n = cues.now, nx = cues.next(), nd = cues.next('drop'), L = features.level;
            dbg.textContent =
                `t ${mmss(n.t)} (${n.t.toFixed(1)}s)  beat ${(cues.beatPhase() * 4 | 0) + 1}\n` +
                `section ${n.kind.padEnd(9)} ${(n.progress * 100 | 0)}%\n` +
                `place   ${n.place.padEnd(9)} owner ${world.owner}\n` +
                `next    ${nx ? `${nx.type} ${nx.place || ''} in ${nx.in.toFixed(1)}s` : '-'}\n` +
                `drop    ${nd ? `${nd.place} in ${nd.in.toFixed(1)}s` : '-'}\n` +
                `sub  ${bar(L.sub)}  bass ${bar(L.bass)}\n` +
                `mid  ${bar(L.mid)}  high ${bar(L.high)}\n` +
                `kick ${bar(features.kick)}  drum ${bar(features.drum)}\n` +
                `onsets ${features.onsetCount}  audio ${features.mode || '-'} ${features.ctx ? features.ctx.state : ''}`;
            if (dbgMesh && dbgMesh.visible) dbgMesh.material.map.update();
        }
    }

    window.__arrangement = Object.freeze({ stats: () => world.stats() });
    return { update, world, features, cues };
}
