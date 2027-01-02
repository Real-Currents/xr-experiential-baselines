import * as THREE from 'three';
import { RING_SCALE, RING_SWELL_MAX_M } from '../scenes/ring.js';

/**
 * Audio-reactive material for the revolving torus (the default world; with ?world=baseline the
 * torus keeps its own material from setupScene.js).
 *
 * A blend of the two dev/sound-portal shaders (webxr-start):
 *  - vertex: the waves shader's technique (shaders/waves/vertexShader.glsl): displace along the
 *    normal, then rebuild the normal from two displaced neighbours. Here the displacement is
 *    analytic and audio-driven, and the neighbours are exact points on the torus (R, r known),
 *    so lighting stays right after displacement. Cheap: sines only, no noise lookups.
 *  - fragment: the portal shader's idea (shaders/portal/fragmentShader.glsl), a surface that is
 *    a window onto another image. The portal sampled a texture in screen space
 *    (gl_FragCoord/uResolution); here the "other image" is the current mood's palette sampled
 *    by world-space view direction, which looks the same through both eyes (screen space
 *    would differ per eye in XR). It is added as emission on top of the lit surface.
 *
 * Built on THREE.ShaderLib.standard with lights: true, so all three.js lights keep working.
 */

const R_MAJOR = 6.5, R_TUBE = 3.0;   // must match the torus geometry
/** The swell cap in geometry units (0.45 when the ring was 2x; 0.18 at 5x). */
const SWELL_MAX = RING_SWELL_MAX_M / RING_SCALE;

const VERT_PARS = `
uniform float uTime; uniform float uBass; uniform float uSub; uniform float uMid; uniform float uHigh; uniform float uKick;
uniform float uAmp; uniform float uFreq; uniform float uSpeed; uniform float uTwist; uniform float uDropAge;
uniform vec4 uRipples[6];   // x = u angle, y = v angle, z = birth (s, audio clock), w = strength
uniform float uR; uniform float uRt; uniform float uDispScale; uniform float uSwellMax;
varying vec3 vWorldPosA;
varying float vDisp;
const float TAU_ = 6.283185307;

vec3 torusPoint (float u, float v) { return vec3((uR + uRt * cos(v)) * cos(u), (uR + uRt * cos(v)) * sin(u), uRt * sin(v)); }
vec3 torusNormal (float u, float v) { return vec3(cos(v) * cos(u), cos(v) * sin(u), sin(v)); }
float angDist (float a, float b) { float d = abs(a - b); return min(d, TAU_ - d); }

// displacement along the normal (metres), as a function of the surface angles
float displaceAt (float u, float v) {
    float vt = v + uTwist * sin(u * 2.0 + uTime * 0.3);
    // large-scale swell: the sub-bass breathes the whole ring, the kick punches it
    float d = uSub * 0.22 + uKick * 0.12 * (0.5 + 0.5 * sin(u * 3.0));
    // the mood's waves: frequency/amplitude/speed follow the arrangement
    d += uAmp * (0.55 * sin(u * floor(uFreq * 3.0 + 0.5) + uTime * uSpeed)
               + 0.35 * sin(vt * 3.0 - uTime * uSpeed * 1.3 + u * 2.0) * (0.4 + uMid)
               + 0.15 * sin(u * 11.0 + vt * 5.0 + uTime * uSpeed * 2.0) * uHigh);
    // hand-drum ripples travelling over the surface from their impact points
    for (int i = 0; i < 6; i++) {
        vec4 r = uRipples[i];
        float age = uTime - r.z;
        if (r.z > 0.0 && age >= 0.0 && age < 1.6) {
            float dist = length(vec2(angDist(u, r.x) * (uR / uRt), angDist(v, r.y)));
            d += r.w * 0.22 * sin(dist * 6.0 - age * 9.0) * exp(-dist * 0.9) * (1.0 - age / 1.6);
        }
    }
    // the drop: one decisive change of shape, a wave running round the ring, then settling
    if (uDropAge < 4.0) {
        float k = uDropAge;
        d += 0.55 * sin(u * 6.0 - k * 7.0) * exp(-k * 1.2) + 0.25 * sin(v * 2.0 + k * 5.0) * exp(-k * 1.6);
    }
    // in geometry units; the torus is scaled RING_SCALE x (src/scenes/ring.js). uSwellMax caps the
    // world-space swell at RING_SWELL_MAX_M (0.9 m, as when the ring was 2x) whatever the scale,
    // which keeps the surface >= 1.6 m from the viewer; uDispScale keeps the same share of the cap.
    return clamp(d * uDispScale, -uSwellMax, uSwellMax);
}
`;

