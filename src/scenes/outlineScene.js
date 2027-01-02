import * as THREE from 'three';
import rimSource from './shaders/torus-rim-feedback.shadertoy?raw';
import { createPass, createTarget, runPass, compilePass, splitTabs } from './shadertoyPass.js';
import { RING_SCALE } from './ring.js';

/**
 * "outline": the rim + feedback torus (public/milk/torus-rim-feedback.glsl) on a 180-degree
 * half-sphere at infinity (the same DOME projection as the player's XR mode), fixed in the room
 * facing the starting direction, black transparent (alpha = brightness, premultiplied), so the
 * world or passthrough shows behind it. Buffer A (the rim points) and Buffer B (lines plus
 * feedback) run offscreen each frame it is shown; the dome samples Buffer B per pixel.
 * Colour: the mood's accent, through a uniform (the .glsl file keeps its own literal colour).
 * Blends: its weight scales its alpha and colour.
 */
export const OUTLINE_DOME_PX = 1024;          // the dome image, 180 x 180 degrees (a starting point)
const DOME_RADIUS = 50;                        // inside the world's sky (60), centred on the viewer

const LINE_LITERAL = 'vec3(0.0, 0.8, 0.9)*line';
/**
 * The .glsl file draws the ring at 2x, seen from a viewer 5 m from its centre and 0.5 m below
 * it: in geometry units the camera is at (0, -0.25, 2.5), and points go back to metres by x2.
 * Replaced at load time with RING_SCALE (src/scenes/ring.js), so the outline matches the mesh ring.
 */
const CAMERA_LITERAL = 'float wy = -0.25, wz = 2.5;';
const TO_METRES_LITERAL = 'tx = 2.0*tx; ty = 2.0*ty + 0.5; tz = 2.0*tz - 5.0;';
const f = (x) => x.toFixed(6);
function rescale (src) {
    if (!src.includes(CAMERA_LITERAL) || !src.includes(TO_METRES_LITERAL)) {
        console.warn('[scenes] outline: placement literals not found; the outline may not match the mesh ring');
        return src;
    }
    return src.replace(CAMERA_LITERAL, `float wy = ${f(-0.5 / RING_SCALE)}, wz = ${f(5 / RING_SCALE)};`)
        .replace(TO_METRES_LITERAL, `tx = ${f(RING_SCALE)}*tx; ty = ${f(RING_SCALE)}*ty + 0.5; tz = ${f(RING_SCALE)}*tz - 5.0;`);
}

const DOME_VERT = `out vec3 vDir;
void main () { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const DOME_FRAG = `uniform sampler2D uDome; uniform float uWeight; in vec3 vDir;
out highp vec4 fragOut;
void main () {
    vec3 d = normalize(vDir);
    float lon = atan(d.x, -d.z), lat = asin(clamp(d.y, -1.0, 1.0));
    if (abs(lon) > 1.5708) discard;
    vec3 c = pow(texture(uDome, vec2(lon, lat) / 3.14159265 + 0.5).xyz, vec3(0.625));
    fragOut = vec4(c, max(c.r, max(c.g, c.b))) * uWeight;
}`;

export default function createOutlineScene ({ renderer, camera, parent, audioTexture }) {
    const tabs = splitTabs(rimSource);
    tabs.Common = rescale(tabs.Common);
    let bSrc = tabs.Common + tabs['Buffer B'];
    if (bSrc.includes(LINE_LITERAL)) bSrc = 'uniform vec3 uLineColor;\n' + bSrc.replace(LINE_LITERAL, 'uLineColor*line');
    else console.warn('[scenes] outline: line colour literal not found; the mood cannot colour it');
    const passA = createPass('#define DOME\n' + tabs.Common + tabs['Buffer A']);
    const passB = createPass(bSrc);
    if (passB.material.uniforms.uLineColor === undefined) passB.material.uniforms.uLineColor = { value: new THREE.Color(0, 0.8, 0.9) };
    const targetA = createTarget(128, 20);                       // Buffer A only writes 128 x 20 texels
    let targetB = createTarget(OUTLINE_DOME_PX, OUTLINE_DOME_PX), targetPrev = createTarget(OUTLINE_DOME_PX, OUTLINE_DOME_PX);
    let frame = 0;

    const domeMat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: DOME_VERT, fragmentShader: DOME_FRAG,
        uniforms: { uDome: { value: targetB.texture }, uWeight: { value: 1 } },
        side: THREE.BackSide, transparent: true, depthWrite: false, depthTest: true, fog: false,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
        premultipliedAlpha: true,
    });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(DOME_RADIUS, 64, 32), domeMat);
    dome.renderOrder = 10; dome.frustumCulled = false; dome.name = 'outlineDome';
    const group = new THREE.Group();
    group.name = 'scene:outline';
    group.add(dome);
    group.visible = false;
    parent.add(group);
    const _p = new THREE.Vector3();

    function setU (m, res, t, dt) {
        const u = m.uniforms;
        u.iResolution.value.set(res[0], res[1], 1); u.iTime.value = t; u.iTimeDelta.value = dt; u.iFrame.value = frame;
    }

    return {
        name: 'outline',
        group,
        usesRing: false,
        blends: true,
        prepare () { compilePass(renderer, passA); compilePass(renderer, passB); },
        update (t, dt, inputs, weight) {
            // the dome is centred on the viewer (at infinity: it never comes closer)
            camera.getWorldPosition(_p); parent.worldToLocal(_p); dome.position.copy(_p);
            const a = passA.material.uniforms, b = passB.material.uniforms;
            setU(passA.material, [128, 20], t, dt); a.iChannel0.value = audioTexture.texture;
            runPass(renderer, passA, targetA);
            setU(passB.material, [OUTLINE_DOME_PX, OUTLINE_DOME_PX], t, dt);
            b.iChannel0.value = targetA.texture; b.iChannel1.value = targetPrev.texture;
            if (inputs.mood) b.uLineColor.value.setRGB(inputs.mood.accent[0], inputs.mood.accent[1], inputs.mood.accent[2]);
            runPass(renderer, passB, targetB);
            domeMat.uniforms.uDome.value = targetB.texture;
            [targetB, targetPrev] = [targetPrev, targetB];
            frame++;
        },
        setWeight (w) {
            if (w > 0 && !group.visible) frame = 0;   // shown again: start the feedback clean, no stale trails
            group.visible = w > 0;
            domeMat.uniforms.uWeight.value = w;
        },
        dispose () {
            parent.remove(group);
            dome.geometry.dispose(); domeMat.dispose();
            passA.dispose(); passB.dispose(); targetA.dispose(); targetB.dispose(); targetPrev.dispose();
        },
    };
}
