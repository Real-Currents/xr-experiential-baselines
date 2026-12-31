import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader";

import loadManager from "../setup/setupLoadManager";
import { assetUrl } from "../config/assetBase";

import rotatingTorus from "../objects/rotatingTorus";

import defaultVertexShader from "../shaders/default/vertexShader.glsl";
import defaultFragmentShader from "../shaders/default/fragmentShader.glsl";

const gltfLoader = new GLTFLoader(loadManager);

const gloveGroup_01 = new THREE.Group();
const gloveGroup_02 = new THREE.Group();

/**
 * Uniforms for the portal-effect torus material, mirroring threejs-portal-effect/src/setup/setupScene.js.
 * `lights: true` on the ShaderMaterial is required once the scene has lights: the fragment shader
 * includes <lights_fragment_begin>, so three compiles `directionalLights[NUM_DIR_LIGHTS]` and only
 * wires the light uniform values when materialNeedsLights() is true (which for a ShaderMaterial
 * requires material.lights === true). Without it three dereferences an empty uniform array and
 * throws "Cannot read properties of undefined (reading 'direction')" on the first render.
 */
const torusUniforms = {
    ...THREE.ShaderLib.physical.uniforms,
    diffuse: { value: { r: 0.36, g: 0.51, b: 0.65 } },
    roughness: { value: 0.5 },
    amplitude: { value: 0.25 },
    frequency: { value: 0.5 },
    speed: { value: 0.3 },
    time: { value: 1.0 },
};

/**
 * Scene lighting. The glove GLBs use PBR MeshStandardMaterial with no unlit extension, so without
 * lights they render black. Lights are added to `scene` (not stationaryContent) so they stay put
 * when the stationary group is repositioned to track the viewer.
 *
 * Idempotent: `setupEnvironment` runs again on webglcontextrestored, which would otherwise add a
 * second set of lights and brighten the scene each time. Any lights left over from a previous
 * call are removed before the new ones are added.
 */
function setupSceneLights(scene) {

    // Remove lights from a previous setupScene() call so they do not stack.
    const existingLights = [];
    scene.traverse((node) => {
        if (node.isLight) existingLights.push(node);
    });
    for (const light of existingLights) {
        if (light.parent) light.parent.remove(light);
    }

    const hemisphereLight = new THREE.HemisphereLight(0xffffff, 0x444444, 0.6);
    scene.add(hemisphereLight);

    const directionalLight = new THREE.DirectionalLight(0xffffff, 0.9);
    directionalLight.position.set(-0.5, 10, -10);
    scene.add(directionalLight);

    const ambientLight = new THREE.AmbientLight(0xffffff, 0.3);
    scene.add(ambientLight);

    return { hemisphereLight, directionalLight, ambientLight };
}

/**
 * Gloves are held right at the camera, so they must not be clipped or culled:
 * - frustumCulled = false stops the bounding-volume cull when a hand overlaps the view
 * - clippingPlanes = null makes sure no clipping plane is applied to the glove material
 */
function prepareGloveForCamera (gltfScene) {

    gltfScene.traverse((node) => {

        if (!node.isMesh) return;

        node.frustumCulled = false;

        const material = node.material;
        if (!material) return;

        const materials = Array.isArray(material) ? material : [material];
        for (const mat of materials) {
            if (mat.clippingPlanes !== null && mat.clippingPlanes !== undefined) {
                mat.clippingPlanes = null;
                mat.needsUpdate = true;
            }
        }

    });

}

