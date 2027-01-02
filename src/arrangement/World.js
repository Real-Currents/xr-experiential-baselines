import * as THREE from 'three';
import { VIDEO_PLANE_RAISE_METERS } from '../setup/setupVideoLayerManager.js';

/** Size of the hole-punch quad and of the bar ring framing it, relative to the video quad (centres unchanged). */
const HOLE_SCALE = 1.5;
/** Meters the hole-punch quad and its bar ring sit above their original mood (the video planes do not move). */
const HOLE_LIFT = 0.5;
/** Height of the live-input play triangle, relative to the hole-punch quad's height. */
const PLAY_SIZE = 0.3;
/** In-plane rotation of the FFT bar ring about its centre (radians): low frequencies at the bottom. */
const RING_ROTATION = Math.PI;
/** Corner bevel radius of the play triangle, relative to its height. */
const PLAY_BEVEL = 0.12;
import { MOODS, makeMood, mixMood, hybridMood } from './moods.js';
import { moodAtStart } from './CueSource.js';

/** Mood values that are layer intensities: the world scene scales these by its weight. */
const WEIGHTED_LAYERS = ['skyOpacity', 'particles', 'bars', 'ring', 'blocks', 'wave', 'cube', 'aurora', 'pulse', 'fog'];

/**
 * The arrangement world: environment layers that follow the music's arrangement (cues, look-ahead)
 * and its live sound (band levels, onsets). Everything reads the audio clock through the
 * CueSource; nothing reads the video.
 *
 * Comfort: the camera and the ground never move; objects move, light and colour change. No
 * full-field change repeats faster than 3 Hz (the only full-field change is the drop crossfade,
 * >= 60 s apart). The VideoPlane is never covered: reactive layers sit outside its rectangle or
 * behind it in depth, fog excludes it, and in the XR quad-layer path a hole-punch quad keeps
 * the composited video visible.
 *
 * Per frame: no allocations (scratch objects are preallocated).
 */

const TAU = Math.PI * 2;

// ---------------------------------------------------------------- shaders
const SKY_VERT = `
varying vec3 vDir;
void main() {
    vDir = normalize(position);
    vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_Position = p.xyww; // at the far plane
}`;
const SKY_FRAG = `
uniform vec3 uTop; uniform vec3 uHorizon; uniform vec3 uAccent; uniform vec3 uAccent2;
uniform float uOpacity; uniform float uAurora; uniform float uHigh; uniform float uMid; uniform float uTime; uniform float uHue;
varying vec3 vDir;
vec3 hueRotate(vec3 c, float a) {
    const vec3 k = vec3(0.57735);
    float ca = cos(a);
    return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - ca);
}
void main() {
    float y = vDir.y;
    float g = smoothstep(-0.25, 0.75, y);
    vec3 col = mix(uHorizon, uTop, g);
    // horizon glow band
    col += uHorizon * 0.6 * exp(-abs(y) * 9.0);
    // aurora: slow curtains around the azimuth, height driven by the high band
    float az = atan(vDir.z, vDir.x);
    float curtain = sin(az * 5.0 + uTime * 0.07 + sin(az * 2.0 - uTime * 0.05) * 1.5) * 0.5 + 0.5;
    curtain *= sin(az * 11.0 - uTime * 0.11) * 0.25 + 0.75;
    float band = exp(-pow((y - 0.35 - 0.12 * curtain) * 6.0, 2.0));
    col += mix(uAccent2, uAccent, curtain) * band * curtain * uAurora * (0.15 + 0.5 * uHigh);
    col = hueRotate(col, uHue);
    gl_FragColor = vec4(col, uOpacity);
}`;

const POINTS_VERT = `
attribute vec4 aSeed;
uniform float uTime; uniform float uDensity; uniform float uNear; uniform float uBurst; uniform float uHigh; uniform float uKick; uniform float uSize;
uniform vec3 uVideoDir; uniform float uVideoDist;
varying float vAlpha; varying float vMix;
void main() {
    vec3 dir = normalize(aSeed.xyz);
    float r = max(5.0, mix(7.0, 34.0, aSeed.w) * uNear);
    // keep the VideoPlane clear: points in a cone around its direction sit behind it
    float inCone = smoothstep(0.78, 0.86, dot(dir, uVideoDir));
    r = mix(r, max(r, uVideoDist + 1.5 + aSeed.w * 20.0), inCone);
    r += uBurst * (3.0 + 10.0 * aSeed.w);
    // slow drift around the vertical axis (objects move, never the camera)
    float a = uTime * (0.01 + 0.02 * fract(aSeed.w * 7.3)) * (fract(aSeed.x * 13.1) > 0.5 ? 1.0 : -1.0);
    float ca = cos(a), sa = sin(a);
    vec3 p = vec3(dir.x * ca - dir.z * sa, dir.y, dir.x * sa + dir.z * ca) * r;
    p.y += sin(uTime * 0.3 + aSeed.w * 40.0) * 0.15;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float alive = smoothstep(uDensity, uDensity - 0.04, fract(aSeed.w * 91.7));
    float twinkle = 0.55 + 0.45 * sin(uTime * (2.0 + 6.0 * aSeed.w) + aSeed.x * 50.0);
    vAlpha = alive * mix(0.5, 1.0, twinkle * (0.5 + uHigh)) * (1.0 + uKick * 0.3);
    vMix = fract(aSeed.y * 17.0);
    gl_PointSize = clamp(uSize * (0.6 + 0.8 * fract(aSeed.z * 23.0)) * (1.0 + uHigh * 0.5) * (40.0 / -mv.z), 1.0, 18.0);
}`;
const POINTS_FRAG = `
uniform vec3 uAccent; uniform vec3 uAccent2;
varying float vAlpha; varying float vMix;
void main() {
    vec2 d = gl_PointCoord - 0.5;
    float m = smoothstep(0.5, 0.0, length(d));
    if (m * vAlpha < 0.01) discard;
    gl_FragColor = vec4(mix(uAccent, uAccent2, vMix) * m * vAlpha, 1.0);
}`;

