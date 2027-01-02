import { sceneFactories } from './index.js';
import createAudioTexture from './audioTexture.js';

/** Seconds ahead a scene is updated before its weight rises (so its first shown frame is warm). */
const LOOKAHEAD_S = 2;

/**
 * Runs the weighted set of scenes (see ./index.js for the contract). One per app: created in
 * main.js and handed to setupScene, whose update function calls director.update() every frame.
 *
 * Without providers (no arrangement world) it shows { solid: 1 }: the shared ring, turned by the
 * audio time, which is today's baseline scene.
 *
 * Engine, not content: it imports nothing of this app's content. The app passes in the shared
 * ring ({ object, spin(t) }, optional) and a clock (getTime, or the inputs provider's t); it
 * assumes no song-length clock.
 */
export default class SceneDirector {
    constructor ({ renderer, camera, scene, parent, getTime = () => 0, ring = null }) {
        Object.assign(this, { renderer, camera, scene, parent, getTime });
        this.ringApi = ring;
        this.instances = new Map();
        this.defaultWeights = { solid: 1 };
        this.providers = { weights: null, inputs: null, ring: null, stage: null };
        this.audioTexture = createAudioTexture();
        this.stageLights = [];
        this.ring = ring ? ring.object : null;
        this.stats = { scenes: {}, updated: [] };
        this._warned = new Set();
    }

    /** From setupScene: the three stage lights (their base intensity is in userData.baseIntensity). */
    setStageLights (lights) { this.stageLights = lights; }

    /**
     * Set by the arrangement world: weights() -> CueSource.sceneAt() result; inputs() -> the
     * conductor's inputs; ring() -> update the shared ring's audio-reactive uniforms; stage() ->
     * the stage's per-frame update (hole-punch quad, play triangle).
     */
    setProviders (p) { Object.assign(this.providers, p); }

    /** Create and prepare every registered scene now, then compile the whole scene graph. */
    prepareAll (ctxExtra = {}) {
        const ctx = { renderer: this.renderer, camera: this.camera, scene: this.scene, parent: this.parent, audioTexture: this.audioTexture, ...ctxExtra };
        for (const [name, factory] of sceneFactories()) {
            if (this.instances.has(name)) continue;
            const inst = factory(ctx);
            inst._w = -1;
            this.instances.set(name, inst);
            if (inst.prepare) inst.prepare();
        }
        // compile with every scene group shown, so no program is compiled on the first cut
        const shown = [];
        for (const inst of this.instances.values()) if (inst.group) { shown.push([inst.group, inst.group.visible]); inst.group.visible = true; }
        const ringVisible = this.ring && this.ring.visible; if (this.ring) this.ring.visible = true;
        try { this.renderer.compile(this.scene, this.camera); } catch (e) { console.warn('[scenes] compile', e); }
        for (const [g, v] of shown) g.visible = v;
        if (this.ring) this.ring.visible = ringVisible;
    }

    update (dt) {
        const p = this.providers;
        const inputs = p.inputs ? p.inputs() : { t: this.getTime(), dt, mood: null, features: null, running: false };
        const sa = p.weights ? p.weights() : null;
        const weights = sa ? sa.weights : this.defaultWeights;
        const upcoming = sa && sa.next && sa.next.in >= 0 && sa.next.in < LOOKAHEAD_S ? sa.next.weights : null;
        for (const n in weights) if (!this.instances.has(n) && !this._warned.has(n)) { this._warned.add(n); console.warn(`[scenes] no scene registered as "${n}"`); }

        this.audioTexture.update(inputs.features, inputs.running);
        let ringOn = false, stageSum = 0, stageW = 0;
        this.stats.updated.length = 0;
        for (const [name, inst] of this.instances) {
            const w = weights[name] || 0;
            if (w !== inst._w) { inst.setWeight(w); inst._w = w; }
            if (w > 0) {
                if (inst.usesRing) ringOn = true;
                stageSum += w * (inst.stageLightLevel ?? 1); stageW += w;
            }
            if (w > 0 || (upcoming && upcoming[name] > 0)) { inst.update(inputs.t, inputs.dt ?? dt, inputs, w); this.stats.updated.push(name); }
            this.stats.scenes[name] = w;
        }
        // the one shared ring: shown while any ring scene shows, turned by the audio time
        if (this.ring) {
            this.ring.visible = ringOn;
            this.ringApi.spin(inputs.t);
            if (ringOn && p.ring) p.ring();
        }
        if (p.stage) p.stage();
        // stage lights: as strong as the showing scenes ask, weighted (1 = today)
        const level = stageW > 0 ? stageSum / stageW : 1;
        for (const l of this.stageLights) l.intensity = (l.userData.baseIntensity ?? l.intensity) * level;
    }

    dispose () {
        for (const inst of this.instances.values()) inst.dispose && inst.dispose();
        this.instances.clear();
    }
}
