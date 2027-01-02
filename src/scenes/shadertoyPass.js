import * as THREE from 'three';

/**
 * Offscreen Shadertoy-style passes (a Buffer tab drawn into a render target), for scenes built
 * from the torus .glsl files. One full-screen triangle, a RawShaderMaterial with Shadertoy's
 * uniforms (iResolution, iTime, iTimeDelta, iFrame, iChannel0/1) around the tab's mainImage().
 */
const HEADER = `precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec3 iResolution;
uniform float iTime;
uniform float iTimeDelta;
uniform int iFrame;
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
`;
const FOOTER = `
out vec4 shadertoyOut;
void main () { vec4 c = vec4(0.0); mainImage(c, gl_FragCoord.xy); shadertoyOut = c; }
`;
const VERT = `in vec3 position;
void main () { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export function createPass (fragmentBody) {
    const material = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VERT,
        fragmentShader: HEADER + fragmentBody + FOOTER,
        uniforms: {
            iResolution: { value: new THREE.Vector3(1, 1, 1) }, iTime: { value: 0 }, iTimeDelta: { value: 0 },
            iFrame: { value: 0 }, iChannel0: { value: null }, iChannel1: { value: null },
        },
        depthTest: false, depthWrite: false,
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(mesh);
    return { material, scene, dispose () { material.dispose(); geometry.dispose(); } };
}

const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

export function createTarget (w, h) {
    return new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
    });
}

/**
 * Draw a pass into a target. Inside an XR frame the renderer would otherwise render the XR
 * camera's views, so XR is switched off for this offscreen draw and restored after.
 */
export function runPass (renderer, pass, target) {
    const xr = renderer.xr.enabled, prev = renderer.getRenderTarget();
    renderer.xr.enabled = false;
    renderer.setRenderTarget(target);
    renderer.render(pass.scene, orthoCam);
    renderer.setRenderTarget(prev);
    renderer.xr.enabled = xr;
}

/** Compile a pass's program now (so the first frame that needs it does not stall). */
export function compilePass (renderer, pass) { renderer.compile(pass.scene, orthoCam); }

/** Split a multi-tab Shadertoy file (//==== TAB: Name ====) into { Name: source }. */
export function splitTabs (src) {
    const tabs = {};
    src.split(/^\/\/==== TAB: /m).slice(1).forEach(s => { tabs[s.slice(0, s.indexOf(' ===='))] = s.slice(s.indexOf('\n') + 1); });
    return tabs;
}