export default async function setupScene (
    scene,
    camera,
    controllers,
    player,
    stationaryContent,
    videoLayerManager,
    audioSync = null
) {

    // Stationary (orientation-only) content lives under stationaryContent in main.js; this subtree stays full 6DoF.
    // Future: reparent chosen nodes under the same group or duplicate the V-offset pattern for those objects.

    // Set player view
    player.add(camera);

    // Get rayspace from controller object and update position relative to plane (floor)
    if (controllers.hasOwnProperty("right") && controllers.right !== null) {

        const { gamepad, raySpace } = controllers.right;
    }

    // Load the glove model
    gltfLoader.load(assetUrl('assets/glove_01.glb'), (gltf) => {
        prepareGloveForCamera(gltf.scene);
        gloveGroup_01.add(gltf.scene);
    });

    // Load the glove model
    gltfLoader.load(assetUrl('assets/glove_02.glb'), (gltf) => {
        prepareGloveForCamera(gltf.scene);
        gloveGroup_02.add(gltf.scene);
    });

    // Scene lighting for the PBR glove materials (they render black without it)
    setupSceneLights(scene);

    const sceneGroup = new THREE.Group();

    let sceneX = 0.0;
    let sceneY = 0.0;
    let sceneZ = -5.0;

    scene.add(sceneGroup);

    sceneGroup.translateX(sceneX);
    sceneGroup.translateY(sceneY);
    sceneGroup.translateZ(sceneZ);

    // Portal-effect torus: replaces the rotating cube, using the same ShaderMaterial setup
    // as threejs-portal-effect/src/setup/setupScene.js.
    rotatingTorus.material = new THREE.ShaderMaterial({
        uniforms: torusUniforms,
        vertexShader: defaultVertexShader,
        fragmentShader: defaultFragmentShader,
        lights: true,
    });

    // Place objects
    rotatingTorus.position.copy(new THREE.Vector3(0.0, 0.5, -5.0));
    // 2x the geometry (ring 13 m, tube 6 m; John, 2026-12-31). The viewer sits 5 m from the
    // centre, so the nearest surface is 13 - 5 - 6 = 2 m away at any rotation (at 1x the viewer
    // was inside the tube at times), and every torus point is >= 7 m from the centre while the
    // VideoPlane lies within 5 m of it: the torus can no longer cover the video.
    rotatingTorus.scale.setScalar(2);
    rotatingTorus.name = "spawned-torus-" + Date.now();
    stationaryContent.add(rotatingTorus);

    return function updateScene (currentSession, delta, time, sceneDataIn, sceneDataOut) {

        const data_out = {
            events: []
        };

        if (controllers.hasOwnProperty("left") && controllers.left !== null) {

            const gamepad_01 = controllers.left.gamepad,
                raySpace_01 = controllers.left.raySpace;

            // Attach the glove to the left controller
            if (!raySpace_01.children.includes(gloveGroup_01)) {
                // Hide the default controller model
                controllers.left.mesh.visible = false;
                raySpace_01.add(gloveGroup_01);
            }
        }

        if (controllers.hasOwnProperty("right") && controllers.right !== null) {

            const gamepad_02 = controllers.right.gamepad,
                raySpace_02 = controllers.right.raySpace;

            // Attach the glove to the right controller
            if (!raySpace_02.children.includes(gloveGroup_02)) {
                // Hide the default controller model
                controllers.right.mesh.visible = false;
                raySpace_02.add(gloveGroup_02);
            }
        }

        if (Array.isArray(sceneDataIn) && sceneDataIn.length > 0) {
            for (const event of sceneDataIn) {
                if (event.action === "start_video") {
                    videoLayerManager.video.play();
                    if (audioSync) audioSync.play();
                } else if (event.action === "toggle_grid") {
                    if (stationaryContent.gridMeshes) {
                        Object.values(stationaryContent.gridMeshes).forEach(mesh => {
                            mesh.visible = !mesh.visible;
                        });
                    }
                }
            }
        }

        if (typeof sceneDataOut === "function") {
            sceneDataOut(data_out);
        }

        // Dynamic object spawn pattern for stationaryContent
        // 1. Spawn via command: check sceneDataIn.action or controller state, create geometry+material,
        //    set mesh.name, then stationaryContent.add(mesh).
        // 2. Track in a local Map inside setupScene: const dynamicObjects = new Map(); // name -> Object3D
        // 3. Update/animate/remove each frame: dynamicObjects.forEach((mesh) => { ... })
        // 4. Preserve existing children: never set stationaryContent.visible = false globally.
        //    Target specific children only (by name, userData, or via stationaryContent.gridMeshes).

        rotatingTorus.rotX(0.01);
        rotatingTorus.rotY(0.01);
    }
}
