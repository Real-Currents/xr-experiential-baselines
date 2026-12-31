import { GUI } from "three/addons/libs/lil-gui.module.min.js";
import { HTMLMesh } from "three/addons/interactive/HTMLMesh.js";
import * as THREE from "three";
import { InteractiveGroup } from "three/addons/interactive/InteractiveGroup.js";
import { VIDEO_DELAY_STEP_MS, VIDEO_DELAY_MIN_MS, VIDEO_DELAY_MAX_MS, snapVideoDelayMs } from "../config/videoDelay.js";

/**
 * "Video delay" slider, drawn in the scene so it works in WebGL and in XR.
 *
 * Same technique as three.js's webxr_vr_layers example (see webxr-layers-start/public/
 * webxr_vr_layers.v3d.html): a lil-gui panel is rasterized into an HTMLMesh, and an
 * InteractiveGroup forwards XR-controller hits to the hidden DOM controls. Mouse hits are
 * forwarded by our own listener (see forwardMouseEvents) because InteractiveGroup's
 * listenToPointerEvents() stops propagation of EVERY canvas pointer/mouse event, hit or not,
 * which broke click-to-play and OrbitControls for the whole page.
 *
 * Range ~0-1500 ms (VIDEO_DELAY_MIN_MS..MAX_MS, on the step grid): how far the picture lags behind the sound. Delaying the video by N ms and
 * advancing the audio by N ms look and sound the same, and the audio is the cheaper one to
 * move (video seeks are slow), so the value is applied as audioSync's offset.
 *
 * @param {object} audioSync - from setupAudioSync(); needs setOffsetMs() and offsetMs
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Camera} camera
 * @param {HTMLElement} eventElement - element that receives the page's mouse input (the
 *   canvas container, where click-to-play and OrbitControls listen)
 * @returns {{ group: InteractiveGroup, mesh: HTMLMesh, gui: GUI, width: number, height: number }}
 */
export default function createVideoDelaySlider (audioSync, renderer, camera, eventElement) {

    const params = { videoDelayMs: audioSync.offsetMs };

    const gui = new GUI({ width: 320, title: "Audio / video sync" });
    const delayCtrl = gui.add(params, "videoDelayMs", VIDEO_DELAY_MIN_MS, VIDEO_DELAY_MAX_MS, VIDEO_DELAY_STEP_MS)
        .name("Video delay (ms)")
        .onChange((value) => audioSync.setOffsetMs(value));
    // lil-gui snaps to multiples of the step from 0; snap on the offset grid instead
    // (min + n * step, see config/videoDelay.js), so the default (333) is a valid position.
    delayCtrl._snap = snapVideoDelayMs;

    // The DOM copy stays laid out (HTMLMesh measures it) but is never seen; the HTMLMesh
    // texture is what the user sees and interacts with.
    gui.domElement.style.visibility = "hidden";

    const group = new InteractiveGroup();
    for (let i = 0; i < 2; i++) {
        group.listenToXRControllerEvents(renderer.xr.getController(i));
    }

    const mesh = new HTMLMesh(gui.domElement);
    group.add(mesh);

    const { width, height } = mesh.geometry.parameters;

    forwardMouseEvents(mesh, renderer, camera, eventElement);

    return { group, mesh, gui, width, height };
}

/**
 * Forward mouse input that hits the slider mesh to it, and only that input.
 *
 * Runs in the capture phase on `eventElement`, so it sees events before the page's own
 * listeners. Events that hit the slider (plus the rest of a drag that started on it) are
 * delivered to the HTMLMesh and stopped there, so they neither start the video nor orbit the
 * camera. Everything else passes through untouched.
 */
function forwardMouseEvents (mesh, renderer, camera, eventElement) {
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const meshEvent = { type: "", data: new THREE.Vector2() };
    let dragging = false;

    function hitTest (event) {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1
        );
        raycaster.setFromCamera(pointer, camera);
        const hit = raycaster.intersectObject(mesh, false)[0];
        return hit && hit.uv ? hit.uv : null;
    }

    function onEvent (event) {
        const uv = hitTest(event);
        const type = event.type;

        if (uv) {
            // pointerdown only needs stopping (OrbitControls listens to it); HTMLMesh
            // understands the mouse* and click events.
            if (type !== "pointerdown") {
                meshEvent.type = type;
                meshEvent.data.set(uv.x, 1 - uv.y);
                mesh.dispatchEvent(meshEvent);
            }
            if (type === "mousedown") dragging = true;
            if (type === "mouseup") dragging = false;
            if (type !== "mousemove" || dragging) event.stopPropagation();
        } else if (dragging && (type === "mouseup" || type === "click")) {
            // Drag released off the slider: finish it, and swallow the click it produces.
            if (type === "mouseup") dragging = false;
            event.stopPropagation();
        }
    }

    for (const type of ["pointerdown", "mousedown", "mousemove", "mouseup", "click"]) {
        eventElement.addEventListener(type, onEvent, { capture: true });
    }
}
