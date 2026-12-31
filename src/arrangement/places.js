/**
 * Places: one environment preset per section of the arrangement ("transitions become places").
 * The world blends between places; a drop switches owner to the new place at the drop moment.
 *
 * Every field is a number or an [r,g,b] colour (0..1, linear-ish), so places can be mixed
 * component by component without allocation. Contrast budget: most places stay calm; only
 * the drop places (bloom, surge, finale) and the peak (crest) open everything up.
 *
 *   skyTop/skyHorizon   gradient of the sky dome      skyOpacity  0 = passthrough/void visible
 *   accent, accent2     reactive layers (bars, ring, ripples, torus glow)
 *   fog                 fog density (the VideoPlane is excluded from fog)
 *   particles           fraction of the particle field alive (0..1)
 *   near                particle shell inner radius scale (lower = closer around the viewer)
 *   grid                existing cyan grid opacity multiplier
 *   bars, ring, blocks, wave, cube   layer intensities (0..1)
 *   aurora              sky aurora band strength (driven by the high band)
 *   torusAmp, torusFreq, torusSpeed, torusTwist   torus displacement shape
 *   pulse               pulse rings per beat (0 = none, 0.25 = one per bar, 1 = every beat)
 *   hueDrift            slow palette hue rotation (radians per minute), for living colour
 */
export const PLACES = {
    // silence before and after: the plain baseline, nothing reacts
    void: {
        skyTop: [0.0, 0.0, 0.0], skyHorizon: [0.01, 0.01, 0.02], skyOpacity: 0.0,
        accent: [0.0, 0.8, 0.9], accent2: [0.2, 0.3, 0.6], fog: 0.0,
        particles: 0.05, near: 1.0, grid: 1.0, bars: 0.0, ring: 0.0, blocks: 0.0, wave: 0.0, cube: 0.0, aurora: 0.0,
        torusAmp: 0.0, torusFreq: 1.0, torusSpeed: 0.2, torusTwist: 0.0, pulse: 0.0, hueDrift: 0.0,
    },
    // intro: kick, bass and hand drums in a dark, wide space. Hand drums own the foreground.
    pulse: {
        skyTop: [0.0, 0.01, 0.03], skyHorizon: [0.02, 0.05, 0.09], skyOpacity: 0.55,
        accent: [0.95, 0.55, 0.2], accent2: [0.2, 0.45, 0.8], fog: 0.012,
        particles: 0.18, near: 1.15, grid: 0.6, bars: 0.15, ring: 0.25, blocks: 0.0, wave: 0.35, cube: 0.0, aurora: 0.1,
        torusAmp: 0.12, torusFreq: 1.6, torusSpeed: 0.35, torusTwist: 0.0, pulse: 0.25, hueDrift: 0.05,
    },
    // build: the sub-bass arrives; the space closes in, denser, faster pulses (see build ramp)
    tide: {
        skyTop: [0.01, 0.02, 0.07], skyHorizon: [0.05, 0.12, 0.22], skyOpacity: 0.7,
        accent: [0.2, 0.85, 0.95], accent2: [0.55, 0.3, 0.95], fog: 0.02,
        particles: 0.45, near: 0.8, grid: 0.45, bars: 0.4, ring: 0.5, blocks: 0.25, wave: 0.5, cube: 0.0, aurora: 0.3,
        torusAmp: 0.3, torusFreq: 2.4, torusSpeed: 0.8, torusTwist: 0.15, pulse: 0.5, hueDrift: 0.1,
    },
    // the one-bar gap before a drop: inhale. Dark, still, everything pulled in and waiting.
    breath: {
        skyTop: [0.0, 0.0, 0.01], skyHorizon: [0.01, 0.01, 0.03], skyOpacity: 0.85,
        accent: [0.9, 0.9, 1.0], accent2: [0.3, 0.3, 0.5], fog: 0.035,
        particles: 0.25, near: 0.55, grid: 0.1, bars: 0.05, ring: 0.1, blocks: 0.0, wave: 0.15, cube: 0.0, aurora: 0.0,
        torusAmp: 0.05, torusFreq: 3.5, torusSpeed: 0.1, torusTwist: 0.4, pulse: 0.0, hueDrift: 0.0,
    },
    // DROP 1: the world opens. Warm magenta/gold sky, full particle field far out, bars and blocks wake.
    bloom: {
        skyTop: [0.10, 0.02, 0.16], skyHorizon: [0.55, 0.16, 0.30], skyOpacity: 0.8,
        accent: [1.0, 0.45, 0.75], accent2: [1.0, 0.8, 0.3], fog: 0.006,
        particles: 1.0, near: 1.25, grid: 0.25, bars: 1.0, ring: 0.9, blocks: 0.9, wave: 0.8, cube: 0.8, aurora: 0.7,
        torusAmp: 0.65, torusFreq: 1.3, torusSpeed: 1.2, torusTwist: 0.0, pulse: 1.0, hueDrift: 0.25,
    },
    // DROP 2: a different owner: cold electric blue/violet, sharper shapes
    surge: {
        skyTop: [0.01, 0.03, 0.14], skyHorizon: [0.10, 0.30, 0.65], skyOpacity: 0.8,
        accent: [0.3, 0.95, 1.0], accent2: [0.75, 0.4, 1.0], fog: 0.008,
        particles: 0.9, near: 1.1, grid: 0.35, bars: 1.0, ring: 1.0, blocks: 1.0, wave: 0.9, cube: 0.6, aurora: 0.8,
        torusAmp: 0.55, torusFreq: 2.8, torusSpeed: 1.6, torusTwist: 0.35, pulse: 1.0, hueDrift: 0.3,
    },
    // peak: densest percussion. Surge, hotter: emerald and white, aurora at full strength
    crest: {
        skyTop: [0.0, 0.08, 0.10], skyHorizon: [0.08, 0.55, 0.45], skyOpacity: 0.8,
        accent: [0.5, 1.0, 0.75], accent2: [1.0, 1.0, 0.9], fog: 0.006,
        particles: 1.0, near: 1.0, grid: 0.3, bars: 1.0, ring: 1.0, blocks: 1.0, wave: 1.0, cube: 0.7, aurora: 1.0,
        torusAmp: 0.75, torusFreq: 2.0, torusSpeed: 2.0, torusTwist: 0.2, pulse: 1.0, hueDrift: 0.4,
    },
    // easing: the groove continues, the light lowers to dusk orange
    glide: {
        skyTop: [0.05, 0.02, 0.06], skyHorizon: [0.45, 0.20, 0.10], skyOpacity: 0.7,
        accent: [1.0, 0.6, 0.3], accent2: [0.6, 0.3, 0.8], fog: 0.012,
        particles: 0.6, near: 1.2, grid: 0.4, bars: 0.7, ring: 0.6, blocks: 0.6, wave: 0.7, cube: 0.3, aurora: 0.4,
        torusAmp: 0.4, torusFreq: 1.6, torusSpeed: 0.9, torusTwist: 0.05, pulse: 0.5, hueDrift: 0.15,
    },
    // bass drains: rest. Wide, dark, the grid returns, few embers
    dusk: {
        skyTop: [0.0, 0.0, 0.02], skyHorizon: [0.10, 0.04, 0.08], skyOpacity: 0.5,
        accent: [0.8, 0.4, 0.5], accent2: [0.3, 0.3, 0.6], fog: 0.015,
        particles: 0.15, near: 1.35, grid: 0.8, bars: 0.15, ring: 0.2, blocks: 0.1, wave: 0.3, cube: 0.0, aurora: 0.1,
        torusAmp: 0.1, torusFreq: 1.2, torusSpeed: 0.3, torusTwist: 0.0, pulse: 0.25, hueDrift: 0.05,
    },
    // finale: two bars of everything returning, then silence
    finale: {
        skyTop: [0.12, 0.03, 0.12], skyHorizon: [0.65, 0.35, 0.25], skyOpacity: 0.75,
        accent: [1.0, 0.75, 0.5], accent2: [0.5, 0.9, 1.0], fog: 0.008,
        particles: 0.85, near: 1.1, grid: 0.3, bars: 0.9, ring: 0.9, blocks: 0.8, wave: 0.8, cube: 0.5, aurora: 0.6,
        torusAmp: 0.6, torusFreq: 1.8, torusSpeed: 1.3, torusTwist: 0.1, pulse: 1.0, hueDrift: 0.2,
    },
};

