import * as THREE from "three";

/**
 * XRQuadLayer center Y in `local-floor` (meters above physical floor), before stationary W+V.
 * With `updateVideoQuadLayerPosition` (stationaryView.js), final Y ≈ this + viewerMid.y;
 * use ~0 so the quad midpoint sits near eye height when V tracks the headset.
 * WebGL stereo mesh vertical placement uses `videoCenterY` from main (see git 4efab14); this path is separate.
 */
const VIDEO_QUAD_LAYER_Y_OFFSET_METERS = 0;

const XR_QUAD_VIDEO_HEIGHT = 2208;
const XR_QUAD_VIDEO_REDUCER = 0.00090579710;

/**
 * Meters: former XRQuadLayer base Y before recentering (`(height * reducer) / 2`, half quad height).
 * Subtitle panel is lowered by this same amount to match the video shift.
 */
export const VIDEO_QUAD_Y_RECENTER_DELTA_METERS = (XR_QUAD_VIDEO_HEIGHT * XR_QUAD_VIDEO_REDUCER) / 2;

/** Meters: bottom edge of the WebGL video plane before the raise below (default `videoCenterY`). */
const WEBGL_VIDEO_BOTTOM_Y = -2.0;

/**
 * Meters: how far the video is raised, the WebGL plane and the XRQuadLayer together (they stay in
 * sync). Puts the video's bottom edge on the arrangement world's hole-punch quad's bottom edge,
 * which stays at the un-raised quad's bottom (Y offset - half quad height). Both sit at the same
 * depth, so they also line up from the camera. = 1.0 m.
 */
export const VIDEO_PLANE_RAISE_METERS =
    (VIDEO_QUAD_LAYER_Y_OFFSET_METERS - VIDEO_QUAD_Y_RECENTER_DELTA_METERS) - WEBGL_VIDEO_BOTTOM_Y;

/**
 * Meters: moves the video (WebGL plane and XRQuadLayer) AND the hole-punch quad together, so
 * their bottom edges stay aligned. The hole-punch quad follows via videoQuadLayerBasePosition.
 */
export const VIDEO_AND_HOLE_Y_SHIFT_METERS = -0.5;

// These definition make it possible to try different versions THREE in the package deps
const PlaneGeometry = ("PlaneBufferGeometry" in THREE) ?
    THREE.PlaneBufferGeometry : THREE.PlaneGeometry;

const SphereGeometry = ("SphereBufferGeometry" in THREE) ?
    THREE.SphereBufferGeometry : THREE.SphereGeometry;

