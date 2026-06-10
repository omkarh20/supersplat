import { Color, Vec3 } from 'playcanvas';

import { Events } from '../events';
import { Scene } from '../scene';
import { PoiMarker } from '../virtual-cameras';

/**
 * POI Marker Tool
 *
 * Allows the user to click on the 3D model to place named Points of Interest
 * that guide the virtual camera placement algorithm.
 *
 * Tool contract (as expected by ToolManager):
 *   activate()   — called when the tool is selected
 *   deactivate() — called when another tool is selected
 */
class PoiMarkerTool {
    activate: () => void;
    deactivate: () => void;
    active = false;

    private markers: PoiMarker[] = [];

    constructor(events: Events, scene: Scene, canvasContainer: HTMLElement) {

        // ---- Click handler ----
        // When active, any click on the canvas picks a 3D world position and adds a POI.

        const onClick = async (e: PointerEvent) => {
            if (!this.active) return;

            const rect = canvasContainer.getBoundingClientRect();
            // Normalize to 0-1 range
            const x = (e.clientX - rect.left) / rect.width;
            const y = (e.clientY - rect.top) / rect.height;

            const result = await scene.camera.intersect(x, y);
            if (!result) return;

            const label = `POI ${this.markers.length + 1}`;
            const marker: PoiMarker = {
                label,
                position: result.position.clone()
            };

            this.markers.push(marker);
            events.fire('poi.added', marker, this.markers.length - 1);
            scene.forceRender = true;
        };

        // ---- Visual gizmo rendering ----
        // Each frame, draw colored crosses at each marker position using the
        // PlayCanvas immediate-mode line API so we don't need extra entities.

        const MARKER_COLORS = [
            new Color(1, 0.2, 0.2),   // red
            new Color(0.2, 1, 0.2),   // green
            new Color(0.2, 0.6, 1),   // blue
            new Color(1, 0.8, 0),     // yellow
            new Color(1, 0.4, 0),     // orange
            new Color(0.8, 0, 1),     // purple
            new Color(0, 1, 0.8),     // cyan
            new Color(1, 0, 0.6)      // pink
        ];

        const drawMarkers = () => {
            if (this.markers.length === 0) return;

            const armLen = scene.bound.halfExtents.length() * 0.04;
            const va = new Vec3();
            const vb = new Vec3();

            for (let mi = 0; mi < this.markers.length; mi++) {
                const { position } = this.markers[mi];
                const color = MARKER_COLORS[mi % MARKER_COLORS.length];

                // Draw 3-axis cross (+X, +Y, +Z arms)
                const offsets = [
                    [armLen, 0, 0], [-armLen, 0, 0],
                    [0, armLen, 0], [0, -armLen, 0],
                    [0, 0, armLen], [0, 0, -armLen]
                ];

                for (let i = 0; i < offsets.length; i += 2) {
                    va.set(position.x + offsets[i][0], position.y + offsets[i][1], position.z + offsets[i][2]);
                    vb.set(position.x + offsets[i + 1][0], position.y + offsets[i + 1][1], position.z + offsets[i + 1][2]);
                    scene.app.drawLine(va, vb, color, true, scene.gizmoLayer);
                }
            }

            scene.forceRender = true;
        };

        events.on('prerender', drawMarkers);

        // ---- Public event API ----

        // Remove a POI by index
        events.on('poi.remove', (index: number) => {
            if (index >= 0 && index < this.markers.length) {
                this.markers.splice(index, 1);
                events.fire('poi.listChanged', this.markers.slice());
                scene.forceRender = true;
            }
        });

        // Clear all POIs
        events.on('poi.clear', () => {
            this.markers.length = 0;
            events.fire('poi.listChanged', this.markers.slice());
            scene.forceRender = true;
        });

        // Return the current markers list (used by the panel and camera generator)
        events.function('poi.list', () => this.markers.slice());

        // Update label for a specific marker
        events.on('poi.setLabel', (index: number, label: string) => {
            if (index >= 0 && index < this.markers.length) {
                this.markers[index].label = label;
                events.fire('poi.listChanged', this.markers.slice());
            }
        });

        // ---- Tool lifecycle ----

        this.activate = () => {
            this.active = true;
            canvasContainer.style.cursor = 'crosshair';
            canvasContainer.addEventListener('pointerup', onClick);
        };

        this.deactivate = () => {
            this.active = false;
            canvasContainer.style.cursor = '';
            canvasContainer.removeEventListener('pointerup', onClick);
        };
    }
}

export { PoiMarkerTool };