export const PLACE_KEYS = Object.keys(PLACES.void);

/** A fresh, mutable place object (the world blends into one of these each frame). */
export function makePlace (from = PLACES.void) {
    const p = {};
    for (const k of PLACE_KEYS) p[k] = Array.isArray(from[k]) ? from[k].slice() : from[k];
    return p;
}

/** out = mix(a, b, t), component-wise, in place (no allocation). */
export function mixPlace (out, a, b, t) {
    for (const k of PLACE_KEYS) {
        const av = a[k], bv = b[k];
        if (Array.isArray(av)) { const o = out[k]; o[0] = av[0] + (bv[0] - av[0]) * t; o[1] = av[1] + (bv[1] - av[1]) * t; o[2] = av[2] + (bv[2] - av[2]) * t; }
        else out[k] = av + (bv - av) * t;
    }
    return out;
}

/**
 * The hybrid "third place" while two places overlap (a build leading from A into the drop
 * place B): not a plain crossfade. The sky keeps A's zenith but B's horizon starts glowing
 * through; the space contracts (near < both) and empties slightly before the drop fills it;
 * the reactive layers take B's colours at A's (lower) intensity; the torus tightens.
 */
export function hybridPlace (out, a, b, t) {
    mixPlace(out, a, b, t * 0.35);
    const h = out;
    for (let i = 0; i < 3; i++) {
        h.skyTop[i] = a.skyTop[i] * (1 - 0.4 * t);
        h.skyHorizon[i] = a.skyHorizon[i] * (1 - t) + b.skyHorizon[i] * t * 0.6;
        h.accent[i] = a.accent[i] * (1 - t) + b.accent[i] * t;
        h.accent2[i] = a.accent2[i] * (1 - t) + b.accent2[i] * t;
    }
    h.near = Math.min(a.near, b.near) * (1 - 0.35 * t);
    h.particles = a.particles + (Math.max(a.particles, 0.5) - a.particles) * t;
    h.grid = a.grid * (1 - t);
    h.torusFreq = a.torusFreq + t * 2.0;
    h.torusAmp = a.torusAmp * (1 - 0.5 * t);
    h.torusTwist = a.torusTwist + t * 0.4;
    h.fog = a.fog + t * 0.01;
    return out;
}