export default function setupVideoLayerManager (
    video,
    videoWidth = 2064,
    videoHeight = 2208,
    videoReducer = 0.090579710,
    videoCenterX = 0.0,
    videoCenterY = WEBGL_VIDEO_BOTTOM_Y,
    videoDepthZ = -7.5,
    meshWidth = 5
) {

    const meshHeight = videoHeight / videoWidth * meshWidth;

    let webGLVideo = new THREE.Group();
    let webXRLayerVideo = null;

    // Detect Wolvic browser
    const isWolvic = /Wolvic/i.test(navigator.userAgent);

    // three.js sizes a video texture's GPU storage from the element's width/height
    // attributes (not videoWidth/videoHeight). index.html hardcodes 2064x2208, but the
    // AV1 MP4 is 4128x2208 (side-by-side), so every frame upload overflowed the storage
    // ("glTexSubImage2D: Offset overflows texture dimensions") and the video never drew.
    // Keep the attributes equal to the decoded size of whichever source the browser picked.
    function syncVideoElementSize () {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
            video.width = video.videoWidth;
            video.height = video.videoHeight;
        }
    }
    syncVideoElementSize();
    video.addEventListener('loadedmetadata', syncVideoElementSize);

    // VideoTexture, not Texture: three.js uploads a VideoTexture with texImage2D, which
    // Chromium copies on the GPU (~2 ms for 4128x2208). A plain Texture goes through
    // texStorage2D + texSubImage2D, which falls back to a CPU copy (~700 ms per frame)
    // and held the page at single-digit FPS. VideoTexture also flags new frames itself
    // via requestVideoFrameCallback.
    const texture = new THREE.VideoTexture(video);

    // Starting with Three.js r152, a "linear workflow" was enabled by default,
    // where sRGB input colors are converted to linear color space for rendering,
    // then converted back to sRGB for display. Updates to Color Management in
    // three.js r152 - [Discussion - three.js forum](https://discourse.threejs.org/t/updates-to-color-management-in-three-js-r152/50791)

    // Wolvic (based on Chromium/Firefox Reality) may handle WebGL color spaces
    // differently than Meta's Quest browser, leading to this double-conversion
    // issue where the video gets gamma-corrected twice.
    if (isWolvic) {
        // Wolvic applies extra gamma, so we need to pre-compensate
        // by providing "under-corrected" input
        texture.colorSpace = THREE.LinearSRGBColorSpace;
        // ... sort of works, but color space is still visibly "washed out".
    } else {
        // Quest browser and others handle sRGB correctly
        texture.colorSpace = THREE.SRGBColorSpace;
    }

    // A 4128x2208 frame is expensive to upload. Without these, three.js also regenerated
    // all 12 mipmap levels on every upload. The video plane is viewed close to 1:1, so plain
    // linear filtering is enough.
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;

    let textureUpdateInterval = 0;
    /** currentTime of the frame last sent to the GPU; skip re-uploading an unchanged (e.g. paused) frame. */
    let lastUploadedVideoTime = -1;

    let initialized = false;

    /** World-space offset W for the video XRQuadLayer (same values as initial XRRigidTransform position). */
    // Known before any quad layer exists, so the hole-punch quad can be placed without one
    // (live input mode creates no quad layer).
    const quadBaseY = VIDEO_QUAD_LAYER_Y_OFFSET_METERS + VIDEO_PLANE_RAISE_METERS + VIDEO_AND_HOLE_Y_SHIFT_METERS;
    let videoQuadLayerBasePosition = { x: 0, y: quadBaseY, z: videoDepthZ };

    function initVideoLayer (withWebXRLayer = false, renderer = null, scene = null, session = null, refSpace = null, webGLParent = null) {

        const parentForWebGL = webGLParent || scene;

        if (!withWebXRLayer || session === null) {

            if (textureUpdateInterval < 1) {
                textureUpdateInterval = setInterval(function () {
                    if (video.readyState >= video.HAVE_CURRENT_DATA && video.currentTime !== lastUploadedVideoTime) {
                        lastUploadedVideoTime = video.currentTime;
                        texture.needsUpdate = true;
                    }
                }, 1000 / 24);
            }

            // left

            // const geometry1 = new SphereGeometry( 500, 60, 40 );
            const geometry1 = new PlaneGeometry(meshWidth, meshHeight, 1, 1);
            // invert the geometry on the x-axis so that all of the faces point inward
            // geometry1.scale( - 1, 1, 1 );
            geometry1.translate(videoCenterX + videoReducer, videoCenterY + VIDEO_PLANE_RAISE_METERS + VIDEO_AND_HOLE_Y_SHIFT_METERS + meshHeight / 2, videoDepthZ);

            const uvs1 = geometry1.attributes.uv.array;

            for (let i = 0; i < uvs1.length; i += 2) {

                uvs1[i] *= 0.5;

            }

            const material1 = new THREE.MeshBasicMaterial({map: texture});

            const mesh1 = new THREE.Mesh(geometry1, material1);

            mesh1.layers.set(1); // display in left eye only
            webGLVideo.add(mesh1);

            // right

            // const geometry2 = new SphereGeometry( 500, 60, 40 );
            const geometry2 = new PlaneGeometry(meshWidth, meshHeight, 1, 1);
            // geometry2.scale( - 1, 1, 1 );
            geometry2.translate(videoCenterX - videoReducer, videoCenterY + VIDEO_PLANE_RAISE_METERS + VIDEO_AND_HOLE_Y_SHIFT_METERS + meshHeight / 2, videoDepthZ)

            const uvs2 = geometry2.attributes.uv.array;

            for (let i = 0; i < uvs2.length; i += 2) {

                uvs2[i] *= 0.5;

                // Render stereo image ("3D")
                uvs2[i] += 0.5;

            }

            const material2 = new THREE.MeshBasicMaterial({map: texture});

            const mesh2 = new THREE.Mesh(geometry2, material2);

            mesh2.layers.set(2); // display in right eye only
            webGLVideo.add(mesh2);

            console.log("Add video layer using WebGL plane geometry");

            parentForWebGL.add(webGLVideo);

            initialized = true;

            return webGLVideo;

        } else if (refSpace !== null) {

            let videoAngle = 96; // 110;
            let videoLayout = "stereo-left-right";
            let eqrtRadius = 10;
            const videoWidth = 2064;
            const videoHeight = XR_QUAD_VIDEO_HEIGHT;
            const videoReducer = XR_QUAD_VIDEO_REDUCER;

            const quadY = quadBaseY;
            videoQuadLayerBasePosition = { x: 0, y: quadY, z: videoDepthZ };

            // Create background EQR video layer.
            const mediaBinding = new XRMediaBinding(session);

            console.log("Create XRQuadLayer with XRMediaBinding");

            webXRLayerVideo = mediaBinding.createQuadLayer(
                video,
                {
                    layout: 'stereo-left-right',
                    width: videoWidth * videoReducer,
                    height: videoHeight * videoReducer,
                    space: refSpace,
                    transform: new XRRigidTransform(
                        { x: 0, y: quadY, z: videoDepthZ },
                        { x: 0, y: 0, z: 0, w: 1 }
                    )
                }
            );

            //  console.log("Create XREquirectLayer with XRMediaBinding");

            //  webXRLayerVideo = mediaBinding.createEquirectLayer(
            //      video,
            //      {
            //         // layout: 'stereo-left-right',
            //         layout: videoLayout,
            //         viewPixelWidth: videoWidth / (videoLayout === "stereo-left-right" ? 2 : 1),
            //         viewPixelHeight: videoHeight / (videoLayout === "stereo-top-bottom" ? 2 : 1),
            //         space: refSpace,
            //         // // Rotate by 45 deg to avoid stereo conflict with the 3D geometry.
            //         // transform: new XRRigidTransform(
            //         //   {},
            //         //   { x: 0, y: .28, z: 0, w: .96 }
            //         // )
            //         transform: new XRRigidTransform(
            //             {x: 0, y: -5, z: -10},
            //             // { x: -0.28, y: 0, z: 0, w: .96 }
            //         )
            //      }
            //  );
            //
            // webXRLayerVideo.centralHorizontalAngle = Math.PI * videoAngle / 180;
            // webXRLayerVideo.upperVerticalAngle = (Math.PI * videoAngle / 180) * 0.5; // Math.PI / 2.0 * 0.5;
            // webXRLayerVideo.lowerVerticalAngle = -(Math.PI * videoAngle / 180) * 0.5; // -Math.PI / 2.0 * 0.5;
            // webXRLayerVideo.radius = eqrtRadius;

            initialized = true;

            return webXRLayerVideo;
        }
    }

    function clearVideoLayer (withWebXRLayer = false, renderer = null, scene = null) {

        initialized = false;

        if (!withWebXRLayer) {

            console.log("Remove video layer from WebGL plane geometry");
            if (webGLVideo.parent) {

                webGLVideo.parent.remove(webGLVideo);

            } else if (scene) {

                scene.remove(webGLVideo);

            }

        }

        if (textureUpdateInterval > 0) {
            clearInterval(textureUpdateInterval);
        }

        textureUpdateInterval = 0;
    }

    return (
        Object.defineProperty(
            Object.defineProperty(
                {
                    initVideoLayer,
                    clearVideoLayer,
                    webGLVideo,
                    webXRLayerVideo,
                    get videoQuadLayerBasePosition () {

                        return videoQuadLayerBasePosition;

                    }
                },
                'videoLayerInitialized',
                {
                    get() {
                        return initialized;
                    },
                    set(new_state) {
                        initialized = new_state;
                    }
                }
            ),
            'video',
            {
                get() {
                    return video;
                },
                set(new_video) {
                    video = new_video;
                }
            }
        )
    );
}
