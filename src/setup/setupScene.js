import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader";

import loadManager from "../setup/setupLoadManager";
import { assetUrl } from "../config/assetBase";

import rotatingTorus from "../objects/rotatingTorus";
import { registerScene, sceneFactories } from "../scenes/index.js";
import createSolidScene from "../scenes/solidScene.js";
import { RING_SCALE, spinRing } from "../scenes/ring.js";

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

    // Remove the stage lights from a previous setupScene() call so they do not stack. Only the
    // stage's own (tagged) lights: scenes bring and free their own lights (see src/scenes/).
    const existingLights = [];
    scene.traverse((node) => {
        if (node.isLight && node.userData.stageLight) existingLights.push(node);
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

    for (const l of [hemisphereLight, directionalLight, ambientLight]) { l.userData.stageLight = true; l.userData.baseIntensity = l.intensity; }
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

/**
 * Each glove's roll around its forearm (the axis of the straight wrist and forearm), in degrees
 * (John, 2027-01-01). The axis points from the wrist to the fingertips (the glove's mesh -Z,
 * forward along the controller), and the angle follows the right-hand rule around it, so as the
 * wearer sees it: -45 on the left glove turns it counter-clockwise, +45 on the right clockwise,
 * both toward thumbs-up. It pivots on the glove's own centre line, so the hand does not swing.
 */
const GLOVE_ROLL_DEG = { glove_01: -45, glove_02: 45 };

/** Wraps a loaded glove in a group that rolls it around its forearm axis. */
function rollAboutForearm (gltfScene, degrees) {
    let mesh = null;
    gltfScene.traverse((node) => { if (!mesh && node.isMesh) mesh = node; });
    const roll = new THREE.Group();
    roll.name = "gloveRoll";
    if (!mesh) { roll.add(gltfScene); return roll; }
    gltfScene.updateMatrixWorld(true);
    mesh.geometry.computeBoundingBox();
    const centre = mesh.geometry.boundingBox.getCenter(new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
    const axis = new THREE.Vector3(0, 0, -1).transformDirection(mesh.matrixWorld); // wrist -> fingertips
    roll.position.copy(centre);
    roll.quaternion.setFromAxisAngle(axis, THREE.MathUtils.degToRad(degrees));
    gltfScene.position.sub(centre);
    roll.add(gltfScene);
    return roll;
}

export default async function setupScene (
    scene,
    camera,
    controllers,
    player,
    stationaryContent,
    videoLayerManager,
    audioSync = null,
    sceneDirector = null
) {

    // The stage is set up here once, whatever is showing: camera and player, gloves, the stage
    // lights, controllers, the start_video / toggle_grid events. What is showing is a weighted
    // set of scenes (src/scenes/), run by sceneDirector; with nothing else registered it is
    // today's scene, "solid": the shared ring.
    if (!sceneFactories().has('solid')) registerScene('solid', createSolidScene);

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
        gloveGroup_01.add(rollAboutForearm(gltf.scene, GLOVE_ROLL_DEG.glove_01));
    });

    // Load the glove model
    gltfLoader.load(assetUrl('assets/glove_02.glb'), (gltf) => {
        prepareGloveForCamera(gltf.scene);
        gloveGroup_02.add(rollAboutForearm(gltf.scene, GLOVE_ROLL_DEG.glove_02));
    });

    // Scene lighting for the PBR glove materials (they render black without it): the stage lights
    const stageLights = setupSceneLights(scene);
    if (sceneDirector) sceneDirector.setStageLights(Object.values(stageLights));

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
    // RING_SCALE x the geometry (src/scenes/ring.js: 5, a hole 35 m across; John, 2027-01-01;
    // it was 2 on 2026-12-31). The viewer sits 5 m from the centre (up to 15 m with the grid's
    // offset), and the inner surface is >= 16.6 m from it, so >= 1.6 m from the viewer.
    rotatingTorus.scale.setScalar(RING_SCALE);
    rotatingTorus.name = "spawned-torus-" + Date.now();
    stationaryContent.add(rotatingTorus);
    if (sceneDirector) sceneDirector.prepareAll();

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

        // the scenes (weighted set) and the shared ring, turned by the audio time
        if (sceneDirector) sceneDirector.update(delta);
        else spinRing(time);
    }
}
