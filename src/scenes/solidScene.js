/**
 * "solid": only the ring (the app's own mesh torus, shared; see ring.js). It owns nothing: the
 * director shows the shared ring while this scene (or another ring scene) has weight > 0.
 * Cut only: the ring is opaque, so a weight between 0 and 1 cannot fade it.
 */
export default function createSolidScene () {
    return {
        name: 'solid',
        group: null,
        usesRing: true,
        blends: false,
        prepare () {},
        update () {},
        setWeight () {},
        dispose () {},
    };
}
