import * as THREE from 'three';

/**
 * Component factory for grid offset state.
 * Following IWSDK's createComponent pattern, but as a lightweight
 * plain object factory rather than a TypedArray-backed ECS component.
 *
 * Starts at Z = -5 (John, 2027-01-01) and moves between minZ = -10 (farther from the viewer)
 * and maxZ = +5: the old +-5 range, reaching 5 m farther away. X and Y stay within +-maxOffset.
 *
 * @param {Partial<{offset: THREE.Vector3, velocity: THREE.Vector3, speed: number, maxOffset: number, minZ: number, maxZ: number, smoothing: number, deadzone: number}>} [overrides]
 */
export function createGridTransform(overrides = {}) {
    return {
        offset: overrides.offset || new THREE.Vector3(0, 0, -5),
        velocity: overrides.velocity || new THREE.Vector3(0, 0, 0),
        speed: overrides.speed ?? 1.5,
        maxOffset: overrides.maxOffset ?? 5.0,
        minZ: overrides.minZ ?? -10.0,
        maxZ: overrides.maxZ ?? 5.0,
        smoothing: overrides.smoothing ?? 5.0,
        deadzone: overrides.deadzone ?? 0.15,
        showGrid: overrides.showGrid ?? true,
    };
}

export const GridTransform = {
    type: 'GridTransform',
    create: createGridTransform,
};

export default GridTransform;