const VERT_NORMAL = `
    float tu = uv.x * TAU_, tv = uv.y * TAU_;
    vec3 n0 = torusNormal(tu, tv);
    float d0 = displaceAt(tu, tv);
    vec3 P0 = torusPoint(tu, tv) + n0 * d0;
    float e = 0.004;
    vec3 P1 = torusPoint(tu + e, tv) + torusNormal(tu + e, tv) * displaceAt(tu + e, tv);
    vec3 P2 = torusPoint(tu, tv + e) + torusNormal(tu, tv + e) * displaceAt(tu, tv + e);
    vec3 dispN = normalize(cross(P1 - P0, P2 - P0));
    if (dot(dispN, n0) < 0.0) dispN = -dispN;
    vec3 objectNormal = dispN;
    vDisp = d0;
    #ifdef USE_TANGENT
        vec3 objectTangent = vec3( tangent.xyz );
    #endif
`;

const FRAG_PARS = `
uniform vec3 uColA; uniform vec3 uColB; uniform vec3 uColC; uniform float uHue; uniform float uGlow;
uniform float uTime; uniform float uMid; uniform float uHigh; uniform float uKick;
varying vec3 vWorldPosA;
varying float vDisp;
vec3 hueRotA(vec3 c, float a) { const vec3 k = vec3(0.57735); float ca = cos(a); return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - ca); }
`;

const FRAG_EMISSIVE = `
    #include <emissivemap_fragment>
    {
        // portal colour: the mood's palette seen through the surface, by view direction
        vec3 vdir = normalize(vWorldPosA - cameraPosition);
        float g = vdir.y * 0.5 + 0.5;
        float az = atan(vdir.z, vdir.x);
        vec3 portal = mix(uColA, uColB, smoothstep(0.15, 0.95, g));
        float bands = 0.5 + 0.5 * sin(az * 9.0 + g * 14.0 - uTime * (0.6 + 1.5 * uMid));
        portal += uColC * pow(bands, 6.0) * (0.3 + 1.2 * uHigh);
        // crests glow with the displacement
        portal += uColB * clamp(vDisp * 1.5, 0.0, 1.0) * (0.4 + 0.6 * uKick);
        // a portal ring, not a lit wall: dark faces, glowing rims (the tube passes close to the
        // viewer, so broad bright faces would fill the view)
        float fres = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewPosition))), 3.0);
        // the tube passes within a few metres of the viewer: fade the glow up close
        float farEnough = smoothstep(2.0, 6.0, length(vViewPosition));
        totalEmissiveRadiance += hueRotA(portal, uHue) * uGlow * (0.02 + 0.5 * fres) * farEnough;
    }
`;

export function createArrangementTorus () {
    const base = THREE.ShaderLib.standard;
    const uniforms = THREE.UniformsUtils.merge([base.uniforms, {
        uTime: { value: 0 }, uBass: { value: 0 }, uSub: { value: 0 }, uMid: { value: 0 }, uHigh: { value: 0 }, uKick: { value: 0 },
        uAmp: { value: 0 }, uFreq: { value: 1 }, uSpeed: { value: 0.3 }, uTwist: { value: 0 }, uDropAge: { value: 99 },
        uRipples: { value: Array.from({ length: 6 }, () => new THREE.Vector4(0, 0, -1, 0)) },
        uR: { value: R_MAJOR }, uRt: { value: R_TUBE }, uDispScale: { value: 0.5 * SWELL_MAX / 0.45 }, uSwellMax: { value: SWELL_MAX },
        uColA: { value: new THREE.Color(0.05, 0.1, 0.2) }, uColB: { value: new THREE.Color(0.2, 0.8, 0.9) }, uColC: { value: new THREE.Color(0.6, 0.3, 0.9) },
        uHue: { value: 0 }, uGlow: { value: 0.3 },
    }]);
    uniforms.diffuse.value = new THREE.Color(0.035, 0.035, 0.045);
    uniforms.roughness.value = 0.55;
    uniforms.metalness.value = 0.5;

    const vertexShader = base.vertexShader
        .replace('#include <common>', '#include <common>\n' + VERT_PARS)
        .replace('#include <beginnormal_vertex>', VERT_NORMAL)
        .replace('#include <begin_vertex>', 'vec3 transformed = P0;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n    vWorldPosA = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    const fragmentShader = base.fragmentShader
        .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
        .replace('#include <emissivemap_fragment>', FRAG_EMISSIVE);

    const material = new THREE.ShaderMaterial({
        uniforms, vertexShader, fragmentShader,
        lights: true, fog: false,
        defines: { STANDARD: '' },
    });
    material.name = 'arrangementTorus';
    // fewer vertices than the default 300 x 300 (90k): 72 x 240 (17.5k), enough for the waves
    const geometry = new THREE.TorusGeometry(R_MAJOR, R_TUBE, 72, 240);
    return { material, geometry };
}
