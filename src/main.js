import * as THREE from 'three';

import { XRDevice, metaQuest3 } from 'iwer';
import { DevUI } from '@iwer/devui';
import { GamepadWrapper, XR_BUTTONS } from 'gamepad-wrapper';
import { OrbitControls } from 'three/addons/controls/OrbitControls';
import { XRControllerModelFactory } from "three/addons/webxr/XRControllerModelFactory";

import { HTMLMesh } from "three/addons/interactive/HTMLMesh";
import Stats from "three/addons/libs/stats.module";

import loadManager from "./setup/setupLoadManager";
import setupScene from "./setup/setupScene";
import SceneDirector from "./scenes/SceneDirector.js";
import { spinRing } from "./scenes/ring.js";
import setupPortalClippingPlanes from "./setup/setupPortalClippingPlanes";
import setupVideoLayerManager from "./setup/setupVideoLayerManager";
import setupGridEnvironment from "./setup/setupGridEnvironment";
import setupAudioSync from "./setup/setupAudioSync";
import selectVideoSource from "./setup/selectVideoSource";
import setupVideoBufferPipeline, { isBufferPipelineRequested } from "./pipeline/setupVideoBufferPipeline";
import createSubtitlePanel from "./ui/SubtitlePanel";
import createVideoDelaySlider from "./ui/VideoDelaySlider";
import createSourceModeSelector from "./ui/SourceModeSelector";
import XRGuiPointer from "./ui/XRGuiPointer";
import { isLiveMode, onSourceModeChange } from "./config/sourceMode";
import { rayHitsVideoPlane, togglePlayback } from "./ui/videoPlaneToggle";
import { checkControllerAction } from "./controllers";
import {
    getViewerMidpoint,
    updateStationaryGroup,
    updateVideoQuadLayerPosition,
    isStationaryGridEnabled
} from "./xr/stationaryView";
import { World } from "./ecs/World";
import { GridTransform } from "./ecs/components/GridTransform";
import { VideoLayerTransform } from "./ecs/components/VideoLayerTransform";
import { GridMovementSystem } from "./ecs/systems/GridMovementSystem";
import { VideoLayerMovementSystem } from "./ecs/systems/VideoLayerMovementSystem";
import rotatingTorus from "./objects/rotatingTorus";

let currentSession = null;
let initXRLayers = true;
let waiting_for_confirmation = false;

/** Persisted across animation frames (must not be redeclared inside render). */
let xrLayerQuadVideo = null;

/**
 * Last video layer offset Z reported to the subtitle panel and console (null = not yet reported).
 * Persisted across animation frames so we only update the text when the value actually changes.
 */
let lastVideoOffsetZ = null;

/** Minimum change in Z (meters) before the subtitle panel and console are updated. */
const VIDEO_OFFSET_REPORT_EPSILON = 1e-4;

/**
 * Minimum interval (ms) between console reports of the video layer position. The offset
 * changes every frame while the thumbstick is held, so without this the log floods.
 */
const VIDEO_OFFSET_LOG_INTERVAL_MS = 250;

/** Timestamp of the last console report of the video layer position. */
let lastVideoOffsetLogTime = 0;

/** Same as lastVideoOffsetZ, for the scene grid's offset (GridTransform). */
let lastGridOffsetZ = null;
let lastGridOffsetLogTime = 0;

/**
 * Position readouts shown in the subtitle panel, one line each once that value has changed:
 * the scene grid's line above the video layer's.
 */
let gridZLine = null;
let videoZLine = null;

