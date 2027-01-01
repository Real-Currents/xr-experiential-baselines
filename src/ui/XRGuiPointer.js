import * as THREE from "three";

/**
 * Lets XR controllers use the in-scene GUI (HTMLMesh widgets: the source selector, the video
 * delay slider). Each controller gets a visible ray and a cursor dot where it hits a widget;
 * the trigger (select) presses, drags and releases like a mouse button.
 *
 * Events go to the HTMLMesh as { type: 'mousedown'|'mousemove'|'mouseup'|'click', data: uv },
 * the same form the desktop mouse path (forwardMouseEvents) uses, so the widgets behave the
 * same in 2D and in XR.
 *
 * Call update() once per frame before rendering. isPointingAtGui() tells the scene to ignore
 * a trigger press meant for the GUI (e.g. not to toggle playback behind the panel).
 */
export default class XRGuiPointer {
    constructor (renderer, scene) {
        this.renderer = renderer;
        this.meshes = [];
        this.raycaster = new THREE.Raycaster();
        this._event = { type: "", data: new THREE.Vector2() };
        this.controllers = [];

        const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
        for (let i = 0; i < 2; i++) {
            const ctrl = renderer.xr.getController(i);
            const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0x7fe7ff, transparent: true, opacity: 0.8, depthWrite: false }));
            line.name = "guiRay"; line.renderOrder = 2000; line.visible = false; line.frustumCulled = false;
            ctrl.add(line);
            const cursor = new THREE.Mesh(
                new THREE.SphereGeometry(0.008, 12, 8),
                new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false, transparent: true })
            );
            cursor.name = "guiCursor"; cursor.renderOrder = 2001; cursor.visible = false;
            scene.add(cursor);
            const c = { ctrl, line, cursor, hit: null, uv: new THREE.Vector2(), sentUv: new THREE.Vector2(-1, -1), pressed: null };
            ctrl.addEventListener("selectstart", () => this._press(c));
            ctrl.addEventListener("selectend", () => this._release(c));
            ctrl.addEventListener("disconnected", () => { this._release(c); c.hit = null; });
            this.controllers.push(c);
        }
    }

    /** @param {THREE.Mesh} mesh an HTMLMesh (or anything that understands the mouse events) */
    add (mesh) { if (!this.meshes.includes(mesh)) this.meshes.push(mesh); }

    isPointingAtGui () { return this.controllers.some(c => c.hit || c.pressed); }

    update () {
        const presenting = this.renderer.xr.isPresenting;
        const targets = presenting ? this.meshes.filter(m => isShown(m)) : [];
        for (const m of targets) m.updateWorldMatrix(true, false);

        for (const c of this.controllers) {
            if (!presenting || !c.ctrl.visible) {
                c.line.visible = false; c.cursor.visible = false; c.hit = null;
                continue;
            }
            c.ctrl.updateWorldMatrix(true, false);
            this.raycaster.setFromXRController(c.ctrl);

            let hit = null;
            if (c.pressed) {
                // dragging: keep talking to the widget the press started on
                hit = this.raycaster.intersectObject(c.pressed, false)[0] || null;
            } else {
                hit = this.raycaster.intersectObjects(targets, false)[0] || null;
            }
            c.hit = hit && hit.uv ? { mesh: hit.object, point: hit.point, distance: hit.distance } : null;
            if (c.hit) c.uv.set(hit.uv.x, 1 - hit.uv.y);

            c.line.visible = true;
            c.line.scale.z = c.hit ? c.hit.distance : 3;
            c.cursor.visible = !!c.hit;
            if (c.hit) c.cursor.position.copy(c.hit.point);

            const target = c.pressed || (c.hit && c.hit.mesh);
            if (target && (c.hit || c.pressed) && c.uv.distanceToSquared(c.sentUv) > 1e-6) {
                this._send(target, "mousemove", c.uv);
                c.sentUv.copy(c.uv);
            }
        }
    }

    _press (c) {
        if (!c.hit || c.pressed) return;
        c.pressed = c.hit.mesh;
        this._send(c.pressed, "mousedown", c.uv);
    }

    _release (c) {
        if (!c.pressed) return;
        const mesh = c.pressed;
        c.pressed = null;
        this._send(mesh, "mouseup", c.uv);
        if (c.hit && c.hit.mesh === mesh) this._send(mesh, "click", c.uv);
    }

    _send (mesh, type, uv) {
        this._event.type = type;
        this._event.data.copy(uv);
        mesh.dispatchEvent(this._event);
    }
}

function isShown (obj) {
    for (let o = obj; o; o = o.parent) if (!o.visible) return false;
    return true;
}
