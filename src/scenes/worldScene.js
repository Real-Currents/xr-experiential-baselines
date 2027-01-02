/**
 * "world": everything the arrangement world draws today (src/arrangement/World.js: sky,
 * particles, bars, FFT ring, blocks, waveform, cubes, rings, shockwave, its PointLight and fog),
 * plus the shared ring. Its weight scales those layers (World.render(weight)) and its light, so it
 * can blend; the shared ring itself is opaque and does not fade. Weight 1 = exactly today.
 * The world's light sits in World.lights, outside World.root, so hiding the scene never changes
 * the light count (no program recompiles on a cut); at weight 0 it is at intensity 0.
 */
export default function createWorldScene ({ world }) {
    return {
        name: 'world',
        group: world.root,
        lights: world.lights,
        usesRing: true,
        blends: true,
        prepare () {},
        update (t, dt, inputs, weight) { world.render(weight); },
        setWeight (w) {
            world.root.visible = w > 0;
            if (w <= 0) world.resetStage();
        },
        dispose () {},
    };
}