setTimeout(function init () {

    console.log("Initiate WebXR Layers scene (passthrough-first: immersive-ar + optional layers).");

    let camera, controls, renderer, player, video, videoLayerManager, subtitlePanel, audioSync;
    /** ?debug=1: the panels stay visible when the Y button hides the grid. */
    const DEBUG_MODE = new URLSearchParams(window.location.search).get('debug') === '1';
    /** Set once the arrangement world is loaded; startLive() turns the microphone on. */
    let arrangementApi = null;
    /** The weighted set of scenes (src/scenes/SceneDirector.js); created in setupEnvironment. */
    let sceneDirector = null;

    const body = document.body;

    const container = document.createElement('div');

    body.appendChild(container);

    const clock = new THREE.Clock();

    const canvas = window.document.createElement('canvas');

    const previewWindow = {
        width: window.innerWidth, // / 2, // 640,
        height: window.innerHeight + 10, // 480,
    };
    container.style = `display: block; background-color: #000; max-width: ${previewWindow.width}px; max-height: ${previewWindow.height}px; overflow: hidden;`;

    // alpha: true + transparent clear so immersive-ar passthrough shows behind the scene
    renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true });
    renderer.setPixelRatio( window.devicePixelRatio );
    renderer.setSize( previewWindow.width, previewWindow.height);
    renderer.setClearColor( 0x000000, 0 );
    // renderer.setSize( previewWindow.innerWidth, previewWindow.innerHeight );
    // These are deprecated but still work
    // renderer.outputEncoding = THREE.sRGBEncoding;
    // renderer.outputEncoding = THREE.LinearEncoding;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.xr.enabled = true;
    // Align with XRQuadLayer space (local-floor) for consistent viewer midpoint V
    renderer.xr.setReferenceSpaceType('local-floor');

    container.appendChild( renderer.domElement );

    // Near plane 0.01: gloves sit within ~0.2m of the head and are clipped by a 1m near plane.
    // three's WebXRManager.updateCamera copies camera.near onto the XR eye cameras, so this
    // value governs clipping in immersive sessions too. Far stays at 2000.
    camera = new THREE.PerspectiveCamera( 70, previewWindow.width / previewWindow.height, 0.01, 2000 );
    camera.layers.enable( 1 ); // render left view when no stereo available
    camera.position.set(0.0, 0.0, 0.0);

    window.addEventListener('resize', function () {

        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();

        renderer.setSize( window.innerWidth, window.innerHeight );

    }, false);

    controls = new OrbitControls(camera, container);
    controls.target.set(0, 0.0, -0.5);
    // controls.update();

    player = new THREE.Group();

    const scene = new THREE.Scene();
    /** Grid + WebGL stereo video only; position = viewer translation V each frame when stationary mode is on. */
    const stationaryContent = new THREE.Group();
    stationaryContent.edit = true;
    scene.add(stationaryContent);

    const stationaryGridEnabled = isStationaryGridEnabled();

    const controllerModelFactory = new XRControllerModelFactory();
    const controllers = {
        left: null,
        right: null,
    };

    for (let i = 0; i < 2; i++) {
        const raySpace = renderer.xr.getController(i);
        const gripSpace = renderer.xr.getControllerGrip(i);
        const mesh = controllerModelFactory.createControllerModel(gripSpace);

        gripSpace.add(mesh);

        gripSpace.addEventListener('connected', (e) => {

            raySpace.visible = true;
            gripSpace.visible = true;
            const handedness = e.data.handedness;
            controllers[handedness] = {
                gamepad: new GamepadWrapper(e.data.gamepad),
                raySpace,
                gripSpace,
                mesh
            };
        });

        gripSpace.addEventListener('disconnected', (e) => {
            raySpace.visible = false;
            gripSpace.visible = false;
            // const handedness = e.data.handedness;
            // controllers[handedness] = null;
            for (const h in controllers) {
                if (controllers[h] !== null) controllers[h] = null;
            }
        });

        player.add(raySpace, gripSpace);
        // raySpace.visible = false;
        // gripSpace.visible = false;
    }

    // Setup Stats
    const stats = new Stats();
    stats.showPanel(0);
    stats.dom.style.maxWidth = "64px";
    stats.dom.style.minWidth = "60px";
    stats.dom.style.backgroundColor = "black";
    document.body.appendChild(stats.dom);

    const statsMesh = new HTMLMesh( stats.dom );
    // statsMesh.position.x = -1.5;
    // statsMesh.position.y = 0.5;
    // statsMesh.position.z = -2.0;
    statsMesh.position.set(-1.5, 0.5, -2.0);
    /** Restored on XR session end; 2D / first paint keeps the authored position above. */
    const statsMeshPosition2D = statsMesh.position.clone();
    /** Added to `statsMesh.position.y` only while immersive (Enter XR). Tune on headset. */
    const STATS_MESH_Y_OFFSET_IMMERSIVE = 1.5;

    statsMesh.rotation.y = Math.PI / 4;
    statsMesh.scale.setScalar(4);
    statsMesh.material.colorWrite = true;
    statsMesh.material.transparent = false;

    // video

    const videoWidth = 2064;
    const videoHeight = 2208;
    const videoReducer = 0.090579710;

    video = document.getElementById( 'video' );

    // Hidden unmuted copy of the same media, used only for audio. The visual video stays
    // muted so it never produces sound of its own.
    const audioElement = document.getElementById( 'audio' );
    // Headsets play the full AV1 file; desktop browsers get a lighter encode (see selectVideoSource).
    // #audio is not passed: it always plays the audio-only file from index.html.
    // `?pipeline=buffer`: our own compressed-frame buffer drives the picture instead (set up
    // below, once the video plane exists). Without it, nothing here changes.
    const useBufferPipeline = isBufferPipelineRequested();
    if (!useBufferPipeline) {
        selectVideoSource([video]);
        audioSync = setupAudioSync(video, audioElement);
    }

    // `?start=<seconds>`: a TESTING AID for the recording (file only; a live WebRTC stream cannot
    // start anywhere but now). It only moves the soundtrack's position once, before anything
    // plays; the sound is the clock, so setupAudioSync's start-up alignment puts the picture at
    // (start - video delay) as usual, and the cue track resyncs to the new time. Ignored with
    // ?pipeline=buffer, whose file source reads the video from its beginning.
    const startAtSeconds = Number(new URLSearchParams(window.location.search).get('start'));
    if (!useBufferPipeline && Number.isFinite(startAtSeconds) && startAtSeconds > 0) {
        const applyStart = () => {
            audioElement.currentTime = startAtSeconds;
            // the paused preview frame: where the picture will be when playback starts
            video.currentTime = Math.max(0, startAtSeconds - (audioSync ? audioSync.offsetMs : 0) / 1000);
            console.log(`[start] recording positioned at ${startAtSeconds} s (picture at start - video delay)`);
        };
        if (audioElement.readyState >= 1) applyStart();
        else audioElement.addEventListener('loadedmetadata', applyStart, { once: true });
    }

    // document.body.appendChild(video);
    // video.loop = true;
    // video.src = assetUrl('assets/videos/Lake_Champlain.webm');  // via src/config/assetBase.js
    // video.src = assetUrl('assets/videos/Lake_Champlain.mp4');
    // video.width = previewWindow.width;
    // video.height = previewWindow.height;
    // video.play();

    // Clicking the VideoPlane toggles playback: start (or restart) when paused, pause when
    // playing. A click anywhere else only starts playback, as before. A click that ends an
    // OrbitControls drag is ignored, so rotating the view never pauses the video.
    const CLICK_MAX_TRAVEL_PX = 5;
    const videoPlaneRaycaster = new THREE.Raycaster();
    const videoPlanePointer = new THREE.Vector2();
    let pointerDownAt = null;

    container.addEventListener( 'pointerdown', function (event) {
        pointerDownAt = { x: event.clientX, y: event.clientY };
    });

    function clickHitsVideoPlane (event) {
        if (!videoLayerManager || !camera || !renderer) return false;
        const rect = renderer.domElement.getBoundingClientRect();
        videoPlanePointer.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1
        );
        videoPlaneRaycaster.setFromCamera(videoPlanePointer, camera);
        return rayHitsVideoPlane(videoPlaneRaycaster.ray, {
            webGLVideo: videoLayerManager.webGLVideo,
            quadLayer: xrLayerQuadVideo,
        });
    }

    function startPlayback () {
        if (!useBufferPipeline) video.play();
        audioSync.play();
    }

    container.addEventListener( 'click', function (event) {
        const down = pointerDownAt;
        pointerDownAt = null;
        if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_MAX_TRAVEL_PX) return;

        // Live input: no recording to start or pause. The play triangle over the hole-punch
        // quad starts the visualizer from the microphone without entering XR.
        if (isLiveMode()) {
            if (arrangementApi && camera && renderer) {
                const rect = renderer.domElement.getBoundingClientRect();
                videoPlanePointer.set(
                    ((event.clientX - rect.left) / rect.width) * 2 - 1,
                    -((event.clientY - rect.top) / rect.height) * 2 + 1
                );
                videoPlaneRaycaster.setFromCamera(videoPlanePointer, camera);
                if (arrangementApi.hitPlayButton(videoPlaneRaycaster.ray)) arrangementApi.startLive();
            }
            return;
        }

        if (clickHitsVideoPlane(event)) togglePlayback(audioSync, startPlayback);
        else startPlayback();
    });

    // 6th arg `videoCenterY`: WebGL stereo mesh vertical offset (see 4efab14 "Vertically recenter video mesh layer").
    // XRQuadLayer Y uses VIDEO_QUAD_LAYER_Y_OFFSET_METERS in setupVideoLayerManager (separate from mesh).
    videoLayerManager = setupVideoLayerManager(video, 2064, 2208, 0.090579710);

    if (useBufferPipeline) {
        audioSync = setupVideoBufferPipeline({
            video,
            audioElement,
            webGLVideoGroup: videoLayerManager.webGLVideo,
        });
    }

    container.append(loadManager.div);

    async function setupEnvironment (renderer, scene, videoLayerManager) {

        scene.add(player);

        scene.add(statsMesh);

        currentSession = null;

        videoLayerManager.initVideoLayer(false, renderer, scene, currentSession, null, stationaryContent);

        // Grid environment: dark void with cyan Euclidean grid (under stationaryContent with video mesh)
        const gridResult = setupGridEnvironment(scene, stationaryContent);

        // ECS world for persistent spatial state — lightweight, no framework migration needed
        const world = new World();

        const gridEntity = world.createEntity('stationaryGrid');
        world.addComponent(gridEntity, GridTransform.type, GridTransform.create({
            ...gridResult.initialState,
            // maxOffset: 10.0
        }));
        world.registerSystem(new GridMovementSystem(controllers, stationaryContent));

        const videoEntity = world.createEntity('videoLayer');
        world.addComponent(videoEntity, VideoLayerTransform.type, VideoLayerTransform.create());
        world.registerSystem(new VideoLayerMovementSystem(controllers, stationaryContent));

        // What is showing: a weighted set of scenes (src/scenes/), one director per page. On a
        // restored WebGL context setupEnvironment runs again: the old scenes are freed first.
        if (sceneDirector) sceneDirector.dispose();
        sceneDirector = new SceneDirector({ renderer, camera, scene, parent: stationaryContent, getTime: () => audioElement.currentTime, ring: { object: rotatingTorus, spin: spinRing } });
        const updateScene = await setupScene(scene, camera, controllers, player, stationaryContent, videoLayerManager, audioSync, sceneDirector);

        // The world visualizes the music's arrangement (src/arrangement/). On by default;
        // ?world=baseline (or any value other than "arrangement") skips loading it.
        let arrangement = null;
        const worldParam = new URLSearchParams(window.location.search).get('world');
        if (worldParam === null || worldParam === 'arrangement') {
            const { default: setupArrangementWorld } = await import('./arrangement/index.js');
            arrangement = arrangementApi = setupArrangementWorld({
                scene,
                parent: stationaryContent,
                renderer,
                audioElement,
                videoLayerManager,
                getQuadLayer: () => xrLayerQuadVideo,
                quadSize: { w: 2064 * 0.00090579710, h: 2208 * 0.00090579710 },
                torus: rotatingTorus,
                director: sceneDirector,
            });
        }

        // Subtitle panel: head-locked with smooth-follow physics
        subtitlePanel = createSubtitlePanel("Welcome...");
        subtitlePanel.initSubtitleLayer(scene);

        // Sound source selector ("Live input" / "Playback recording") below the text, then the
        // "Video delay" slider (0-1500 ms).
        const sourceSelector = createSourceModeSelector(renderer, camera, container);
        subtitlePanel.addWidget(sourceSelector.group, sourceSelector.width, sourceSelector.height);
        const videoDelaySlider = createVideoDelaySlider(audioSync, renderer, camera, container);
        subtitlePanel.addWidget(videoDelaySlider.group, videoDelaySlider.width, videoDelaySlider.height);

        // XR controllers point at and operate the panel's widgets (ray + cursor + trigger).
        const guiPointer = new XRGuiPointer(renderer, scene);
        guiPointer.add(sourceSelector.mesh);
        guiPointer.add(videoDelaySlider.mesh);
        // ?debug=1: read-only handle for testing the pointer (e.g. aiming an emulated controller)
        if (new URLSearchParams(window.location.search).get('debug') === '1') {
            window.__xrGui = { pointer: guiPointer, selector: sourceSelector.mesh, slider: videoDelaySlider.mesh };
            // the grid / video offsets, the ring and the panels the Y button hides
            window.__layout = {
                grid: () => world.getComponent('stationaryGrid', 'GridTransform'),
                video: () => world.getComponent('videoLayer', 'VideoLayerTransform'),
                ring: rotatingTorus, stats: statsMesh, panel: subtitlePanel.group, stationary: stationaryContent,
            };
        }

        /**
         * Apply the sound source mode. Live: every video plane hidden (WebGL plane and XR quad
         * layer; the hole-punch quad stays), the recording paused, the microphone on once in XR.
         * Playback: video shown as before; in XR the quad layer is (re)created by the render
         * loop and the recording starts.
         */
        function applySourceMode () {
            const live = isLiveMode();
            if (videoLayerManager.webGLVideo) videoLayerManager.webGLVideo.visible = !live;
            if (live) {
                if (audioSync && !audioSync.paused) audioSync.pause();
                if (!useBufferPipeline && !video.paused) video.pause();
                if (currentSession && xrLayerQuadVideo) {
                    const layers = (currentSession.renderState.layers || []).filter(l => l !== xrLayerQuadVideo);
                    currentSession.updateRenderState({ layers });
                    xrLayerQuadVideo = null;
                    delete currentSession.hasMediaLayer;
                }
                if (currentSession && arrangementApi) arrangementApi.startLive();
            } else if (currentSession) {
                startPlayback();
            }
        }
        applySourceMode();
        onSourceModeChange(applySourceMode);


        renderer.setAnimationLoop(function render (t, frame ) {

            const data = [];
            const delta = clock.getDelta();
            const time = clock.getElapsedTime();

            const xr = renderer.xr;
            const gl = renderer.getContext();

            // Three.js r170+ automatically inherits and enforces layer masks from the
            // main camera to the XR cameras, and there's no way to override it after the
            // fact because it happens in the WebXRManager's internal update cycle.
            // Change the main camera's layers based on whether an immersive session is active
            if (!xr.isPresenting) {
                // Desktop / pre-XR: enable layer 1 for 2D stereo video preview
                camera.layers.mask = 3; // 0b011 = layers 0 and 1
            } else {
                // immersive-ar / immersive-vr: layer 0 only on main camera; per-eye layers handled by WebXRManager
                camera.layers.mask = 1; // 0b001 = layer 0 only
            }

            // ... instead of trying to fix the XR cameras directly, which get overwritten (i.e., like so...)
            if (currentSession && xr.isPresenting) {

                const xrCamera = xr.getCamera(camera); // gets XR camera array

                if (xrCamera.cameras.length > 1) {

                    /*!
                     * The mask property is a number where each bit represents whether that layer is enabled:
                     * camera.layers.mask = 1;  // Only layer 0 enabled (binary: 0001)
                     * camera.layers.mask = 2;  // Only layer 1 enabled (binary: 0010)
                     * camera.layers.mask = 3;  // Layers 0 and 1 enabled (binary: 0011)
                     * camera.layers.mask = 5;  // Layers 0 and 2 enabled (binary: 0101)
                     * camera.layers.mask = 7;  // Layers 0, 1, and 2 enabled (binary: 0111)
                     */

                    // Left eye: only layer 1
                    xrCamera.cameras[0].layers.mask = 3;  // 0b0011 = layers 0 and 1

                    // Right eye: only layer 2
                    xrCamera.cameras[1].layers.mask = 5;  // 0b0101 = layers 0 and 2
                }

                // console.log("cameras:", [
                //     ...xrCamera.cameras
                // ]);
            }
            // This is actually a pretty significant API change that wasn't well-documented in the migration guide.
            // The old pattern (manually configuring XR camera layers) was replaced with an automatic inheritance system.


            waiting_for_confirmation = checkControllerAction(controllers, data, currentSession, waiting_for_confirmation);

            if (Array.isArray(data) && data.length > 0) {
                for (const event of data) {
                    if (event.action === "toggle_grid") {
                        // The Y button: the grid (scene grid edit mode), and with it the FPS panel
                        // and the subtitle / widget panel. Press Y again to bring them all back.
                        // With ?debug=1 only the grid goes: the panels and the debug readout stay.
                        // XRGuiPointer ignores widgets whose panel is hidden.
                        const gt = world.getComponent('stationaryGrid', 'GridTransform');
                        if (gt) {
                            gt.showGrid = !gt.showGrid;
                            stationaryContent.edit = gt.showGrid;
                            const panels = gt.showGrid || DEBUG_MODE;
                            statsMesh.visible = panels;
                            if (subtitlePanel) subtitlePanel.group.visible = panels;
                        }
                    } else if (
                        typeof event.action === "string"
                        && event.action.startsWith("Trigger on")
                        && event.controller_vector
                    ) {
                        // Trigger aimed at the VideoPlane (or its XR quad layer): toggle playback.
                        const { position, quaternion } = event.controller_vector;
                        const ray = new THREE.Ray(
                            position.clone(),
                            new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion)
                        );
                        if (!isLiveMode() && !guiPointer.isPointingAtGui() && rayHitsVideoPlane(ray, {
                            webGLVideo: videoLayerManager.webGLVideo,
                            quadLayer: xrLayerQuadVideo,
                        })) {
                            togglePlayback(audioSync, startPlayback);
                        }
                    }
                }
            }

            world.update(delta);
            const gridTransform = world.getComponent('stationaryGrid', 'GridTransform');
            const videoTransform = world.getComponent('videoLayer', 'VideoLayerTransform');
            const gridOffset = gridTransform?.offset || null;
            const videoOffset = videoTransform?.offset || null;

            const stationaryActive = stationaryGridEnabled && xr.isPresenting && currentSession !== null;
            const viewerMid = getViewerMidpoint(renderer, frame);
            updateStationaryGroup(stationaryContent, viewerMid, stationaryActive, gridOffset);

            // Apply independent video offset to WebGL stereo mesh
            if (videoOffset && videoLayerManager.webGLVideo) {
                videoLayerManager.webGLVideo.position.copy(videoOffset);
            }

            // Report the video layer position only when it actually changes, to avoid
            // troika text sync churn on every frame. The first frame only records the
            // baseline, so the "Welcome..." subtitle survives until the layer is moved.
            if (videoOffset) {

                if (lastVideoOffsetZ === null) {

                    lastVideoOffsetZ = videoOffset.z;

                } else if (Math.abs(videoOffset.z - lastVideoOffsetZ) > VIDEO_OFFSET_REPORT_EPSILON) {

                    lastVideoOffsetZ = videoOffset.z;

                    // Layer position in the stationary origin frame: base.z + offset.z.
                    // This is NOT world Z -- updateVideoQuadLayerPosition() additionally adds
                    // the viewer position V in XR, so the world position moves with the user.
                    const baseZ = videoLayerManager.videoQuadLayerBasePosition.z;
                    const layerZ = baseZ + videoOffset.z;
                    const message = `Video layer Z: ${layerZ.toFixed(2)} (offset ${videoOffset.z >= 0 ? '+' : ''}${videoOffset.z.toFixed(2)})`;

                    videoZLine = message;
                    if (subtitlePanel) subtitlePanel.setText([gridZLine, videoZLine].filter(Boolean).join("\n"));

                    // Throttle the console: the offset changes every frame while the stick is
                    // held, which would otherwise flood the log at frame rate.
                    const now = performance.now();
                    if (now - lastVideoOffsetLogTime > VIDEO_OFFSET_LOG_INTERVAL_MS) {
                        lastVideoOffsetLogTime = now;
                        console.log(message);
                    }
                }
            }

            // Same for the scene grid: its line goes above the video layer's.
            if (gridOffset) {

                if (lastGridOffsetZ === null) {

                    lastGridOffsetZ = gridOffset.z;

                } else if (Math.abs(gridOffset.z - lastGridOffsetZ) > VIDEO_OFFSET_REPORT_EPSILON) {

                    lastGridOffsetZ = gridOffset.z;

                    // The grid's authored position is the stationary origin, so its Z is the offset.
                    gridZLine = `Scene Grid Z: ${gridOffset.z >= 0 ? '+' : ''}${gridOffset.z.toFixed(2)}`;
                    if (subtitlePanel) subtitlePanel.setText([gridZLine, videoZLine].filter(Boolean).join("\n"));

                    const now = performance.now();
                    if (now - lastGridOffsetLogTime > VIDEO_OFFSET_LOG_INTERVAL_MS) {
                        lastGridOffsetLogTime = now;
                        console.log(gridZLine);
                    }
                }
            }

            // Keep the hidden audio element in step with the video
            if (audioSync) audioSync.update();

            if (arrangement) arrangement.update(delta);

            if (stationaryActive && xrLayerQuadVideo !== null && viewerMid) {

                updateVideoQuadLayerPosition(
                    xrLayerQuadVideo,
                    videoLayerManager.videoQuadLayerBasePosition,
                    viewerMid,
                    videoOffset
                );

            }

            stats.begin();

            // const clippingPlanes  = setupPortalClippingPlanes(renderer, camera);

            if (
                currentSession !== null
                && currentSession.renderState.layers !== undefined
                && currentSession.hasMediaLayer === undefined
                && !isLiveMode()
                && initXRLayers && (
                    typeof XRWebGLBinding !== 'undefined'
                    && 'createProjectionLayer' in XRWebGLBinding.prototype
                )
            ) {

                console.log("Initialize media layer on currentSession:", currentSession);

                currentSession.hasMediaLayer = true;

                console.log("Make gl context XR compatible: ", gl.makeXRCompatible);

                gl.makeXRCompatible().then(() => {

                    return currentSession.requestReferenceSpace('local-floor').then((refSpace) => {

                     xrLayerQuadVideo = videoLayerManager.initVideoLayer(true, renderer, scene, currentSession, refSpace);

                     videoLayerManager.videoLayerInitialized = true;

                     // The projection layer: every layer that is not a quad layer (after a switch
                     // back from live input, layers[0] is no longer guaranteed to be it).
                     const existing = currentSession.renderState.layers || [];
                     const baseProjection = existing.find(l => !(typeof XRQuadLayer !== 'undefined' && l instanceof XRQuadLayer)) || null;

                     currentSession.updateRenderState({
                        layers: baseProjection ? [
                            xrLayerQuadVideo,
                            baseProjection
                        ] : [
                            xrLayerQuadVideo
                        ]
                     });

                  });
               }).catch((err) => {
                    console.error("WebXR layer stack setup failed:", err);
                    if (currentSession) delete currentSession.hasMediaLayer;
                    xrLayerQuadVideo = null;
               });

            }

            // if (currentSession !== null) renderer.clippingPlanes =  [
            //     ...clippingPlanes
            // ];

            updateScene(
                currentSession,
                delta,
                time,
                data.length > 0 ? data : null,
                null
                //, [
                //     ...clippingPlanes
                // ]
            );

            // Update subtitle panel smooth-follow position
            // In XR mode, use the XR camera for accurate head tracking
            const activeCamera = (currentSession && xr.isPresenting)
                ? xr.getCamera(camera)
                : camera;
            subtitlePanel.update(activeCamera);

            guiPointer.update();

            renderer.render(scene, camera);

            stats.end();

            statsMesh.material.map.update();
            // if (!!guiLayer) guiLayer.needsUpdate = true;
        });

        return renderer;
    }

    /**
     * Passthrough-first: only immersive-ar (no silent fallback to immersive-vr).
     * 1) immersive-ar + layers + local-floor
     * 2) immersive-ar + local-floor (layers not granted by UA)
     * Throws if immersive-ar cannot be created.
     */
    async function getXRSession (xr) {

        console.log("xr", `${JSON.stringify(xr)}`);

        let session = null;

        const wantLayers = initXRLayers && (typeof XRWebGLBinding !== 'undefined' && 'createProjectionLayer' in XRWebGLBinding.prototype);
        try {
            if (wantLayers) {
                try {
                    session = await xr.requestSession("immersive-ar", {
                        optionalFeatures: [
                            "layers",
                            "local-floor"
                        ]
                    });
                } catch (e1) {
                    console.warn("[WebXR] immersive-ar + layers not available; trying AR without layers:", e1);
                    session = await xr.requestSession("immersive-ar", {
                        optionalFeatures: [
                            "local-floor"
                        ]
                    });
                }
            } else {
                session = await xr.requestSession("immersive-ar", {
                    optionalFeatures: [
                        "local-floor"
                    ]
                });
            }
        } catch (e) {
            console.error("[WebXR] immersive-ar is not available:", e);
            throw new Error(
                "immersive-ar (passthrough) is not available. Use a WebXR AR-capable headset and browser (e.g. Meta Quest Browser)."
            );
        }

        previewWindow.width = window.innerWidth;
        previewWindow.height = window.innerHeight;

        renderer.setSize(previewWindow.width, previewWindow.height);

        camera.aspect = previewWindow.width / previewWindow.height;
        camera.updateProjectionMatrix();

        session.requestReferenceSpace("local").then((xrReferenceSpace) => {
            session.requestAnimationFrame((time, xrFrame) => {
                const viewer = xrFrame.getViewerPose(xrReferenceSpace);

                const tick = time % 3333;

                if (tick < 1) try {
                    for (const xrView of viewer.views) {
                        const xrViewport = XRWebGLLayer.getViewport(xrView);
                        console.log({
                            xrReferenceSpace,
                            xrView,
                            xrViewport
                        });
                    }
                } catch (e) {
                    console.log({
                        error: e
                    });
                }
            });
        });

        return session;
    }

    async function onSessionStarted (session, config) {
        try {
            await renderer.xr.setSession(session, config.useXRLayers);
        } catch (e) {
            console.log("Error:", e);
        }
        currentSession = session;
        currentSession["config"] = config;
        currentSession.addEventListener("end", onSessionEnded);

        if (!!config && config.useXRLayers && !!config.videoLayerManager) { // && config.videoLayerManager.videoLayerInitialized) {
            // Transition to WebXRLayer
            config.videoLayerManager.clearVideoLayer(!config.useXRLayers, renderer, scene, session);
            // config.videoLayerManager.initVideoLayer(config.useXRLayers, renderer, scene, session);
            // config.videoLayerManager.videoLayerInitialized = true;
        }

        console.log("Init video layer:", config.videoLayerManager.videoLayerInitialized, "useXRLayers:", config.useXRLayers);

        if (renderer.xr.isPresenting) {

            statsMesh.position.copy(statsMeshPosition2D);
            statsMesh.position.y += STATS_MESH_Y_OFFSET_IMMERSIVE;

        }

        // Live input: the microphone was started by the Enter XR click; nothing to play.
        if (isLiveMode()) {
            if (arrangementApi) arrangementApi.startLive();
            return;
        }
        if (!useBufferPipeline) video.play();
        audioSync.play();
    }

    function onSessionEnded (session) {

        const config = currentSession["config"];

        console.log("Ended WebXR session!", session, config);

        xrLayerQuadVideo = null;

        currentSession.removeEventListener("end", onSessionEnded);
        currentSession = null;

        statsMesh.position.copy(statsMeshPosition2D);

        if (videoLayerManager.videoLayerInitialized && !!config.videoLayerManager) {
            // Transition to WebGLLayer
            console.log("Clear video layer");
            config.videoLayerManager.clearVideoLayer(true, renderer, scene, session);
            console.log("Init video layer");
            config.videoLayerManager.initVideoLayer(false, renderer, scene, session, null, stationaryContent);
        }
    }

    const xr_button = document.createElement("button");
    xr_button.className = "xr-button";
    xr_button.disabled = true;
    xr_button.innerHTML = "Preparing...";
    xr_button.addEventListener('click', async () => {

        console.log("XR Button clicked");

        // Live input: ask for the microphone right away, inside the click (user gesture), so the
        // AudioContext may run and the permission prompt is not delayed past the session start.
        if (isLiveMode() && arrangementApi) arrangementApi.startLive();

        const delta = clock.getDelta();
        const time = clock.getElapsedTime();

        // Does xr object exist?
        let nativeWebXRSupport = "xr" in navigator && typeof navigator.xr.isSessionSupported === "function";

        if (nativeWebXRSupport) {
            try {
                nativeWebXRSupport = await navigator.xr.isSessionSupported('immersive-ar');
            } catch (e) {
                console.warn("[WebXR] isSessionSupported failed:", e);
                nativeWebXRSupport = false;
            }
        }

        try {

            if (nativeWebXRSupport) nativeWebXRSupport = (
                // Does xr object support sessions?
                await navigator.xr.isSessionSupported( 'immersive-ar' ) ||
                await navigator.xr.isSessionSupported('immersive-vr') ||
                nativeWebXRSupport
            )

        } catch (e) {
            console.log(e.message, navigator);
        }

        // If no XR/VR available, setup Immersive Web Emulation Runtime (iwer) and emulated XR device (@iwer/devui)
        if (!nativeWebXRSupport) {
            const xrDevice = new XRDevice(metaQuest3);
            xrDevice.installRuntime();
            xrDevice.fovy = (75 / 180) * Math.PI;
            xrDevice.ipd = 0;
            window.xrdevice = xrDevice;
            xrDevice.controllers.right.position.set(0.15649, 1.43474, -0.38368);
            xrDevice.controllers.right.quaternion.set(
                0.14766305685043335,
                0.02471366710960865,
                -0.0037767395842820406,
                0.9887216687202454,
            );
            xrDevice.controllers.left.position.set(-0.15649, 1.43474, -0.38368);
            xrDevice.controllers.left.quaternion.set(
                0.14766305685043335,
                0.02471366710960865,
                -0.0037767395842820406,
                0.9887216687202454,
            );
            new DevUI(xrDevice);

        }

        let session;
        try {
            session = await getXRSession(navigator.xr);
        } catch (err) {
            console.error(err);
            alert(err.message || String(err));
            return;
        }

        console.log("[WebXR] session.mode:", session.mode, "enabledFeatures:", session.enabledFeatures);

        const layersFeatureGranted = session.enabledFeatures?.includes("layers") ?? false;
        const useXRLayers = initXRLayers
            && layersFeatureGranted
            && (typeof XRWebGLBinding !== 'undefined' && 'createProjectionLayer' in XRWebGLBinding.prototype);

        await onSessionStarted(session, { useXRLayers, videoLayerManager });

        // Set camera position
        camera.position.y = 0;
        // camera.position.z = 0;

        player.position.y = camera.position.y;
        player.position.z = camera.position.z;

        // container.style = `display: block; color: #FFF; font-size: 24px; text-align: center; background-color: #000; height: 100vh; max-width: ${previewWindow.width}px; max-height: ${previewWindow.height}px; overflow: hidden;`;
        xr_button.innerHTML = "Reload";
        xr_button.onclick = function () {
            xr_button.disabled = true;
            window.location.reload();
        };
    });

    document.body.appendChild(xr_button);

    xr_button.innerHTML = "Enter XR";
    xr_button.style.opacity = 0.75;
    xr_button.disabled = false;
    delete xr_button.disabled;

    canvas.addEventListener("webglcontextlost", (event) => {
        /* The context has been lost but can be restored */
        event.canceled = true;

        console.log("webglcontextlost");
    });

    /* When the GL context is reconnected, reload the resources for the
       current scene. */
    canvas.addEventListener("webglcontextrestored", (event) => {
        // ... loadSceneResources(currentScene);
        setupEnvironment(renderer, scene, videoLayerManager);

        console.log("webglcontextrestored");
    });

    setupEnvironment(renderer, scene, videoLayerManager)
        .then((renderer) => {
            console.log("WebXR has been initialized with renderer: ", renderer);
        });

}, 533);
