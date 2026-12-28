import * as THREE from "three";

/**
 * Hit test and play/pause toggle for the VideoPlane, shared by mouse clicks (desktop) and
 * controller trigger presses (WebXR).
 *
 * The video is shown one of two ways:
 *  - as the WebGL stereo plane (videoLayerManager.webGLVideo): two meshes on layers 1 (left
 *    eye) and 2 (right eye), which a raycaster skips unless those layers are enabled;
 *  - as an XRQuadLayer (XR layers mode), which is not in the three.js scene at all. Its own
 *    pose (layer.transform, in the local-floor space, the same space three.js uses for the
 *    XR world) and size (layer.width x layer.height, in meters) are tested instead.
 */

const raycaster = new THREE.Raycaster();
raycaster.layers.enable(1);
raycaster.layers.enable(2);

const _plane = new THREE.Plane();
const _hit = new THREE.Vector3();
const _normal = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _center = new THREE.Vector3();

/**
 * Does the ray hit the XRQuadLayer's rectangle (in front of the ray's origin)?
 * @param {THREE.Ray} ray - in world (local-floor) coordinates
 * @param {XRQuadLayer} layer
 */
export function rayHitsQuadLayer (ray, layer) {
    if (!layer || !layer.transform || !(layer.width > 0) || !(layer.height > 0)) return false;
    const { position: p, orientation: o } = layer.transform;
    _center.set(p.x, p.y, p.z);
    _q.set(o.x, o.y, o.z, o.w);
    _normal.set(0, 0, 1).applyQuaternion(_q);
    _plane.setFromNormalAndCoplanarPoint(_normal, _center);
    if (!ray.intersectPlane(_plane, _hit)) return false;
    // Into the layer's own frame: x right, y up, centered on the quad.
    _hit.sub(_center).applyQuaternion(_q.invert());
    return Math.abs(_hit.x) <= layer.width / 2 && Math.abs(_hit.y) <= layer.height / 2;
}

/**
 * Does the ray hit the video, however it is shown right now?
 * @param {THREE.Ray} ray - in world coordinates
 * @param {{ webGLVideo?: THREE.Object3D|null, quadLayer?: XRQuadLayer|null }} targets
 */
export function rayHitsVideoPlane (ray, { webGLVideo = null, quadLayer = null } = {}) {
    if (quadLayer && rayHitsQuadLayer(ray, quadLayer)) return true;
    if (webGLVideo && webGLVideo.parent) {
        raycaster.ray.copy(ray);
        if (raycaster.intersectObject(webGLVideo, true).length > 0) return true;
    }
    return false;
}

/**
 * Pause when playing, start (or restart) when paused. Sound is the clock: audioSync.pause()
 * pauses the sound, and the picture follows it.
 * @param {{ paused: boolean, pause: () => void }} audioSync
 * @param {() => void} startPlayback
 */
export function togglePlayback (audioSync, startPlayback) {
    if (!audioSync) return;
    if (audioSync.paused) startPlayback();
    else audioSync.pause();
}
