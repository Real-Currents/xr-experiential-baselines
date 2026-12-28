/**
 * Worker for RTCRtpScriptTransform. Roles (transformer.options.role):
 *
 *   receive-video  Takes encoded video frames off the receiver and posts them to the main
 *                  thread for EncodedFrameBuffer. Delta frames are NOT written back to
 *                  transformer.writable, so the browser's own decoder does not decode the
 *                  picture; our VideoDecoder does.
 *
 *                  Key frames ARE written back. A receiver whose decoder gets nothing at all
 *                  decides the picture is lost and asks the sender for a key frame (PLI)
 *                  about every 400 ms: measured 24 per 10 s, each answered with a key frame.
 *                  Given only the key frames, it asks only when none has arrived for about
 *                  3 s (measured 3 per 10 s with a sender that makes key frames only on
 *                  request); a sender with a key frame interval under 3 s gets none. The
 *                  cost is that the browser decodes the key frames (only those).
 *   send-video     Loopback test only: passes frames through unchanged and reports each
 *   send-audio     frame's RTP timestamp with the time it left the encoder, so the test
 *                  page can map RTP time to the sender's clock (see RtpTimeline.js).
 *
 * Messages from the main thread:
 *   { cmd: 'keyframe' }            receiver: transformer.sendKeyFrameRequest()
 *   { cmd: 'generate-keyframe' }   sender (loopback fallback): transformer.generateKeyFrame()
 *   { cmd: 'drop', count }         receiver (test): drop the next `count` frames to simulate loss
 *   { cmd: 'pass-back', mode }     receiver (test): 'keys' | 'none' | 'all', see passBack
 */

let receiveTransformer = null;
let sendVideoTransformer = null;
let dropNext = 0;
/** What the browser's own receiver gets back: 'keys' (default, see above), or for testing
 *  'none' (nothing: PLI flood) and 'all' (everything: the picture is decoded twice). */
let passBack = 'keys';
let receiveWriter = null;

const absNow = () => performance.timeOrigin + performance.now();

self.onrtctransform = (event) => {
    const t = event.transformer;
    const role = t.options && t.options.role;
    if (role === 'receive-video') {
        receiveTransformer = t;
        receiveVideo(t);
    } else if (role === 'send-video' || role === 'send-audio') {
        if (role === 'send-video') sendVideoTransformer = t;
        tapSender(t, role === 'send-video' ? 'video' : 'audio');
    } else {
        // Unknown role: pass through untouched.
        t.readable.pipeTo(t.writable);
    }
};

function rtpOf (frame, md) {
    return md.rtpTimestamp !== undefined ? md.rtpTimestamp : frame.timestamp;
}

function tapSender (t, kind) {
    t.readable.pipeThrough(new TransformStream({
        transform (frame, controller) {
            const md = frame.getMetadata();
            self.postMessage({ msg: 'sender-rtp', kind, rtp: rtpOf(frame, md), t: absNow() });
            controller.enqueue(frame);
        },
    })).pipeTo(t.writable).catch((err) => self.postMessage({ msg: 'error', where: `tap-${kind}`, error: String(err) }));
}

function receiveVideo (t) {
    receiveWriter = t.writable.getWriter();
    t.readable.pipeTo(new WritableStream({
        write (frame) {
            if (frame.type === 'empty') return;
            if (dropNext > 0) {
                dropNext--;
                self.postMessage({ msg: 'dropped' });
                return;
            }
            const md = frame.getMetadata();
            const keep = passBack === 'all' || (passBack === 'keys' && frame.type === 'key');
            const data = keep ? frame.data.slice(0) : frame.data;
            if (keep) receiveWriter.write(frame);
            self.postMessage({
                msg: 'video-frame',
                type: frame.type,
                rtp: rtpOf(frame, md),
                payloadType: md.payloadType,
                mimeType: md.mimeType,
                width: md.width,
                height: md.height,
                frameId: md.frameId,
                dependencies: md.dependencies,
                receiveTime: md.receiveTime,
                captureTime: md.captureTime,
                t: absNow(),
                data,
            }, [data]);
        },
    })).catch((err) => self.postMessage({ msg: 'error', where: 'receive-video', error: String(err) }));
}

self.onmessage = async (e) => {
    const cmd = e.data && e.data.cmd;
    if (cmd === 'keyframe') {
        try {
            if (!receiveTransformer) throw new Error('no receive transformer');
            if (typeof receiveTransformer.sendKeyFrameRequest !== 'function') throw new Error('sendKeyFrameRequest not supported');
            await receiveTransformer.sendKeyFrameRequest();
            self.postMessage({ msg: 'keyframe-result', ok: true });
        } catch (err) {
            self.postMessage({ msg: 'keyframe-result', ok: false, error: String(err && err.message || err) });
        }
    } else if (cmd === 'generate-keyframe') {
        try {
            if (!sendVideoTransformer) throw new Error('no send-video transformer');
            await sendVideoTransformer.generateKeyFrame();
            self.postMessage({ msg: 'generate-keyframe-result', ok: true });
        } catch (err) {
            self.postMessage({ msg: 'generate-keyframe-result', ok: false, error: String(err && err.message || err) });
        }
    } else if (cmd === 'pass-back') {
        if (['keys', 'none', 'all'].includes(e.data.mode)) passBack = e.data.mode;
    } else if (cmd === 'drop') {
        dropNext += e.data.count | 0;
    }
};
