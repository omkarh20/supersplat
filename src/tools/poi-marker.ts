import { Color, Vec3, Entity, StandardMaterial, TranslateGizmo, ScaleGizmo } from 'playcanvas';

import { Events } from '../events';
import { Scene } from '../scene';
import { PoiMarker } from '../virtual-cameras';

/**
 * POI Marker Tool
 *
 * Allows the user to click on the 3D model to place named Points of Interest
 * that guide the virtual camera placement algorithm.
 */
class PoiMarkerTool {
    activate: () => void;
    deactivate: () => void;
    active = false;

    private markers: { label: string; entity: Entity }[] = [];
    private translateGizmo: TranslateGizmo;
    private scaleGizmo: ScaleGizmo;
    private activeEntity: Entity | null = null;
    private gizmoMode: 'translate' | 'scale' = 'translate';

    constructor(events: Events, scene: Scene, canvasContainer: HTMLElement) {
        // Instantiate gizmos locally
        this.translateGizmo = new TranslateGizmo(scene.camera.camera, scene.gizmoLayer);
        this.scaleGizmo = new ScaleGizmo(scene.camera.camera, scene.gizmoLayer);

        // Force uniform scale
        ['x', 'y', 'z', 'yz', 'xz', 'xy'].forEach((axis) => {
            this.scaleGizmo.enableShape(axis as 'x' | 'y' | 'z' | 'yz' | 'xz' | 'xy', false);
        });

        // Update renders when gizmos move
        this.translateGizmo.on('transform:move', () => {
            scene.forceRender = true;
        });
        this.scaleGizmo.on('transform:move', () => {
            scene.forceRender = true;
        });

        const attachGizmo = (entity: Entity | null) => {
            this.translateGizmo.detach();
            this.scaleGizmo.detach();
            if (entity) {
                if (this.gizmoMode === 'translate') {
                    this.translateGizmo.attach([entity]);
                } else {
                    this.scaleGizmo.attach([entity]);
                }
            }
            scene.forceRender = true;
        };

        events.on('poi.gizmoMode', (mode: 'translate' | 'scale') => {
            this.gizmoMode = mode;
            attachGizmo(this.activeEntity);
        });

        // ---- Click handler ----
        const onClick = async (e: PointerEvent) => {
            if (!this.active) return;

            const rect = canvasContainer.getBoundingClientRect();
            const x = (e.clientX - rect.left) / rect.width;
            const y = (e.clientY - rect.top) / rect.height;

            const result = await scene.camera.intersect(x, y);
            if (!result) return;

            const label = `POI ${this.markers.length + 1}`;

            // Create visible bounding box entity
            const entity = new Entity(label);
            entity.setPosition(result.position);

            // Initial scale proportional to scene
            const initScale = scene.bound.halfExtents.length() * 0.1;
            entity.setLocalScale(initScale, initScale, initScale);

            // Add a box model component with a semi-transparent material
            const material = new StandardMaterial();
            material.diffuse = new Color(1, 0.5, 0); // Orange
            material.opacity = 0.3;
            material.blendType = 2; // BLEND_NORMAL
            material.depthWrite = false;
            material.update();

            entity.addComponent('render', {
                type: 'box',
                material: material,
                layers: [scene.gizmoLayer.id]
            });

            scene.app.root.addChild(entity);

            this.markers.push({ label, entity });

            this.activeEntity = entity;
            attachGizmo(this.activeEntity);

            events.fire('poi.added', this.getMarkerData(this.markers.length - 1), this.markers.length - 1);
            scene.forceRender = true;
        };

        // Select an existing marker via events (triggered by UI panel)
        events.on('poi.select', (index: number) => {
            if (index >= 0 && index < this.markers.length) {
                this.activeEntity = this.markers[index].entity;
                attachGizmo(this.activeEntity);
            }
        });

        // ---- Public event API ----

        events.on('poi.remove', (index: number) => {
            if (index >= 0 && index < this.markers.length) {
                const item = this.markers.splice(index, 1)[0];
                if (this.activeEntity === item.entity) {
                    this.activeEntity = null;
                    attachGizmo(null);
                }
                item.entity.destroy();
                events.fire('poi.listChanged', this.getMarkerList());
                scene.forceRender = true;
            }
        });

        events.on('poi.clear', () => {
            this.markers.forEach(m => m.entity.destroy());
            this.markers.length = 0;
            this.activeEntity = null;
            attachGizmo(null);
            events.fire('poi.listChanged', this.getMarkerList());
            scene.forceRender = true;
        });

        events.function('poi.list', () => this.getMarkerList());

        events.on('poi.setLabel', (index: number, label: string) => {
            if (index >= 0 && index < this.markers.length) {
                this.markers[index].label = label;
                events.fire('poi.listChanged', this.getMarkerList());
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
            this.translateGizmo.detach();
            this.scaleGizmo.detach();
            scene.forceRender = true;
        };
    }

    private getMarkerData(index: number): PoiMarker {
        const item = this.markers[index];
        return {
            label: item.label,
            position: item.entity.getPosition().clone(),
            scale: item.entity.getLocalScale().clone()
        };
    }

    private getMarkerList(): PoiMarker[] {
        return this.markers.map((_, i) => this.getMarkerData(i));
    }
}

export { PoiMarkerTool };
