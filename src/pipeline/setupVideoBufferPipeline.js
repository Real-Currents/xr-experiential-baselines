import EncodedFrameBuffer from './EncodedFrameBuffer.js';
import { ElementAudioClock } from './AudioClock.js';
import { TextureFrameSink, VideoElementFrameSink } from './FrameSink.js';
import Mp4FileSource from './sources/Mp4FileSource.js';
import selectVideoSource, { DESKTOP_VIDEO_SRC } from '../setup/selectVideoSource.js';
import { DEFAULT_VIDEO_DELAY_MS } from '../config/videoDelay.js';
import { assetUrl } from '../config/assetBase.js';

const FULL_VIDEO_SRC = assetUrl('assets/videos/getup_full.av1.mp4');
const HEADSET_UA = /OculusBrowser|Quest|Pico|Wolvic|VR/i;

/** True when the page was opened with `?pipeline=buffer`. The default path is unchanged. */
export function isBufferPipelineRequested () {
    return new URLSearchParams(window.location.search).get('pipeline') === 'buffer';
}

/**
 * Wire the compressed-frame buffer: file test source -> EncodedFrameBuffer -> sink, clocked
 * by the #audio element. Returns an object with the same surface main.js and the slider use
 * from setupAudioSync (play, update, setOffsetMs, offsetMs), so they need no other changes.
 *
 * Query options (all optional):
 *   video=full|desktop|auto                    which encode the file source reads (default full)
 *   sink=texture|video                         texture: VideoFrameTexture on the WebGL plane
 *                                              (desktop default); video: generated track in
 *                                              #video for XRMediaBinding (headset default)
 *   hw=prefer-hardware|no-preference|prefer-software   decoder preference (default prefer-hardware)
 *   delay=<ms>                                 initial delay (default DEFAULT_VIDEO_DELAY_MS)
 *
 * Read-only stats for testing: window.__videoBuffer.stats()
 */
export default function setupVideoBufferPipeline ({ video, audioElement, webGLVideoGroup }) {
    const q = new URLSearchParams(window.location.search);

    // Same choice of encode as the default path, without touching the elements.
    const choice = selectVideoSource([]);
    const url = choice === 'desktop' ? DESKTOP_VIDEO_SRC : FULL_VIDEO_SRC;

    const sinkKind = q.get('sink') || (HEADSET_UA.test(navigator.userAgent) ? 'video' : 'texture');
    const hw = q.get('hw') || 'prefer-hardware';
    const initialDelay = q.has('delay') ? Number(q.get('delay')) : DEFAULT_VIDEO_DELAY_MS;

    let sink;
    if (sinkKind === 'video') {
        sink = new VideoElementFrameSink(video);
    } else {
        // #video is not used: stop it fetching the file named in index.html.
        for (const s of Array.from(video.querySelectorAll('source'))) s.remove();
        video.removeAttribute('src');
        video.load();
        sink = new TextureFrameSink(webGLVideoGroup);
    }

    const clock = new ElementAudioClock(audioElement);
    const buffer = new EncodedFrameBuffer({
        clock,
        sink,
        delayMs: initialDelay,
        hardwareAcceleration: hw,
        // A file always starts on a key frame and never loses one; nothing to request.
        onKeyFrameNeeded: (reason) => console.warn('[videoBuffer] key frame needed:', reason),
    });
    const source = new Mp4FileSource({
        url, buffer, clock,
        // Loop on the soundtrack's period so picture and sound stay aligned across loops.
        loopPeriodUs: () => (Number.isFinite(audioElement.duration) ? audioElement.duration * 1e6 : null),
    });
    source.start();

    console.log(`[videoBuffer] pipeline=buffer source=${url} sink=${sink.kind} hw=${hw} delay=${initialDelay}`);

    window.__videoBuffer = Object.freeze({
        stats: () => ({
            ...buffer.stats(),
            clock: clock.stats(),
            source: source.stats(),
            jsHeapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
        }),
    });

    return {
        pipeline: 'buffer',
        /** #video plays our generated track (sink=video); main.js must not call video.play(). */
        ownsVideoElement: true,
        play () {
            return audioElement.play();
        },
        /** Pause the clock (the sound); the buffer stops presenting new frames with it. */
        pause () {
            if (!audioElement.paused) audioElement.pause();
        },
        get paused () {
            return audioElement.paused;
        },
        update () {
            source.tick();
            buffer.tick();
        },
        setOffsetMs (ms) {
            buffer.setDelayMs(ms);
        },
        get offsetMs () {
            return buffer.delayMs;
        },
    };
}
