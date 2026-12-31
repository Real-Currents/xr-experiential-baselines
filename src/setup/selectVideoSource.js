/**
 * Pick which encode of the clip the #video element plays. The soundtrack does not depend on
 * this: #audio always plays the audio-only file named in index.html.
 *
 * The full file (index.html's <source> list: 4128x2208 AV1 at 90 fps) is meant for headsets,
 * which decode it in hardware. Desktop Chromium on Linux usually cannot hardware-decode it,
 * falls back to software AV1, and can't keep up: the video crawls and the page stutters.
 * Desktop browsers therefore get a lighter encode of the same side-by-side frame instead:
 * 2064x1104 H.264 at 30 fps, same aspect per eye and the same audio track.
 *
 * The desktop encode has a keyframe every 0.5 s (15 frames). The video follows the audio
 * clock and is seeked back into place when it drifts (see setupAudioSync); a seek has to
 * decode from the previous keyframe, so the first desktop encode's 2 s keyframe interval
 * made every seek stall the picture for about a second.
 *
 * Default: 'full' on every device (John's choice, 2026-12-31). Ask for the lighter encode with
 * the URL query `?video=desktop`; `?video=auto` restores the old choice by user agent
 * (headsets full, desktop browsers desktop).
 */

import { assetUrl } from '../config/assetBase.js';

export const DESKTOP_VIDEO_SRC = assetUrl('assets/videos/getup_full.desktop.h264.gop05.mp4');

const HEADSET_UA = /OculusBrowser|Quest|Pico|Wolvic|VR/i;

/**
 * @param {HTMLMediaElement[]} elements video elements that should all play the same file
 * @returns {'full'|'desktop'} which encode was chosen
 */
export default function selectVideoSource (elements) {
    const override = new URLSearchParams(window.location.search).get('video');
    const choice = (override === 'desktop')
        ? 'desktop'
        : (override === 'auto' && !HEADSET_UA.test(navigator.userAgent) ? 'desktop' : 'full');

    if (choice === 'desktop') {
        for (const el of elements) {
            if (!el) continue;
            // Setting src takes precedence over the <source> children; load() restarts
            // the resource selection so the full file is no longer fetched.
            el.src = DESKTOP_VIDEO_SRC;
            el.load();
        }
    }

    console.log(`Video source: ${choice}`);
    return choice;
}
