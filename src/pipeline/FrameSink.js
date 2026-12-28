import * as THREE from 'three';

/**
 * Where EncodedFrameBuffer puts the frame that is due. A sink takes ownership of each
 * VideoFrame passed to show() and must close it once it is no longer on screen.
 *
 * Interface: { kind: string, show(frame: VideoFrame): void, stats(): object, dispose(): void,
 *              displayedTimestampUs?(): number | null }
 * displayedTimestampUs() reports the frame really on screen, where the sink can know it; the
 * buffer's measured delay uses it.
 */

/**
 * Desktop / WebGL: puts the frame into a THREE.VideoFrameTexture and points the existing
 * video plane meshes (setupVideoLayerManager's webGLVideo group) at it. Timing is exact:
 * the frame is uploaded on the next render.
 */
export class TextureFrameSink {
    constructor (webGLVideoGroup, { colorSpace = THREE.SRGBColorSpace } = {}) {
        this.kind = 'texture';
        this.group = webGLVideoGroup;
        this.texture = new THREE.VideoFrameTexture();
        this.texture.colorSpace = colorSpace;
        this.texture.minFilter = THREE.LinearFilter;
        this.texture.generateMipmaps = false;
        this.current = null;
        this.currentTimestampUs = null;
        this.shown = 0;
    }

    /** show() runs in the render loop just before renderer.render(), so the frame set here is
     *  the one drawn this frame (plus the compositor's fixed display latency, not visible to JS). */
    displayedTimestampUs () {
        return this.currentTimestampUs;
    }

    show (frame) {
        const previous = this.current;
        this.current = frame;
        this.currentTimestampUs = frame.timestamp;
        this.texture.setFrame(frame);
        if (previous) previous.close();
        this.shown++;
        this.attach();
    }

    /** The plane meshes are (re)built by setupVideoLayerManager; make sure they use our texture. */
    attach () {
        this.group.traverse((obj) => {
            if (obj.isMesh && obj.material && obj.material.map !== this.texture) {
                obj.material.map = this.texture;
                obj.material.needsUpdate = true;
            }
        });
    }

    stats () {
        return {
            kind: this.kind,
            shown: this.shown,
            frameSize: this.current ? `${this.current.displayWidth}x${this.current.displayHeight}` : null,
        };
    }

    dispose () {
        if (this.current) this.current.close();
        this.current = null;
        this.texture.dispose();
    }
}

/**
 * Quest (option A): writes frames into a generated MediaStreamTrack and plays it in the
 * existing <video> element, so setupVideoLayerManager's XRMediaBinding quad layer (and its
 * WebGL VideoTexture fallback) keep working unchanged.
 *
 * Cost: the <video> element adds its own presentation latency that we do not control. It is
 * not measured yet; if it is stable it can be subtracted from the delay.
 * Not verified: MediaStreamTrackGenerator in Quest Browser, and XRMediaBinding accepting a
 * <video> whose source is a MediaStream.
 */
export class VideoElementFrameSink {
    constructor (videoElement) {
        this.kind = 'video-element';
        this.video = videoElement;
        this.shown = 0;
        this.droppedBackpressure = 0;
        this.writeErrors = 0;
        this.lastError = null;

        const Generator = globalThis.MediaStreamTrackGenerator;
        if (!Generator) {
            this.unsupported = true;
            this.lastError = 'MediaStreamTrackGenerator not available';
            return;
        }
        this.generator = new Generator({ kind: 'video' });
        this.writer = this.generator.writable.getWriter();
        // Drop the file sources; the element now plays our generated track.
        for (const s of Array.from(this.video.querySelectorAll('source'))) s.remove();
        this.video.removeAttribute('src');
        this.video.srcObject = new MediaStream([this.generator]);
        this.video.muted = true;
        this.video.play().catch((err) => { this.lastError = String(err && err.message || err); });

        // What the element really presents. For a MediaStream source Chromium reports the
        // presented frame's timestamp as mediaTime (assumed; not verified on Quest).
        this.presentedTimestampUs = null;
        this.presentedFrames = 0;
        if (this.video.requestVideoFrameCallback) {
            const onFrame = (now, meta) => {
                if (this.disposed) return;
                this.presentedTimestampUs = Math.round(meta.mediaTime * 1e6);
                this.presentedFrames = meta.presentedFrames;
                this.video.requestVideoFrameCallback(onFrame);
            };
            this.video.requestVideoFrameCallback(onFrame);
        }
    }

    displayedTimestampUs () {
        return this.presentedTimestampUs;
    }

    show (frame) {
        if (this.unsupported) { frame.close(); return; }
        if (this.writer.desiredSize !== null && this.writer.desiredSize <= 0) {
            // The element is not consuming: drop rather than queue decoded frames.
            frame.close();
            this.droppedBackpressure++;
            return;
        }
        // The stream takes ownership of the frame and closes it.
        this.writer.write(frame).catch((err) => {
            this.writeErrors++;
            this.lastError = String(err && err.message || err);
        });
        this.shown++;
    }

    stats () {
        return {
            kind: this.kind,
            unsupported: !!this.unsupported,
            shown: this.shown,
            droppedBackpressure: this.droppedBackpressure,
            writeErrors: this.writeErrors,
            lastError: this.lastError,
            videoReadyState: this.video.readyState,
            presentedFrames: this.presentedFrames,
            presentedTimestampUs: this.presentedTimestampUs,
        };
    }

    dispose () {
        this.disposed = true;
        if (this.writer) this.writer.close().catch(() => {});
    }
}
