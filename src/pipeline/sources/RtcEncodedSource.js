import { RtpUnwrapper } from '../rtc/RtpTimeline.js';

/**
 * WebRTC source for EncodedFrameBuffer.
 *
 * Installs an RTCRtpScriptTransform on the video RTCRtpReceiver. The worker
 * (rtc/rtcEncodedWorker.js, role 'receive-video') takes each encoded frame off the receiver
 * and posts it here. Only key frames are written back to the browser's receiver, to stop it
 * flooding the sender with key frame requests (see the worker); the picture itself is
 * decoded once, by EncodedFrameBuffer's VideoDecoder.
 *
 * Timestamps: the 90 kHz RTP timestamp, unwrapped, in µs. The buffer's timeline offset comes
 * from `timeline.videoOffsetUs()` (see RtpTimeline.js) and is null until known, so nothing is
 * shown before the mapping exists.
 *
 * Losses: when the frame metadata carries frameId/dependencies (generic frame descriptor or
 * dependency descriptor), a frame whose dependency never arrived marks a discontinuity: a key
 * frame is requested at once, and the buffer drops undecodable deltas until it arrives.
 * Without that metadata a loss shows up as a decoder error, after which the buffer also waits
 * for a key frame and asks for one.
 *
 * Key frame requests go to transformer.sendKeyFrameRequest() in the worker. If the browser
 * lacks it, `fallbackKeyFrameRequest` (optional) is called instead; the loopback test page
 * uses it to ask its own sender for a key frame.
 */
export default class RtcEncodedSource {

    /**
     * @param {object} opts
     * @param {RTCRtpReceiver} opts.receiver - the video receiver
     * @param {import('../EncodedFrameBuffer.js').default} opts.buffer - created with timelineOffsetUs: null
     * @param {{videoOffsetUs(): (number|null)}} opts.timeline
     * @param {() => void} [opts.fallbackKeyFrameRequest]
     */
    constructor ({ receiver, buffer, timeline, fallbackKeyFrameRequest = null }) {
        this.receiver = receiver;
        this.buffer = buffer;
        this.timeline = timeline;
        this.fallbackKeyFrameRequest = fallbackKeyFrameRequest;
        this.unwrapper = new RtpUnwrapper();
        this.configured = false;
        this.codec = null;
        this.pendingDiscontinuity = false;
        this.recentFrameIds = new Set();
        this.recentFrameIdOrder = [];
        this.counts = {
            framesReceived: 0,
            keyFramesReceived: 0,
            bytesReceived: 0,
            droppedInWorker: 0,
            gapsDetected: 0,
            /** Requests this source made; the browser's own PLIs are in getStats() inbound-rtp pliCount. */
            keyFrameRequests: 0,
            keyFrameRequestsOk: 0,
            keyFrameRequestsFailed: 0,
            fallbackKeyFrameRequests: 0,
        };
        this.lastError = null;
        this.hasFrameIds = null;
        this.lastWidth = null;
        this.lastHeight = null;
    }

