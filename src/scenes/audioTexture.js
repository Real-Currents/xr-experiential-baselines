import * as THREE from 'three';

/**
 * Shadertoy's audio texture (512 x 2, R8: row 0 = spectrum, row 1 = waveform) built from the
 * app's AudioFeatures, for the scenes made from the torus .glsl files. It does not add an
 * analyser: it reads the per-bin dB values AudioFeatures already fetches each frame (fftSize 2048,
 * so texel i = bin i, as on Shadertoy), and maps them the way a default AnalyserNode does
 * (-100..-30 dB -> 0..255, smoothing 0.8 on the linear magnitude), because the shaders' level
 * ranges were measured that way (public/milk, RESULTS.md). With no sound playing it reads silence,
 * and the shaders fall back to their idle motion.
 */
export default function createAudioTexture () {
    const data = new Uint8Array(1024);
    data.fill(128, 512);
    const texture = new THREE.DataTexture(data, 512, 2, THREE.RedFormat, THREE.UnsignedByteType);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    const mag = new Float32Array(512);
    let silent = true;

    function update (features, running) {
        const bins = features && features._bins, time = features && features._time;
        if (!features || !features.ready || !running || !bins || !time) {
            if (!silent) { data.fill(0, 0, 512); data.fill(128, 512); mag.fill(0); texture.needsUpdate = true; silent = true; }
            return;
        }
        silent = false;
        for (let i = 0; i < 512; i++) {
            const m = Math.pow(10, (bins[i] > -100 ? bins[i] : -100) / 20);
            mag[i] = 0.8 * mag[i] + 0.2 * m;
            const db = 20 * Math.log10(mag[i] + 1e-12);
            data[i] = Math.max(0, Math.min(255, Math.round((db + 100) / 70 * 255)));
            data[512 + i] = Math.max(0, Math.min(255, Math.round(128 + 128 * time[i])));
        }
        texture.needsUpdate = true;
    }
    return { texture, update, dispose () { texture.dispose(); } };
}
