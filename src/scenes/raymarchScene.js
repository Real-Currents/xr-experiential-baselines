import * as THREE from 'three';
import raySource from './shaders/torus-raymarch.shadertoy?raw';
import { RING_SCALE } from './ring.js';

/**
 * "solid-raymarched": the ray-marched torus (public/milk/torus-raymarch.glsl), for comparing with
 * "solid" (the mesh ring). Drawn on a sphere around the viewer; each pixel casts its own ray from
 * the eye (cameraPosition is each eye's in XR), in the stationary group's frame, where the shader's
 * torus sits exactly where the mesh ring does ((0, 0.5, -5), RING_SCALE x: the .glsl file's 2x is
 * replaced at load time) and turns with it (q1 = t * 0.6).
 * Colours from the mood through uniforms; the sky's alpha is the mood's skyOpacity (like the app's
 * sky dome over passthrough), the ring opaque, premultiplied. Its weight scales its alpha.
 * Far heavier than the mesh ring: for comparison, not for a headset.
 */
const COLOUR_LINE = 'vec3 accent = vec3(0.0, 0.8, 0.9), accent2 = vec3(0.2, 0.3, 0.6), horizon = vec3(0.2, 0.3, 0.6);';
const TOP_LITERAL = 'vec3(0.0, 0.10, 0.11)';
/** The .glsl file's placement of the ring: 2x (the * 0.5 turns metres into geometry units). */
const SCALE_LITERAL = 'toTorus(ro - vec3(0.0, 0.5, -5.0))*0.5';

const VERT = `out vec3 vWorld;
void main () { vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
const HEADER = `uniform vec3 iResolution; uniform float iTime; uniform float iTimeDelta; uniform int iFrame;
uniform sampler2D iChannel0; uniform sampler2D iChannel1;
uniform vec3 uAccent; uniform vec3 uAccent2; uniform vec3 uHorizon; uniform vec3 uSkyTop;
uniform float uSkyOpacity; uniform float uWeight; uniform mat4 uToLocal;
#define SKY_OPACITY uSkyOpacity
`;
const MAIN = `
in vec3 vWorld;
out highp vec4 fragOut;
void main () {
    vec3 ro = (uToLocal * vec4(cameraPosition, 1.0)).xyz;
    vec3 rd = normalize(mat3(uToLocal) * (vWorld - cameraPosition));
    vec4 c = vec4(0.0);
    mainVR(c, gl_FragCoord.xy, ro, rd);
    fragOut = c * uWeight;
}`;

export default function createRaymarchScene ({ parent, audioTexture }) {
    let src = raySource;
    if (src.includes(COLOUR_LINE)) src = src.replace(COLOUR_LINE, 'vec3 accent = uAccent, accent2 = uAccent2, horizon = uHorizon;').replace(TOP_LITERAL, 'uSkyTop');
    else console.warn('[scenes] solid-raymarched: colour literals not found; the mood cannot colour it');
    if (src.includes(SCALE_LITERAL)) src = src.replace(SCALE_LITERAL, `toTorus(ro - vec3(0.0, 0.5, -5.0))*${(1 / RING_SCALE).toFixed(6)}`);
    else console.warn('[scenes] solid-raymarched: placement literal not found; the ring may not match the mesh ring');
    const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VERT, fragmentShader: HEADER + src + MAIN,
        uniforms: {
            iResolution: { value: new THREE.Vector3(1, 1, 1) }, iTime: { value: 0 }, iTimeDelta: { value: 0 }, iFrame: { value: 0 },
            iChannel0: { value: audioTexture.texture }, iChannel1: { value: null },
            uAccent: { value: new THREE.Color(0, 0.8, 0.9) }, uAccent2: { value: new THREE.Color(0.2, 0.3, 0.6) },
            uHorizon: { value: new THREE.Color(0.2, 0.3, 0.6) }, uSkyTop: { value: new THREE.Color(0, 0.1, 0.11) },
            uSkyOpacity: { value: 1 }, uWeight: { value: 1 }, uToLocal: { value: new THREE.Matrix4() },
        },
        side: THREE.BackSide, transparent: true, depthWrite: false, depthTest: true, fog: false,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
        premultipliedAlpha: true,
    });
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(80, 48, 24), mat);
    sphere.renderOrder = -20; sphere.frustumCulled = false; sphere.name = 'raymarchSphere';
    const group = new THREE.Group();
    group.name = 'scene:solid-raymarched';
    group.add(sphere);
    group.visible = false;
    parent.add(group);
    let frame = 0;

    return {
        name: 'solid-raymarched',
        group,
        usesRing: false,
        blends: true,
        prepare () {},
        update (t, dt, inputs, weight) {
            // the rays are cast from each eye in the stationary group's frame (the sphere, 80 m
            // round the group's origin, only has to contain the viewer)
            const u = mat.uniforms;
            u.uToLocal.value.copy(parent.matrixWorld).invert();
            u.iTime.value = t; u.iTimeDelta.value = dt; u.iFrame.value = frame++;
            const m = inputs.mood;
            if (m) {
                u.uAccent.value.setRGB(m.accent[0], m.accent[1], m.accent[2]);
                u.uAccent2.value.setRGB(m.accent2[0], m.accent2[1], m.accent2[2]);
                u.uHorizon.value.setRGB(m.skyHorizon[0], m.skyHorizon[1], m.skyHorizon[2]);
                u.uSkyTop.value.setRGB(m.skyTop[0], m.skyTop[1], m.skyTop[2]);
                u.uSkyOpacity.value = m.skyOpacity;
            }
        },
        setWeight (w) { group.visible = w > 0; mat.uniforms.uWeight.value = w; },
        dispose () { parent.remove(group); sphere.geometry.dispose(); mat.dispose(); },
    };
}