    start () {
        if (typeof RTCRtpScriptTransform === 'undefined') {
            this.lastError = 'RTCRtpScriptTransform not supported';
            return false;
        }
        this.worker = new Worker(new URL('../rtc/rtcEncodedWorker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = (e) => this.onWorkerMessage(e.data);
        this.receiver.transform = new RTCRtpScriptTransform(this.worker, { role: 'receive-video' });
        return true;
    }

    /** Called by EncodedFrameBuffer (onKeyFrameNeeded) and on detected gaps. */
    requestKeyFrame () {
        if (!this.worker) return;
        this.counts.keyFrameRequests++;
        this.worker.postMessage({ cmd: 'keyframe' });
    }

    /** Test hook: drop the next `count` frames in the worker, as if lost on the network. */
    simulateLoss (count = 5) {
        if (this.worker) this.worker.postMessage({ cmd: 'drop', count });
    }

    onWorkerMessage (m) {
        switch (m.msg) {
        case 'video-frame':
            this.onFrame(m);
            break;
        case 'dropped':
            this.counts.droppedInWorker++;
            this.pendingDiscontinuity = true;
            break;
        case 'keyframe-result':
            if (m.ok) {
                this.counts.keyFrameRequestsOk++;
            } else {
                this.counts.keyFrameRequestsFailed++;
                this.lastError = `sendKeyFrameRequest: ${m.error}`;
                if (this.fallbackKeyFrameRequest) {
                    this.counts.fallbackKeyFrameRequests++;
                    this.fallbackKeyFrameRequest();
                }
            }
            break;
        case 'error':
            this.lastError = `${m.where}: ${m.error}`;
            break;
        default:
            break;
        }
    }

    onFrame (m) {
        this.counts.framesReceived++;
        this.counts.bytesReceived += m.data.byteLength;
        if (m.type === 'key') this.counts.keyFramesReceived++;
        if (m.width) this.lastWidth = m.width;
        if (m.height) this.lastHeight = m.height;

        if (!this.configured) this.configure(m);

        // Gap detection from frame dependencies, where the browser provides them.
        let discontinuity = this.pendingDiscontinuity;
        this.pendingDiscontinuity = false;
        if (m.frameId !== undefined && m.frameId !== null) {
            this.hasFrameIds = true;
            if (m.type !== 'key' && Array.isArray(m.dependencies) && this.recentFrameIds.size > 0) {
                if (m.dependencies.some((d) => !this.recentFrameIds.has(d))) discontinuity = true;
            }
            this.rememberFrameId(m.frameId);
        } else if (this.hasFrameIds === null) {
            this.hasFrameIds = false;
        }
        if (discontinuity && m.type !== 'key') {
            this.counts.gapsDetected++;
            this.requestKeyFrame();
        }

        const rtpUs = Math.round(this.unwrapper.unwrap(m.rtp) * 1e6 / 90000);
        const offsetUs = this.timeline.videoOffsetUs();
        if (offsetUs !== null) this.buffer.setTimelineOffsetUs(offsetUs);

        this.buffer.push({
            type: m.type === 'key' ? 'key' : 'delta',
            timestampUs: rtpUs,
            data: new Uint8Array(m.data),
            discontinuity,
        });
    }

    rememberFrameId (id) {
        this.recentFrameIds.add(id);
        this.recentFrameIdOrder.push(id);
        if (this.recentFrameIdOrder.length > 512) this.recentFrameIds.delete(this.recentFrameIdOrder.shift());
    }

    configure (m) {
        const codec = this.codecFor(m);
        if (!codec) {
            this.lastError = `unknown codec for payload type ${m.payloadType} (${m.mimeType || 'no mimeType'})`;
            return;
        }
        this.configured = true;
        this.codec = codec;
        const config = { codec };
        // Optional in WebCodecs; the decoder takes the size from the bitstream.
        if (m.width && m.height) {
            config.codedWidth = m.width;
            config.codedHeight = m.height;
        }
        // H.264 over RTP arrives as Annex B: no `description`, which tells WebCodecs to expect Annex B.
        this.buffer.configure(config);
    }

    /** WebCodecs codec string from the negotiated RTP codec. */
    codecFor (m) {
        let mime = m.mimeType || null;
        let fmtp = '';
        const params = this.receiver.getParameters ? this.receiver.getParameters() : null;
        const entry = params && params.codecs ? params.codecs.find((c) => c.payloadType === m.payloadType) : null;
        if (entry) {
            mime = mime || entry.mimeType;
            fmtp = entry.sdpFmtpLine || '';
        }
        if (!mime) return null;
        const fmtpValue = (key) => {
            const match = new RegExp(`(?:^|;)\\s*${key}=([^;]+)`).exec(fmtp);
            return match ? match[1].trim() : null;
        };
        switch (mime.toLowerCase()) {
        case 'video/vp8':
            return 'vp8';
        case 'video/vp9':
            return `vp09.0${fmtpValue('profile-id') || '0'}.10.08`;
        case 'video/av1':
            // Profile 0, level 4.0, 8-bit: a ceiling for the decoder, not a promise about the stream.
            return 'av01.0.08M.08';
        case 'video/h264':
            return `avc1.${(fmtpValue('profile-level-id') || '42e01f').toLowerCase()}`;
        default:
            return null;
        }
    }

    stats () {
        return {
            kind: 'rtc',
            codec: this.codec,
            size: this.lastWidth ? `${this.lastWidth}x${this.lastHeight}` : null,
            frameDependenciesAvailable: this.hasFrameIds,
            ...this.counts,
            lastError: this.lastError,
        };
    }

    stop () {
        if (this.worker) this.worker.terminate();
        this.worker = null;
    }
}
