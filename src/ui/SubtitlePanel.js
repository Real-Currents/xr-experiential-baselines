import * as THREE from "three";
import { Text } from "troika-three-text";
import { VIDEO_QUAD_Y_RECENTER_DELTA_METERS } from "../setup/setupVideoLayerManager.js";

/**
 * Creates a head-locked subtitle panel with smooth-follow (lerp) physics.
 *
 * The panel floats 1.5m in front of the camera, 0.25m below eye level,
 * minus half of `VIDEO_QUAD_Y_RECENTER_DELTA_METERS` (split between pre-recenter height and full video shift),
 * and follows head rotation with an elastic delay (lerp factor 0.08).
 *
 * Uses the same dual-mode pattern as setupVideoLayerManager:
 * - WebGL fallback: THREE.Mesh panel rendered in the scene
 * - XR Quad Layer: (future) XRQuadLayer rendered via compositor
 *
 * @param {string} initialText - Text to display on the panel
 * @returns {object} Subtitle panel manager with update(), setText(), and mesh accessors
 */
export default function createSubtitlePanel(initialText = "Welcome...") {

    const panelWidth = 1.4;
    const followDistance = 1.5;
    const verticalOffset = 0;
    const lerpFactor = 0.08;

    // ---- Layout -------------------------------------------------------------------------
    // The panel is a vertical stack of rows (text rows and widget rows), laid out top to
    // bottom. Its height is recomputed from the rows whenever one is added or a text row
    // changes size; the top edge stays put and the panel grows/shrinks downward.
    //
    // Margins are the ones the panel had with "Welcome..." plus the video-delay slider:
    //  - a single-line text row is TEXT_ROW_HEIGHT tall with the text centred, i.e. TEXT_PAD
    //    above and below the text; extra lines add their own height to the row;
    //  - every widget row is followed by WIDGET_GAP (also the bottom margin after the last one).
    const FONT_SIZE = 0.04;
    const LINE_HEIGHT = 1.2;                      // troika's 'normal' line height
    const TEXT_ROW_HEIGHT = 0.25;                 // original panel height, one line of text
    const TEXT_PAD = (TEXT_ROW_HEIGHT - FONT_SIZE * LINE_HEIGHT) / 2;
    const WIDGET_GAP = 0.03;
    const SIDE_MARGIN = 0.03;
    const TOP_EDGE = TEXT_ROW_HEIGHT / 2;         // fixed: where the original panel's top was
    const TEXT_MAX_WIDTH = panelWidth - 2 * 0.05; // long text wraps and makes its row taller

    /** @type {{ kind: 'text'|'widget', object: THREE.Object3D, extra?: THREE.Object3D[], height: number }[]} */
    const rows = [];

    // Panel background mesh (geometry is rebuilt by layout())
    const panelGeometry = new THREE.PlaneGeometry(panelWidth, TEXT_ROW_HEIGHT);

    // Round-corner effect via a canvas texture
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 92;
    const ctx = canvas.getContext("2d");
    drawRoundedRect(ctx, 0, 0, canvas.width, canvas.height, 16, "rgba(26, 26, 26, 0.7)");
    const panelTexture = new THREE.CanvasTexture(canvas);

    const panelMaterial = new THREE.MeshBasicMaterial({
        map: panelTexture,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
    });

    const panelMesh = new THREE.Mesh(panelGeometry, panelMaterial);
    panelMesh.renderOrder = 999;

    // Group everything
    const subtitleGroup = new THREE.Group();
    subtitleGroup.add(panelMesh);

    let currentHeight = 0;

    /**
     * Position every row from the top edge down and size the background to fit.
     * Called automatically; exposed for widgets whose size changes.
     */
    function layout() {
        let cursor = TOP_EDGE;
        for (const row of rows) {
            const y = cursor - row.height / 2;
            row.object.position.y = y;
            if (row.extra) for (const o of row.extra) o.position.y = y;
            cursor -= row.height;
            if (row.kind === "widget") cursor -= WIDGET_GAP;
        }
        const height = Math.max(TEXT_ROW_HEIGHT, TOP_EDGE - cursor);

        panelMesh.position.y = TOP_EDGE - height / 2;
        if (Math.abs(height - currentHeight) > 1e-6) {
            currentHeight = height;
            panelMesh.geometry.dispose();
            panelMesh.geometry = new THREE.PlaneGeometry(panelWidth, height);
            canvas.height = Math.round(canvas.width * height / panelWidth);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            drawRoundedRect(ctx, 0, 0, canvas.width, canvas.height, 16, "rgba(26, 26, 26, 0.7)");
            panelTexture.needsUpdate = true;
        }
    }

    function makeText(text, fontSize, opacity, z) {
        const t = new Text();
        t.text = text;
        t.fontSize = fontSize;
        t.lineHeight = LINE_HEIGHT;
        t.maxWidth = TEXT_MAX_WIDTH;
        t.textAlign = "center";
        t.color = 0xffffff;
        t.anchorX = "center";
        t.anchorY = "middle";
        t.position.z = z;
        t.material.transparent = true;
        if (opacity < 1) t.material.opacity = opacity;
        return t;
    }

    /** Row height for a text mesh, from its laid-out block (falls back to one line). */
    function textRowHeight(textMesh) {
        const info = textMesh.textRenderInfo;
        const textHeight = info ? info.blockBounds[3] - info.blockBounds[1] : FONT_SIZE * LINE_HEIGHT;
        return textHeight + 2 * TEXT_PAD;
    }

    /**
     * Add a row of text. Its row grows with wrapped or multi-line text.
     *
     * @param {string} text
     * @param {{ glow?: boolean }} [options] - glow: add the dim, slightly larger copy behind it
     * @returns {{ setText: function(string): void }}
     */
    function addText(text, { glow = false } = {}) {
        const main = makeText(text, FONT_SIZE, 1, 0.001); // slightly in front of panel
        const extra = glow ? [makeText(text, FONT_SIZE * 1.05, 0.3, 0.0005)] : [];
        const row = { kind: "text", object: main, extra, height: TEXT_ROW_HEIGHT };
        rows.push(row);
        subtitleGroup.add(main, ...extra);

        const relayout = () => {
            row.height = textRowHeight(main);
            layout();
        };
        main.sync(relayout);
        for (const e of extra) e.sync();
        layout();

        return {
            setText(newText) {
                main.text = newText;
                main.sync(relayout);
                for (const e of extra) { e.text = newText; e.sync(); }
            },
        };
    }

    /**
     * Add a widget row (e.g. the video-delay slider) below everything added so far.
     *
     * @param {THREE.Object3D} object - widget to add
     * @param {number} width - widget width in metres (before scaling)
     * @param {number} height - widget height in metres (before scaling)
     */
    function addWidget(object, width, height) {
        // HTMLMesh sizes are 1 mm per CSS pixel; enlarge up to 3x, but never wider than the panel.
        const scale = Math.min(3, (panelWidth - 2 * SIDE_MARGIN) / width);
        object.scale.setScalar(scale);
        object.position.set(0, 0, 0.002);
        object.renderOrder = 1000;
        rows.push({ kind: "widget", object, height: height * scale });
        subtitleGroup.add(object);
        layout();
    }

    // The subtitle line itself: first row, with the glow copy.
    const subtitle = addText(initialText, { glow: true });

    // Reusable vectors to avoid per-frame allocation
    const _direction = new THREE.Vector3();
    const _targetPosition = new THREE.Vector3();

    let initialized = false;

    /**
     * Update subtitle panel position to follow camera with smooth lag.
     * Call this every frame from the render loop.
     *
     * @param {THREE.Camera} camera - The active camera (or XR camera)
     */
    function update(camera) {
        camera.getWorldDirection(_direction);

        _targetPosition
            .copy(camera.position)
            .add(_direction.multiplyScalar(followDistance));
        _targetPosition.y += verticalOffset;
        _targetPosition.y -= VIDEO_QUAD_Y_RECENTER_DELTA_METERS * 0.5;

        if (!initialized) {
            // Snap to target on first frame (no lerp delay)
            subtitleGroup.position.copy(_targetPosition);
            initialized = true;
        } else {
            subtitleGroup.position.lerp(_targetPosition, lerpFactor);
        }

        subtitleGroup.lookAt(camera.position);
    }

    /**
     * Update the subtitle (first row). The panel resizes if the text wraps or adds lines.
     *
     * @param {string} newText
     */
    function setText(newText) {
        subtitle.setText(newText);
    }

    /**
     * WebGL fallback: add the subtitle group to the scene.
     * Mirrors the initVideoLayer(false, ...) pattern from setupVideoLayerManager.
     */
    function initSubtitleLayer(scene) {
        scene.add(subtitleGroup);
    }

    /**
     * Remove subtitle from scene.
     * Mirrors clearVideoLayer pattern.
     */
    function clearSubtitleLayer(scene) {
        scene.remove(subtitleGroup);
    }

    return {
        update,
        setText,
        addText,
        addWidget,
        /** @deprecated use addWidget */
        attachBelowText: addWidget,
        layout,
        initSubtitleLayer,
        clearSubtitleLayer,
        get group() { return subtitleGroup; },
        get mesh() { return panelMesh; },
    };
}

/**
 * Draw a filled rounded rectangle on a canvas context.
 */
function drawRoundedRect(ctx, x, y, width, height, radius, fillStyle) {
    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
    ctx.fill();
}
