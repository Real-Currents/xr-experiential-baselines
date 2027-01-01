import * as THREE from "three";
import { HTMLMesh } from "three/addons/interactive/HTMLMesh.js";
import { SOURCE_MODES, getSourceMode, setSourceMode, onSourceModeChange } from "../config/sourceMode.js";
import { forwardMouseEvents } from "./VideoDelaySlider.js";

/**
 * Two-option radio selector, "Live input" / "Playback recording", drawn in the scene so it
 * works in WebGL and in XR (same technique as the video delay slider: a hidden DOM element
 * rasterized into an HTMLMesh).
 *
 * HTMLMesh forwards input as synthetic mouse events, which do not reliably change a radio's
 * checked state, so each row handles its own clicks and sets the mode; the radios only show it.
 *
 * Mouse input on the desktop: forwardMouseEvents (VideoDelaySlider.js).
 * XR controllers: XRGuiPointer (register `mesh` with it).
 *
 * @returns {{ group: THREE.Group, mesh: HTMLMesh, width: number, height: number }}
 */
export default function createSourceModeSelector (renderer, camera, eventElement) {

    const OPTIONS = [
        { value: SOURCE_MODES.LIVE, label: "Live input" },
        { value: SOURCE_MODES.PLAYBACK, label: "Playback recording" },
    ];

    // Styled like the lil-gui panel below it (same width, colours and font).
    const root = document.createElement("div");
    root.style.cssText = [
        "position:fixed", "left:0", "top:0", "width:320px", "box-sizing:border-box",
        "padding:6px 8px", "background:#1f1f1f", "color:#ebebeb",
        "font:11px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif",
        "visibility:hidden", "z-index:-1", "pointer-events:none",
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "Visualizer feed source";
    title.style.cssText = "font-weight:600;padding:2px 0 6px 0";
    root.appendChild(title);

    const radios = new Map();
    for (const opt of OPTIONS) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;height:24px;padding:0 4px;background:#2c2c2c;margin-bottom:3px";
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "source-mode";
        input.value = opt.value;
        input.style.cssText = "margin:0;width:14px;height:14px;accent-color:#2cc9ff";
        const text = document.createElement("span");
        text.textContent = opt.label;
        row.append(input, text);
        // Synthetic clicks land on the row and on its children; selecting is idempotent.
        row.addEventListener("click", () => setSourceMode(opt.value));
        root.appendChild(row);
        radios.set(opt.value, input);
    }
    document.body.appendChild(root);

    function show (mode) {
        for (const [value, input] of radios) {
            input.checked = value === mode;
            // `checked` is a property, not an attribute: mirror it so the MutationObserver
            // inside HTMLTexture also sees the change.
            if (value === mode) input.setAttribute("checked", ""); else input.removeAttribute("checked");
        }
    }
    show(getSourceMode());

    const group = new THREE.Group();
    const mesh = new HTMLMesh(root);
    group.add(mesh);
    const { width, height } = mesh.geometry.parameters;

    onSourceModeChange((mode) => {
        show(mode);
        mesh.material.map.update();
    });

    forwardMouseEvents(mesh, renderer, camera, eventElement);

    return { group, mesh, width, height };
}
