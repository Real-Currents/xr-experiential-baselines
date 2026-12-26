/**
 * Pick which encode of the clip the #video and #audio elements play.
 *
 * The full file (index.html's <source> list: 4128x2208 AV1 at 90 fps) is meant for headsets,
 * which decode it in hardware. Desktop Chromium on Linux usually cannot hardware-decode it,
 * falls back to software AV1, and can't keep up: the video crawls and the page stutters.
 * Desktop browsers therefore get a lighter encode of the same side-by-side frame instead:
 * 2064x1104 H.264 at 30 fps, same aspect per eye and the same audio track.
 *
 * Override for testing with the URL query `?video=full` or `?video=desktop`.
 */

export const DESKTOP_VIDEO_SRC = 'assets/videos/getup_full.desktop.h264.mp4';

const HEADSET_UA = /OculusBrowser|Quest|Pico|Wolvic|VR/i;

/**
 * @param {HTMLMediaElement[]} elements media elements that should all play the same file
 * @returns {'full'|'desktop'} which encode was chosen
 */
export default function selectVideoSource (elements) {
    const override = new URLSearchParams(window.location.search).get('video');
    const choice = (override === 'full' || override === 'desktop')
        ? override
        : (HEADSET_UA.test(navigator.userAgent) ? 'full' : 'desktop');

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
