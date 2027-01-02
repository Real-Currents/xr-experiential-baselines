import * as THREE from 'three';

/**
 * Component factory for video layer offset state.
 * Mirrors GridTransform but for the video quad/WebGL layer.
 *
 * Starts at offset Z = -5, i.e. the video layer at Z = -12.5 (base -7.5; John, 2027-01-01), and
 * moves between minZ = -15 (farther from the viewer, layer at -22.5) and maxZ = +10 (layer at
 * +2.5): the old +-10 range, reaching 5 m farther away. X and Y stay within +-maxOffset.
 *
 * @param {Partial<{offset: THREE.Vector3, velocity: THREE.Vector3, speed: number, maxOffset: number, minZ: number, maxZ: number, smoothing: number, deadzone: number}>} [overrides]
 */
export function createVideoLayerTransform(overrides = {}) {
    return {
        offset: overrides.offset || new THREE.Vector3(0, 0, -5),
        velocity: overrides.velocity || new THREE.Vector3(0, 0, 0),
        speed: overrides.speed ?? 1.5,
        maxOffset: overrides.maxOffset ?? 10.0,
        minZ: overrides.minZ ?? -15.0,
        maxZ: overrides.maxZ ?? 10.0,
        smoothing: overrides.smoothing ?? 5.0,
        deadzone: overrides.deadzone ?? 0.15,
    };
}

export const VideoLayerTransform = {
    type: 'VideoLayerTransform',
    create: createVideoLayerTransform,
};

export default VideoLayerTransform;