// instanced rings (ripples, pulses, shockwave): age-driven scale and alpha
const RING_VERT = `
attribute vec4 aRing;   // x,y,z = centre (local), w = birth time (s, audio clock; < 0 = idle)
attribute vec2 aParam;  // x = max radius, y = strength
uniform float uNow; uniform float uLife;
varying float vAlpha;
void main() {
    float age = uNow - aRing.w;
    float k = clamp(age / uLife, 0.0, 1.0);
    float live = step(0.0, aRing.w) * step(0.0, age) * step(age, uLife);
    float r = mix(0.15, aParam.x, 1.0 - pow(1.0 - k, 3.0));
    vec3 p = aRing.xyz + vec3(position.xy * r, 0.0);
    vAlpha = live * aParam.y * (1.0 - k) * (1.0 - k);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;
const RING_FRAG = `
uniform vec3 uColor; uniform float uOpacity;
varying float vAlpha;
void main() {
    if (vAlpha < 0.003) discard;
    gl_FragColor = vec4(uColor * vAlpha * uOpacity, 1.0);
}`;

// a shell that expands from the VideoPlane at a drop
const SHOCK_VERT = `
uniform float uR; varying vec3 vN; varying vec3 vV;
void main() {
    vec4 mv = modelViewMatrix * vec4(position * uR, 1.0);
    vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
}`;
const SHOCK_FRAG = `
uniform vec3 uColor; uniform float uAlpha; varying vec3 vN; varying vec3 vV;
void main() {
    float rim = pow(1.0 - abs(dot(vN, vV)), 3.0);
    gl_FragColor = vec4(uColor * rim * uAlpha, 1.0);
}`;

// ---------------------------------------------------------------- helpers
const easeOutCubic = (k) => 1 - Math.pow(1 - k, 3);
const clamp01 = (x) => Math.min(1, Math.max(0, x));

export default class ArrangementWorld {
    /**
     * @param {object} o
     * @param {THREE.Scene} o.scene
     * @param {THREE.Object3D} o.parent         stationaryContent (moves with the viewer in XR, like the grid)
     * @param {import('./AudioFeatures.js').default} o.features
     * @param {object} o.cues                   a CueSource
     * @param {object} o.videoLayerManager
     * @param {() => (XRQuadLayer|null)} o.getQuadLayer
     * @param {{w:number,h:number}} o.quadSize  meters
     * @param {THREE.Mesh} [o.torus]
     */
    constructor (o) {
        this.o = o;
        this.scene = o.scene;
        this.parent = o.parent;
        this.features = o.features;
        this.cues = o.cues;
        this.root = new THREE.Group();
        this.root.name = 'arrangementWorld';
        this.parent.add(this.root);
        // the stage (hole-punch quad, play triangle): shown in every scene, see updateStage()
        this.stage = new THREE.Group();
        this.stage.name = 'arrangementStage';
        this.parent.add(this.stage);

        this.cur = makeMood(MOODS.void);      // the mood being shown (smoothed)
        this.target = makeMood(MOODS.void);   // where we are heading this frame
        this._scratch = makeMood(MOODS.void);
        this._lookMood = makeMood(MOODS.void); // a section's look mid-phase-blend
        this._weighted = makeMood(MOODS.void); // the mood with its layers scaled by the world scene's weight
        this._frame = { dt: 0, t: 0, running: false, dropAge: 99 };
        this.owner = 'void';                    // the mood that owns the world (changes at drops)
        this.transition = 'section';            // 'section' | 'build' | 'drop'
        this.dropAt = -1e9;                     // cue time of the last drop (audio clock)
        this.dropStrength = 1;
        this.lastSectionIdx = -1;
        this.pulseBeat = -1; this.pulseSub = -1;
        this.lastOnsetSeen = 0; this.lastKickSeen = 0;
        this.time = 0;                          // render time, for idle motion only
        this.hue = 0;
        this.counts = { drops: 0, ripples: 0, pulses: 0, sections: 0 };

        this._v = new THREE.Vector3(); this._v2 = new THREE.Vector3();
        this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._s = new THREE.Vector3();
        this._c = new THREE.Color(); this._c2 = new THREE.Color();
        this._rect = { cx: 0, cy: 0.67, z: -7.5, w: 5, h: 5.35 };

        this._buildSky();
        this._buildParticles();
        this._buildRing();
        this._buildBlocks();
        this._buildWave();
        this._buildCubes();
        this._buildRings();
        this._buildShock();
        this._buildHolePunch();
        this._buildPlayButton();
        this._buildLightAndFog();
        this._prepareVideoAndGrid();

        this._offCue = this.cues.onCue((cue) => this._onCue(cue));
    }

    /**
     * Switch the sound source (live microphone <-> recording): its analysis and its cues.
     * The new cue source's next update is a clock jump for it, so the state is rebuilt from its
     * own cue map (resync), never carried over from the other source.
     */
    setSource (features, cues) {
        if (features === this.features && cues === this.cues) return;
        if (this._offCue) this._offCue();
        this.features = features;
        this.cues = cues;
        cues._lastT = null;
        this._offCue = cues.onCue((cue) => this._onCue(cue));
        this.owner = 'void'; this.dropAt = -1e9; this.lastSectionIdx = -1; this.pulseSub = -1;
        this.lastOnsetSeen = features.onsetCount; this.lastKickSeen = features.kickCount;
    }

    // ------------------------------------------------------------ build
    _buildSky () {
        this.skyU = {
            uTop: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() },
            uAccent: { value: new THREE.Color() }, uAccent2: { value: new THREE.Color() },
            uOpacity: { value: 0 }, uAurora: { value: 0 }, uHigh: { value: 0 }, uMid: { value: 0 }, uTime: { value: 0 }, uHue: { value: 0 },
        };
        const m = new THREE.ShaderMaterial({
            uniforms: this.skyU, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
            side: THREE.BackSide, transparent: true, depthWrite: false, fog: false,
        });
        const sky = new THREE.Mesh(new THREE.SphereGeometry(60, 48, 24), m);
        sky.renderOrder = -20; sky.frustumCulled = false; sky.name = 'arrangementSky';
        this.sky = sky; this.root.add(sky);
    }

    _buildParticles () {
        const N = 3000;
        const g = new THREE.BufferGeometry();
        const seed = new Float32Array(N * 4);
        let s = 1234567;
        const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
        for (let i = 0; i < N; i++) {
            // uniform direction on the sphere, biased slightly toward the horizon
            const u = rnd() * 2 - 1, th = rnd() * TAU, y = u * 0.85;
            const r = Math.sqrt(1 - y * y);
            seed[i * 4] = r * Math.cos(th); seed[i * 4 + 1] = y; seed[i * 4 + 2] = r * Math.sin(th); seed[i * 4 + 3] = rnd();
        }
        g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3)); // unused, for three
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 50);
        this.ptsU = {
            uTime: { value: 0 }, uDensity: { value: 0 }, uNear: { value: 1 }, uBurst: { value: 0 }, uHigh: { value: 0 }, uKick: { value: 0 },
            uSize: { value: 1.2 }, uAccent: { value: new THREE.Color() }, uAccent2: { value: new THREE.Color() },
            uVideoDir: { value: new THREE.Vector3(0, 0, -1) }, uVideoDist: { value: 7.5 },
        };
        const m = new THREE.ShaderMaterial({
            uniforms: this.ptsU, vertexShader: POINTS_VERT, fragmentShader: POINTS_FRAG,
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
        });
        this.points = new THREE.Points(g, m);
        this.points.frustumCulled = false; this.points.name = 'arrangementParticles';
        this.root.add(this.points);
    }

    _buildRing () {
        const N = 64;
        const geo = new THREE.BoxGeometry(1, 1, 1); geo.translate(0, 0.5, 0); // grows outward from its base
        const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, toneMapped: false });
        this.ring = new THREE.InstancedMesh(geo, mat, N);
        this.ring.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.ring.frustumCulled = false; this.ring.name = 'arrangementFFTRing';
        this.ringLevels = new Float32Array(N);
        this.root.add(this.ring);
    }

    _buildBlocks () {
        // two walls of blocks, like the 3D-sound tutorial's speaker grid: columns = frequency bands,
        // rows = history (newest at the bottom), extruding toward the viewer by level
        this.blockCols = 12; this.blockRows = 8;
        const n = this.blockCols * this.blockRows;
        const geo = new THREE.BoxGeometry(0.34, 0.34, 0.34);
        const mat = new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.2, emissive: 0xffffff, emissiveIntensity: 0.0 });
        this.blocks = [];
        this.blockHist = new Float32Array(n);
        for (const side of [-1, 1]) {
            const im = new THREE.InstancedMesh(geo, mat, n);
            im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            im.setColorAt(0, new THREE.Color(1, 1, 1));
            im.instanceColor.setUsage(THREE.DynamicDrawUsage);
            im.frustumCulled = false; im.name = `arrangementBlocks${side < 0 ? 'L' : 'R'}`;
            im.userData.side = side;
            this.blocks.push(im); this.root.add(im);
        }
        this.blockMat = mat;
        this._histTick = 0;
    }

    _buildWave () {
        const N = 256;
        const pos = new Float32Array(N * 3);
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 30);
        const m = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
        this.wave = new THREE.LineLoop(g, m);
        this.wave.frustumCulled = false; this.wave.name = 'arrangementWaveRing';
        this.root.add(this.wave);
    }

    _buildCubes () {
        // video-faced cubes (electric-fathers): the existing WebGL video texture, left-eye half,
        // on every face. Placed well outside the VideoPlane's rectangle.
        this.cubes = [];
        const vt = this._videoTexture();
        if (!vt) return;
        const geo = new THREE.BoxGeometry(1.1, 1.1, 1.1);
        const uv = geo.attributes.uv;
        for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 0.5); // left eye of the SBS frame
        for (const side of [-1, 1]) {
            const m = new THREE.MeshBasicMaterial({ map: vt, transparent: true, opacity: 0, fog: false, toneMapped: false });
            const c = new THREE.Mesh(geo, m);
            c.position.set(side * 4.6, 2.9, -6.2);
            c.name = `arrangementVideoCube${side < 0 ? 'L' : 'R'}`;
            c.userData.side = side;
            this.cubes.push(c); this.root.add(c);
        }
    }

    _ringMesh (n, segments, inner, outer) {
        const geo = new THREE.InstancedBufferGeometry();
        const base = new THREE.RingGeometry(inner, outer, segments, 1);
        geo.index = base.index; geo.setAttribute('position', base.attributes.position);
        const aRing = new Float32Array(n * 4).fill(-1), aParam = new Float32Array(n * 2);
        geo.setAttribute('aRing', new THREE.InstancedBufferAttribute(aRing, 4).setUsage(THREE.DynamicDrawUsage));
        geo.setAttribute('aParam', new THREE.InstancedBufferAttribute(aParam, 2).setUsage(THREE.DynamicDrawUsage));
        geo.instanceCount = n;
        const u = { uNow: { value: 0 }, uLife: { value: 1 }, uColor: { value: new THREE.Color() }, uOpacity: { value: 1 } };
        const m = new THREE.ShaderMaterial({ uniforms: u, vertexShader: RING_VERT, fragmentShader: RING_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false });
        const mesh = new THREE.Mesh(geo, m);
        mesh.frustumCulled = false;
        mesh.userData = { n, next: 0, u, aRing: geo.attributes.aRing, aParam: geo.attributes.aParam };
        return mesh;
    }

    _buildRings () {
        this.ripples = this._ringMesh(24, 48, 0.92, 1.0);   // hand drums, local to the VideoPlane border
        this.ripples.userData.u.uLife.value = 0.9;
        this.ripples.name = 'arrangementRipples';
        this.pulses = this._ringMesh(10, 96, 0.985, 1.0);   // beat pulses expanding behind the VideoPlane
        this.pulses.userData.u.uLife.value = 2.2;
        this.pulses.name = 'arrangementPulses';
        this.root.add(this.ripples, this.pulses);
    }

    _buildShock () {
        this.shockU = { uR: { value: 0.01 }, uColor: { value: new THREE.Color() }, uAlpha: { value: 0 } };
        const m = new THREE.ShaderMaterial({ uniforms: this.shockU, vertexShader: SHOCK_VERT, fragmentShader: SHOCK_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false });
        this.shock = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 3), m);
        this.shock.visible = false; this.shock.frustumCulled = false; this.shock.name = 'arrangementShock';
        this.root.add(this.shock);
    }

    _buildPlayButton () {
        // Live input, outside XR: a white play triangle with bevelled corners over the hole-punch
        // quad. Clicking it starts the microphone; it then stays hidden until the page reloads.
        const h = 1, w = h * Math.sqrt(3) / 2;
        const pts = [new THREE.Vector2(0, -h / 2), new THREE.Vector2(w, 0), new THREE.Vector2(0, h / 2)];
        const r = PLAY_BEVEL * h;
        const shape = new THREE.Shape();
        for (let i = 0; i < 3; i++) {
            const c = pts[i], prev = pts[(i + 2) % 3], next = pts[(i + 1) % 3];
            const a = c.clone().add(prev.clone().sub(c).setLength(r));
            const b = c.clone().add(next.clone().sub(c).setLength(r));
            if (i === 0) shape.moveTo(a.x, a.y); else shape.lineTo(a.x, a.y);
            shape.quadraticCurveTo(c.x, c.y, b.x, b.y);
        }
        shape.closePath();
        const g = new THREE.ShapeGeometry(shape, 12);
        g.translate(-w / 3, 0, 0); // centroid at the origin
        const m = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, side: THREE.DoubleSide });
        this.playButton = new THREE.Mesh(g, m);
        this.playButton.renderOrder = -29; this.playButton.visible = false; this.playButton.name = 'arrangementLivePlay';
        this.playDismissed = false;
        this.stage.add(this.playButton);
    }

    /** Hide the live-input play triangle for good (until reload). */
    dismissPlayButton () { this.playDismissed = true; this.playButton.visible = false; }

    /** True if the ray hits the visible live-input play triangle. */
    hitPlayButton (ray) {
        if (!this.playButton.visible) return false;
        this._playRaycaster = this._playRaycaster || new THREE.Raycaster();
        this._playRaycaster.ray.copy(ray);
        return this._playRaycaster.intersectObject(this.playButton, false).length > 0;
    }

    _buildHolePunch () {
        // XR quad-layer path: the video is composited *under* the projection layer. Write
        // transparent pixels (and depth) at the quad's rectangle first, so nothing behind it
        // covers the video there. Content in front of the plane still draws normally.
        const m = new THREE.ShaderMaterial({
            vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
            fragmentShader: 'void main(){ gl_FragColor = vec4(0.0); }',
            blending: THREE.NoBlending, depthWrite: true, side: THREE.DoubleSide, fog: false,
        });
        this.hole = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), m);
        this.hole.renderOrder = -30; this.hole.visible = false; this.hole.frustumCulled = false; this.hole.name = 'arrangementHolePunch';
        this.stage.add(this.hole);
    }

    _buildLightAndFog () {
        // behind and above the VideoPlane: it colours the space, not the torus faces up close
        this.light = new THREE.PointLight(0xffffff, 0, 28, 1.5);
        this.light.position.set(0, 5, -11);
        // the world scene's own light lives in its own group, which stays visible in every scene:
        // hiding a light changes the light count, so every lit material would compile another
        // program on a cut. At weight 0 it is at intensity 0 instead (see lightResponse()).
        this.lights = new THREE.Group();
        this.lights.name = 'arrangementWorldLights';
        this.lights.add(this.light);
        this.parent.add(this.lights);
        this.prevFog = this.scene.fog;
        this.fog = new THREE.FogExp2(0x000000, 0);
        this.scene.fog = this.fog;
    }

    _videoMeshes () {
        const g = this.o.videoLayerManager && this.o.videoLayerManager.webGLVideo;
        return g ? g.children.filter(c => c.isMesh) : [];
    }

    _videoTexture () {
        const m = this._videoMeshes()[0];
        return m && m.material && m.material.map ? m.material.map : null;
    }

    _prepareVideoAndGrid () {
        // keep the VideoPlane readable: never fogged
        for (const m of this._videoMeshes()) { m.material.fog = false; m.material.needsUpdate = true; }
        // remember the video rectangle (WebGL path) in parent-local coordinates
        const mesh = this._videoMeshes()[0];
        if (mesh) {
            mesh.geometry.computeBoundingBox();
            const b = mesh.geometry.boundingBox;
            this._meshRect = { cx: (b.min.x + b.max.x) / 2, cy: (b.min.y + b.max.y) / 2, z: b.max.z, w: b.max.x - b.min.x, h: b.max.y - b.min.y };
        }
        const grid = this.parent.gridMeshes || {};
        this.grid = Object.values(grid).map(g => ({ mesh: g, base: g.material.opacity, color: g.material.color.clone() }));
    }

    /** Hue drift (radians) of the section's look at audio time t: each look's hueDrift (rad/min) times the minutes since it began. */
    _hueAt (look, fallback, t) {
        if (!look) return 0;
        const a = (MOODS[look.from] || fallback).hueDrift * Math.max(0, t - look.fromStart) / 60;
        if (look.w >= 1) return (MOODS[look.to] || fallback).hueDrift * Math.max(0, t - look.toStart) / 60;
        const b = (MOODS[look.to] || fallback).hueDrift * Math.max(0, t - look.toStart) / 60;
        return a + (b - a) * look.w;
    }

    // ------------------------------------------------------------ cues
    /** The mood a build or gap leads into: the section's `toward`, else the first drop within the next 3 sections. */
    _toward (section, cues) {
        if (section && section.toward) return section.toward;
        for (let k = 1; k <= 3; k++) { const s = cues.nextSection(k); if (s && s.kind === 'drop') return moodAtStart(s); }
        return null;
    }

    _onCue (cue) {
        if (cue.type === 'drop') {
            this.dropAt = cue.t;
            const s = this.cues.sections && this.cues.sections.find(x => x.start === cue.t);
            this.dropStrength = s && s.strength !== undefined ? s.strength : 1;
            this.owner = cue.mood;
            this.transition = 'drop';
            this.counts.drops++;
            // the world changes owner on the kick: snap the target now, to the look the drop
            // section starts with (its bar-0 phase, if any), not necessarily its own mood
            const m0 = s ? moodAtStart(s) : cue.mood;
            if (MOODS[m0]) mixMood(this.target, MOODS[m0], MOODS[m0], 0);
            this._shockStart = cue.t;
        } else if (cue.type === 'section') {
            this.counts.sections++;
        } else if (cue.type === 'resync') {
            this._resync(cue);
        }
    }

    /**
     * The audio clock jumped (first frame, seek, loop wrap, stalled tab, or a cue-channel
     * reconnect): take the state in force at the new time from the cue map, never from the
     * previous frame. The owner is the last drop's mood at or before t; the mood mix is rebuilt
     * on the next update and applied without a crossfade; drop effects (shockwave, burst, torus
     * wave) are not replayed; ripples, pulses and torus ripples born at other times are cleared.
     */
    _resync (cue) {
        this.owner = cue.owner;
        this.dropAt = -1e9;
        this.transition = 'section';
        this.lastSectionIdx = -1;
        this.pulseSub = -1;
        this._snap = true;
        this.counts.resyncs = (this.counts.resyncs || 0) + 1;
        for (const mesh of [this.ripples, this.pulses]) {
            const a = mesh.userData.aRing;
            for (let i = 0; i < mesh.userData.n; i++) a.setW(i, -1);
            a.needsUpdate = true;
        }
        if (this.torusU) for (const r of this.torusU.uRipples.value) r.z = -1;
    }

    // ------------------------------------------------------------ per frame
    /** Current video rectangle in parent-local coordinates (WebGL plane or XR quad layer). */
    _videoRect () {
        const r = this._rect;
        const quad = this.o.getQuadLayer && this.o.getQuadLayer();
        if (quad && quad.transform) {
            const p = quad.transform.position;
            this._v.set(p.x, p.y, p.z);
            this.parent.worldToLocal(this._v);
            r.cx = this._v.x; r.cy = this._v.y; r.z = this._v.z; r.w = this.o.quadSize.w; r.h = this.o.quadSize.h;
            r.quad = true; r.hole = false;
        } else if (this.o.isLive && this.o.isLive()) {
            // live input: no video at all; everything frames the hole-punch quad instead
            const b = this.o.videoLayerManager.videoQuadLayerBasePosition;
            r.cx = b.x; r.cy = b.y - VIDEO_PLANE_RAISE_METERS + HOLE_LIFT; r.z = b.z; r.w = this.o.quadSize.w; r.h = this.o.quadSize.h;
            r.quad = false; r.hole = true;
        } else if (this._meshRect) {
            const g = this.o.videoLayerManager.webGLVideo;
            const mr = this._meshRect;
            r.cx = mr.cx + g.position.x; r.cy = mr.cy + g.position.y; r.z = mr.z + g.position.z; r.w = mr.w; r.h = mr.h;
            r.quad = false; r.hole = false;
        }
        return r;
    }

    /**
     * @param {number} dt render delta (s)
     * @param {number|null} clockMs audio clock (ms), from the same clock the video follows
     * @param {boolean} running audio playing
     */
    update (dt, clockMs, running) {
        this.conduct(dt, clockMs, running);
        this.render(1);
        this.updateStage();
        this.updateRing();
    }

    /**
     * The conductor's job, once per frame whatever is showing: advance the features and the cue
     * track, and work out the blended mood (this.cur), the hue drift and the drop state. Every
     * scene reads the result (see inputs()); render() draws the world scene from it.
     */
    conduct (dt, clockMs, running) {
        const f = this.features, cues = this.cues;
        dt = Math.min(dt, 0.1);
        this.time += dt;
        f.update(dt, running);
        const now = cues.update(clockMs);
        const t = now.t; // seconds on the cue timeline (audio clock)

        // ---------- mood targeting (arrangement + look-ahead)
        if (now.sectionIndex !== this.lastSectionIdx) {
            this.lastSectionIdx = now.sectionIndex;
            if (now.kind !== 'drop') this.transition = (now.kind === 'build' || now.kind === 'gap') ? 'build' : 'section';
        }
        // the section's look: its mood, or where its phases stand at this audio time (a phase
        // changes the look only; the owner and the drop effects change at drops)
        const look = cues.lookAt ? cues.lookAt(now.section, t) : null;
        let moodA = MOODS[now.mood] || MOODS.void;
        if (look && (look.from !== now.mood || look.to !== now.mood)) {
            moodA = mixMood(this._lookMood, MOODS[look.from] || moodA, MOODS[look.to] || moodA, look.w);
        }
        if (now.kind === 'build' || now.kind === 'gap') {
            // look ahead to the mood the coming drop hands the world to: named by the section
            // (`toward`, known when it starts) or else found in the sections ahead. With none
            // (microphone, undecided DJ), hybridMood(A, A) intensifies in place without morphing.
            const moodB = MOODS[this._toward(now.section, cues)] || moodA;
            const k = now.kind === 'gap' ? 1 : Math.pow(now.progress, 1.4);
            hybridMood(this.target, moodA, moodB, k);
        } else if (now.kind !== 'drop' || this.transition !== 'drop' || t - this.dropAt > 0.5) {
            mixMood(this.target, moodA, moodA, 0);
        }
        // smoothing: a drop snaps (the kick owns the moment), builds track their own morph,
        // other section changes crossfade over a few seconds
        const tau = this.transition === 'drop' && t - this.dropAt < 1.5 ? 0.2 : this.transition === 'build' ? 0.4 : 2.5;
        // hue drift: from the audio time alone, starting at 0 when each look starts, in the
        // documented unit (radians per minute), blended like the look itself; it goes through the
        // same smoothing as the mood, so a section change never makes it jump
        const hueTarget = this._hueAt(look, moodA, t);
        if (this._snap) { mixMood(this.cur, this.target, this.target, 0); this.hue = hueTarget; this._snap = false; } // after a resync: no crossfade
        else { const a = 1 - Math.exp(-dt / tau); mixMood(this.cur, this.cur, this.target, a); this.hue += (hueTarget - this.hue) * a; }
        const fr = this._frame;
        fr.dt = dt; fr.t = t; fr.running = running; fr.dropAge = running ? t - this.dropAt : 99;
    }

    /** What every scene gets each frame: the blended mood, the audio features and the audio time. */
    inputs () {
        const fr = this._frame;
        return { mood: this.cur, hue: this.hue, features: this.features, t: fr.t, dt: fr.dt, running: fr.running, dropAge: fr.dropAge, cues: this.cues };
    }

    /**
     * Draw the world scene from the conductor's result. weight (0..1) scales its intensity layers
     * (sky, particles, bars, ring, blocks, waveform, cubes, aurora, pulses), so it can blend with
     * another scene; 1 = exactly as before. The shared ring is not drawn here (updateRing()).
     */
    render (weight = 1) {
        const f = this.features, cues = this.cues, now = cues.now;
        const { dt, t, running } = this._frame;
        let P = this.cur;
        if (weight < 1) {
            P = mixMood(this._weighted, this.cur, this.cur, 0);
            for (const k of WEIGHTED_LAYERS) P[k] *= weight;
        }

        const L = f.level;
        const bass = Math.max(L.sub, L.bass * 0.8), mid = L.mid, high = Math.max(L.high, L.air * 0.8);
        const dropAge = this._frame.dropAge;

        // ---------- sky
        const su = this.skyU;
        su.uTop.value.setRGB(P.skyTop[0], P.skyTop[1], P.skyTop[2]);
        su.uHorizon.value.setRGB(P.skyHorizon[0] * (0.85 + 0.3 * bass), P.skyHorizon[1] * (0.85 + 0.3 * bass), P.skyHorizon[2] * (0.85 + 0.3 * bass));
        su.uAccent.value.setRGB(P.accent[0], P.accent[1], P.accent[2]);
        su.uAccent2.value.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);
        su.uOpacity.value = P.skyOpacity; su.uAurora.value = P.aurora; su.uHigh.value = high; su.uMid.value = mid;
        su.uTime.value = this.time; su.uHue.value = this.hue;
        this.sky.visible = P.skyOpacity > 0.01;

        // ---------- particles
        const pu = this.ptsU;
        pu.uTime.value = this.time; pu.uDensity.value = P.particles; pu.uNear.value = P.near;
        pu.uHigh.value = high; pu.uKick.value = f.kick;
        pu.uBurst.value = dropAge >= 0 && dropAge < 3 ? Math.sin(Math.min(1, dropAge / 2.5) * Math.PI) * this.dropStrength : 0;
        pu.uAccent.value.setRGB(P.accent[0], P.accent[1], P.accent[2]);
        pu.uAccent2.value.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);

        const rect = this._videoRect();
        this._v2.set(rect.cx, rect.cy, rect.z);
        pu.uVideoDist.value = this._v2.length();
        pu.uVideoDir.value.copy(this._v2).normalize();

        // ---------- FFT ring framing the VideoPlane (behind it)
        this._updateRing(rect, P, f, dt);
        // ---------- block walls (spectrogram history)
        this._updateBlocks(P, f, dt);
        // ---------- waveform ring
        this._updateWave(P, f, rect);
        // ---------- video cubes
        for (const c of this.cubes) {
            const show = P.cube > 0.02 && !rect.quad && !rect.hole; // they show the video texture
            c.visible = show;
            if (!show) continue;
            c.material.opacity = P.cube;
            c.rotation.y += dt * (0.15 + 0.8 * bass) * c.userData.side;
            c.rotation.x += dt * 0.07;
            c.scale.setScalar(1 + 0.12 * f.kick * P.cube);
        }
        // ---------- hand-drum ripples on the VideoPlane border
        if (f.onsetCount !== this.lastOnsetSeen) {
            this.lastOnsetSeen = f.onsetCount;
            if (running && now.kind !== 'silence') this._spawnRipple(rect, f, t, P);
        }
        const rU = this.ripples.userData.u; rU.uNow.value = t; rU.uColor.value.setRGB(P.accent[0], P.accent[1], P.accent[2]); rU.uOpacity.value = 0.9;
        // ---------- beat pulses (accelerate through builds)
        this._updatePulses(rect, P, now, t, running);
        // ---------- drop shockwave
        if (dropAge >= 0 && dropAge < 2.2) {
            const k = dropAge / 2.2;
            this.shock.visible = true;
            this.shock.position.set(rect.cx, rect.cy, rect.z - 0.5);
            this.shockU.uR.value = 1 + easeOutCubic(k) * 45;
            this.shockU.uAlpha.value = (1 - k) * (1 - k) * 0.9 * this.dropStrength;
            this.shockU.uColor.value.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);
        } else this.shock.visible = false;
        // ---------- light and fog
        this.lightResponse(this.cur, f, now, weight);
        this.fog.color.setRGB(P.skyHorizon[0] * 0.6, P.skyHorizon[1] * 0.6, P.skyHorizon[2] * 0.6);
        this.fog.density = P.fog;
        // ---------- grid
        for (const g of this.grid) {
            g.mesh.material.opacity = g.base * P.grid;
            g.mesh.material.color.copy(g.color).lerp(this._c.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]), 0.35 * (1 - P.grid));
        }
    }

    /**
     * The stage: what must stay whatever scenes are showing, so the VideoPlane stays readable:
     * the hole-punch quad for the XR quad layer, and the live-input play triangle. Every frame.
     */
    updateStage () {
        const rect = this._videoRect();
        // ---------- hole punch for the XR quad layer
        this.hole.visible = !!(rect.quad || rect.hole);
        // Part of the grid: fixed in the parent's (stationary grid's) frame at the quad layer's
        // authored position, so it moves with the rest of the scene (grid offset), not with the
        // video's own offset. The video is raised by VIDEO_PLANE_RAISE_METERS; the hole is not.
        if (rect.quad || rect.hole) {
            const b = this.o.videoLayerManager.videoQuadLayerBasePosition;
            this.hole.position.set(b.x, b.y - VIDEO_PLANE_RAISE_METERS + HOLE_LIFT, b.z);
            this.hole.scale.set(rect.w * HOLE_SCALE, rect.h * HOLE_SCALE, 1);
        }
        // ---------- live-input play triangle (outside XR, until clicked)
        const presenting = this.o.isPresenting && this.o.isPresenting();
        this.playButton.visible = !!rect.hole && !this.playDismissed && !presenting;
        if (this.playButton.visible) {
            const k = rect.h * HOLE_SCALE * PLAY_SIZE;
            this.playButton.position.copy(this.hole.position); this.playButton.position.z += 0.01;
            this.playButton.scale.set(k, k, 1);
        }
    }

    /**
     * The world scene's light response: mood (and sound) in, light settings out. Today's formula
     * (accent colour; bass, kick and the bars layer set the intensity; dark in silence), scaled by
     * the scene's weight, because three.js has no light linking: this light reaches everything in
     * the scene (the gloves too), so during a blend it must fade with its scene.
     */
    lightResponse (mood, f, now, weight) {
        const L = f.level, bass = Math.max(L.sub, L.bass * 0.8);
        this.light.color.setRGB(mood.accent[0], mood.accent[1], mood.accent[2]);
        this.light.intensity = weight * (0.6 + 4 * bass * bass + 2 * f.kick) * (mood.bars * 0.6 + 0.4) * (now.kind === 'silence' ? 0 : 1);
    }

    /** The world scene's weight went to 0: its light to 0 (kept, not hidden), no fog, the stage grid back as it was. */
    resetStage () {
        this.light.intensity = 0;
        this.fog.density = 0;
        for (const g of this.grid) { g.mesh.material.opacity = g.base; g.mesh.material.color.copy(g.color); }
    }

    /** The shared ring's audio-reactive uniforms, from the conductor's result (any scene showing the ring calls this). */
    updateRing () {
        const fr = this._frame;
        if (this.torusU) this._updateTorus(this.cur, this.features, fr.t, fr.dropAge, fr.dt);
    }

    _updateRing (rect, P, f, dt) {
        const N = this.ring.count, spec = f.spectrum, m = this._m, q = this._q, s = this._s, v = this._v;
        this.ring.visible = P.ring > 0.02 && !!spec;
        if (!this.ring.visible) return;
        const R = Math.hypot(rect.w, rect.h) * 0.5 + 0.35;
        const n = spec.length;
        // Centred on the hole-punch quad when it is shown (XR quad layer); it sits 1.0 m below
        // the raised video. Otherwise on the video rectangle as before.
        let cx = rect.cx, cy = rect.cy, cz = rect.z, k = 1;
        if (rect.quad) {
            const b = this.o.videoLayerManager.videoQuadLayerBasePosition;
            cx = b.x; cy = b.y - VIDEO_PLANE_RAISE_METERS + HOLE_LIFT; cz = b.z;
        }
        // Framing the hole-punch quad (XR quad layer or live input): scaled with it.
        if (rect.quad || rect.hole) k = HOLE_SCALE;
        for (let i = 0; i < N; i++) {
            // mirrored like the tutorial's circular bars: low frequencies at the top and bottom
            const fi = i < N / 2 ? i / (N / 2) : 1 - (i - N / 2) / (N / 2);
            const bin = Math.floor(2 + Math.pow(fi, 2.2) * (n * 0.45));
            const lv = clamp01((spec[bin] + 90) / 60);
            const cur = this.ringLevels[i];
            this.ringLevels[i] = lv > cur ? cur + (lv - cur) * 0.7 : cur * Math.exp(-dt * 5);
            const a = (i / N) * TAU + RING_ROTATION;
            const len = 0.08 + this.ringLevels[i] * (0.6 + 1.6 * P.ring) * (1 + 0.5 * f.kick);
            v.set(cx + Math.sin(a) * R * k * (rect.w / Math.hypot(rect.w, rect.h)) * 1.25, cy + Math.cos(a) * R * k * (rect.h / Math.hypot(rect.w, rect.h)) * 1.25, cz - 0.25);
            q.setFromAxisAngle(this._v2.set(0, 0, 1), -a);
            s.set(0.07 * k, len * k, 0.07 * k);
            m.compose(v, q, s);
            this.ring.setMatrixAt(i, m);
        }
        this.ring.instanceMatrix.needsUpdate = true;
        this.ring.material.color.setRGB(P.accent[0], P.accent[1], P.accent[2]);
        this.ring.material.opacity = P.ring * 0.85;
    }

    _updateBlocks (P, f, dt) {
        const spec = f.spectrum, cols = this.blockCols, rows = this.blockRows, H = this.blockHist;
        const show = P.blocks > 0.02 && !!spec;
        for (const b of this.blocks) b.visible = show;
        if (!show) return;
        // scroll the history up one row every 1/8 s (on render time; visual only)
        this._histTick += dt;
        if (this._histTick > 0.125) {
            this._histTick = 0;
            H.copyWithin(cols, 0, cols * (rows - 1));
            const n = spec.length;
            for (let c = 0; c < cols; c++) {
                const lo = Math.floor(2 + Math.pow(c / cols, 2) * n * 0.5), hi = Math.floor(2 + Math.pow((c + 1) / cols, 2) * n * 0.5) + 1;
                let e = -200; for (let i = lo; i < hi; i++) e = Math.max(e, spec[i]);
                H[c] = clamp01((e + 85) / 55);
            }
        }
        const m = this._m, q = this._q, s = this._s, v = this._v, c = this._c;
        for (const b of this.blocks) {
            const side = b.userData.side;
            q.setFromAxisAngle(this._v2.set(0, 1, 0), 0);
            for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
                const i = r * cols + k, lv = H[i];
                v.set(side * (7.4 - lv * 1.4 * P.blocks), -1.0 + r * 0.42, -3.0 - k * 0.42);
                s.set(0.6 + lv * 4.0 * P.blocks, 1, 1);
                m.compose(v, q, s);
                b.setMatrixAt(i, m);
                c.setRGB(P.accent[0], P.accent[1], P.accent[2]).lerp(this._c2.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]), k / cols).multiplyScalar(0.15 + lv * (1 - r / rows) * 1.2);
                b.setColorAt(i, c);
            }
            b.instanceMatrix.needsUpdate = true; b.instanceColor.needsUpdate = true;
        }
        this.blockMat.emissiveIntensity = 0.6 * P.blocks;
    }

    _updateWave (P, f, rect) {
        const w = f.waveform, show = P.wave > 0.02 && !!w;
        this.wave.visible = show;
        if (!show) return;
        const pos = this.wave.geometry.attributes.position, N = pos.count, arr = pos.array;
        const step = Math.floor(w.length / N);
        for (let i = 0; i < N; i++) {
            const a = (i / N) * TAU;
            // a ring around the viewer, floating above the floor (the floor itself never moves)
            const r = 11 + w[i * step] * 2.5 * P.wave;
            arr[i * 3] = Math.sin(a) * r; arr[i * 3 + 1] = -1.1 + w[i * step] * 0.6 * P.wave; arr[i * 3 + 2] = Math.cos(a) * r;
        }
        pos.needsUpdate = true;
        this.wave.material.color.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);
        this.wave.material.opacity = 0.35 + 0.5 * P.wave;
    }

    _spawnRipple (rect, f, t, P) {
        const R = this.ripples.userData;
        const i = R.next; R.next = (R.next + 1) % R.n;
        // mid-band hits ring out from the side edges, high-band slaps from the top edge
        const k = (f.onsetCount * 0.618) % 1;
        let x, y;
        if (f.drumBand === 0) { x = rect.cx + (k < 0.5 ? -1 : 1) * (rect.w / 2 + 0.25); y = rect.cy + (((k * 2) % 1) - 0.5) * rect.h * 0.8; }
        else { x = rect.cx + (k - 0.5) * rect.w * 0.9; y = rect.cy + rect.h / 2 + 0.25; }
        R.aRing.setXYZW(i, x, y, rect.z - 0.05, t);
        R.aParam.setXY(i, 0.6 + f.drum * 0.9, 0.35 + 0.65 * f.drum);
        R.aRing.needsUpdate = true; R.aParam.needsUpdate = true;
        this.counts.ripples++;
    }

    _updatePulses (rect, P, now, t, running) {
        const U = this.pulses.userData;
        U.u.uNow.value = t;
        U.u.uColor.value.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);
        U.u.uOpacity.value = 0.6;
        if (!running || P.pulse < 0.05 || now.kind === 'silence') return;
        // pulses per beat: the mood's rate, doubling through a build (capped at 2 per beat,
        // i.e. 4 Hz at 120 BPM, and they are thin rings, not flashes)
        let perBeat = P.pulse;
        if (now.kind === 'build') perBeat = Math.min(2, P.pulse * (1 + Math.floor(now.progress * 3)));
        const sub = Math.max(1, Math.round(1 / Math.min(1, perBeat))); // beats per pulse when < 1
        const div = perBeat > 1 ? Math.round(perBeat) : 1;             // pulses per beat when > 1
        const beat = this.cues.beatIndex(t), ph = this.cues.beatPhase(t);
        const slot = beat * div + Math.floor(ph * div);
        if (slot === this.pulseSub) return;
        this.pulseSub = slot;
        if (div === 1 && beat % sub !== 0) return;
        const i = U.next; U.next = (U.next + 1) % U.n;
        const R0 = Math.hypot(rect.w, rect.h) * 0.6;
        U.aRing.setXYZW(i, rect.cx, rect.cy, rect.z - 0.3, t);
        U.aParam.setXY(i, R0 + 14, now.kind === 'build' ? 0.3 + 0.5 * now.progress : 0.45);
        U.aRing.needsUpdate = true; U.aParam.needsUpdate = true;
        this.counts.pulses++;
    }

    // ------------------------------------------------------------ torus
    /** Swap the torus to the audio-reactive material (see torusMaterial.js). */
    attachTorus (torus, material, geometry) {
        this.torus = torus;
        this.torusPrev = { material: torus.material, geometry: torus.geometry };
        torus.material = material; torus.geometry = geometry;
        this.torusU = material.uniforms;
        this._ripIdx = 0; this._lastTorusOnset = 0;
    }

    _updateTorus (P, f, t, dropAge, dt) {
        const U = this.torusU;
        U.uTime.value = t;
        U.uBass.value = Math.max(f.level.bass, f.level.sub * 0.9);
        U.uSub.value = f.level.sub;
        U.uMid.value = f.level.mid; U.uHigh.value = Math.max(f.level.high, f.level.air);
        U.uKick.value = f.kick;
        U.uAmp.value = P.torusAmp; U.uFreq.value = P.torusFreq; U.uSpeed.value = P.torusSpeed; U.uTwist.value = P.torusTwist;
        U.uDropAge.value = dropAge >= 0 && dropAge < 6 ? dropAge : 99;
        U.uColA.value.setRGB(P.skyHorizon[0], P.skyHorizon[1], P.skyHorizon[2]);
        U.uColB.value.setRGB(P.accent[0], P.accent[1], P.accent[2]);
        U.uColC.value.setRGB(P.accent2[0], P.accent2[1], P.accent2[2]);
        U.uHue.value = this.hue;
        U.uGlow.value = 0.25 + 0.75 * Math.max(P.bars, P.ring);
        // hand-drum onsets become ripples travelling over the torus surface
        if (f.onsetCount !== this._lastTorusOnset) {
            this._lastTorusOnset = f.onsetCount;
            const r = U.uRipples.value[this._ripIdx];
            const k = f.onsetCount * 0.618034;
            r.set((k % 1) * TAU, ((k * 2.618) % 1) * TAU, t, 0.35 + 0.65 * f.drum);
            this._ripIdx = (this._ripIdx + 1) % U.uRipples.value.length;
        }
    }

    stats () {
        const n = this.cues.now, nx = this.cues.next && this.cues.next();
        return {
            t: +n.t.toFixed(2), section: n.kind, mood: n.mood, owner: this.owner, progress: +n.progress.toFixed(2),
            look: this.cues.lookAt ? (({ from, to, w, index }) => ({ from, to, w: +w.toFixed(3), phase: index }))(this.cues.lookAt()) : null,
            next: nx ? { type: nx.type, mood: nx.mood, in: +nx.in.toFixed(2) } : null,
            features: this.features.stats(), counts: { ...this.counts },
            palette: { skyHorizon: this.cur.skyHorizon.map(v => +v.toFixed(2)), accent: this.cur.accent.map(v => +v.toFixed(2)) },
        };
    }
}
