import { BooleanInput, Button, Container, Label, NumericInput, SelectInput } from '@playcanvas/pcui';

import { Events } from '../events';
import { Scene } from '../scene';
import { PoiMarker, batchRenderAndExport, buildVirtualCameraList, drawCameraFrustums } from '../virtual-cameras';

// Marker dot colors (CSS) matching the PlayCanvas Color array in poi-marker.ts
const MARKER_CSS_COLORS = [
    '#ff3333', '#33ff33', '#3399ff', '#ffcc00',
    '#ff6600', '#cc00ff', '#00ffcc', '#ff0099'
];

/**
 * Virtual Camera Panel
 *
 * Floating panel that allows the user to:
 *  1. Place POI markers on the 3D model
 *  2. Configure camera count and render resolution
 *  3. Trigger the batch render & export pipeline
 */
class VirtualCameraPanel extends Container {
    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'virtual-camera-panel',
            class: 'panel',
            hidden: true
        };

        super(args);

        // Get scene lazily when needed (it is guaranteed to exist by the time any button is clicked)
        const getScene = (): Scene => events.invoke('scene');

        // Stop pointer events bubbling to the canvas
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((name) => {
            this.dom.addEventListener(name, (e: Event) => e.stopPropagation());
        });

        // ----------------------------------------------------------------
        // Header
        // ----------------------------------------------------------------

        const header = new Container({ class: 'panel-header' });

        const icon = new Label({ text: '\uE048', class: 'panel-header-icon' });
        const title = new Label({ text: 'Virtual Cameras', class: 'panel-header-label' });
        const closeBtn = new Label({ text: '\uE132', class: 'panel-header-button' });

        closeBtn.dom.addEventListener('click', () => {
            this.hidden = true;
            events.fire('virtualCameraPanel.visible', false);
        });

        header.append(icon);
        header.append(title);
        header.append(closeBtn);
        this.append(header);

        // ----------------------------------------------------------------
        // Step 1 — Place markers section
        // ----------------------------------------------------------------

        const step1Header = new Container({ class: 'vc-section-header' });
        step1Header.dom.innerHTML = '<span class="vc-step-badge">1</span><span>Mark Points of Interest</span>';
        this.append(step1Header);

        // Place Marker toggle button
        const placeMarkerBtn = new Button({
            id: 'vc-place-marker-btn',
            class: 'vc-btn',
            text: '⊕  Place Marker'
        });

        let markerToolActive = false;

        placeMarkerBtn.dom.addEventListener('click', () => {
            if (markerToolActive) {
                events.fire('tool.deactivate');
            } else {
                events.fire('tool.poiMarker');
            }
        });

        events.on('tool.activated', (toolName: string) => {
            markerToolActive = toolName === 'poiMarker';
            placeMarkerBtn.dom.classList.toggle('active', markerToolActive);
            placeMarkerBtn.text = markerToolActive ? '✕  Stop Placing' : '⊕  Place Marker';
        });

        events.on('tool.deactivated', () => {
            if (markerToolActive) {
                markerToolActive = false;
                placeMarkerBtn.dom.classList.remove('active');
                placeMarkerBtn.text = '⊕  Place Marker';
            }
        });

        this.append(placeMarkerBtn);

        // Gizmo mode selector
        const gizmoModeLabel = new Label({ text: 'Gizmo Mode', class: 'vc-setting-label' });
        const gizmoModeInput = new SelectInput({
            id: 'vc-gizmo-mode',
            class: 'vc-setting-input',
            options: [
                { v: 'translate', t: 'Move (Translate)' },
                { v: 'scale', t: 'Scale (Resize)' }
            ],
            value: 'translate'
        });
        gizmoModeInput.on('change', (val: string) => {
            events.fire('poi.gizmoMode', val);
        });

        const gizmoModeContainer = new Container({ class: 'vc-setting-row' });
        gizmoModeContainer.append(gizmoModeLabel);
        gizmoModeContainer.append(gizmoModeInput);
        this.append(gizmoModeContainer);

        // Marker list
        const markerList = new Container({ id: 'vc-marker-list' });
        this.append(markerList);

        // Clear all button
        const clearAllBtn = new Button({
            id: 'vc-clear-all-btn',
            class: 'vc-btn-secondary',
            text: 'Clear All Markers'
        });
        clearAllBtn.dom.addEventListener('click', () => {
            events.fire('poi.clear');
        });
        this.append(clearAllBtn);

        // Rebuild the marker list UI
        const rebuildMarkerList = (markers: PoiMarker[]) => {
            markerList.dom.innerHTML = '';

            if (markers.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'vc-empty-hint';
                empty.textContent = 'Click on the model to place markers';
                markerList.dom.appendChild(empty);
                return;
            }

            markers.forEach((marker, index) => {
                const row = document.createElement('div');
                row.className = 'vc-marker-row';

                const dot = document.createElement('span');
                dot.className = 'vc-marker-dot';
                dot.style.background = MARKER_CSS_COLORS[index % MARKER_CSS_COLORS.length];

                const label = document.createElement('input');
                label.className = 'vc-marker-label';
                label.type = 'text';
                label.value = marker.label;
                label.addEventListener('change', () => {
                    events.fire('poi.setLabel', index, label.value);
                });

                const coords = document.createElement('span');
                coords.className = 'vc-marker-coords';
                coords.textContent = `(${marker.position.x.toFixed(2)}, ${marker.position.y.toFixed(2)}, ${marker.position.z.toFixed(2)})`;

                const del = document.createElement('span');
                del.className = 'vc-marker-delete';
                del.textContent = '✕';
                del.title = 'Remove marker';
                del.addEventListener('click', (e) => {
                    e.stopPropagation();
                    events.fire('poi.remove', index);
                });

                row.addEventListener('click', (e) => {
                    if (e.target !== label) {
                        events.fire('poi.select', index);
                    }
                });

                row.appendChild(dot);
                row.appendChild(label);
                row.appendChild(coords);
                row.appendChild(del);
                markerList.dom.appendChild(row);
            });
        };

        rebuildMarkerList([]);

        events.on('poi.listChanged', (markers: PoiMarker[]) => {
            rebuildMarkerList(markers);
        });

        events.on('poi.added', () => {
            const markers = (events.invoke('poi.list') as PoiMarker[]) || [];
            rebuildMarkerList(markers);
        });

        // ----------------------------------------------------------------
        // Step 2 — Configure cameras
        // ----------------------------------------------------------------

        const step2Header = new Container({ class: 'vc-section-header' });
        step2Header.dom.innerHTML = '<span class="vc-step-badge">2</span><span>Camera Settings</span>';
        this.append(step2Header);

        const settingsGrid = new Container({ id: 'vc-settings-grid' });

        // Camera count
        const countLabel = new Label({ text: 'Total Cameras', class: 'vc-setting-label' });
        const countInput = new NumericInput({
            id: 'vc-camera-count',
            class: 'vc-setting-input',
            value: 100,
            min: 10,
            max: 500,
            precision: 0,
            step: 10
        });

        // Resolution
        const resLabel = new Label({ text: 'Resolution', class: 'vc-setting-label' });
        const resInput = new SelectInput({
            id: 'vc-resolution',
            class: 'vc-setting-input',
            options: [
                { v: '1024x768', t: '1024 × 768' },
                { v: '1280x720', t: '1280 × 720 (HD)' },
                { v: '1920x1080', t: '1920 × 1080 (Full HD)' },
                { v: '2560x1440', t: '2560 × 1440 (2K)' }
            ],
            value: '1920x1080'
        });

        // Preview Toggle
        let renderFrustums = false;
        const previewLabel = new Label({ text: 'Preview Cameras', class: 'vc-setting-label' });
        const previewInput = new BooleanInput({
            id: 'vc-preview-toggle',
            class: 'vc-setting-input',
            value: false
        });
        previewInput.on('change', (val: boolean) => {
            renderFrustums = val;
            getScene().forceRender = true;
        });

        settingsGrid.append(countLabel);
        settingsGrid.append(countInput);
        settingsGrid.append(resLabel);
        settingsGrid.append(resInput);
        settingsGrid.append(previewLabel);
        settingsGrid.append(previewInput);
        this.append(settingsGrid);

        // Render frustums during prerender if active
        events.on('prerender', () => {
            if (renderFrustums) {
                const markers = (events.invoke('poi.list') as PoiMarker[]) || [];
                const total = Math.round(countInput.value ?? 100);
                const scene = getScene();
                
                const resParts = (resInput.value as string).split('x');
                const width = parseInt(resParts[0], 10);
                const height = parseInt(resParts[1], 10);
                const aspect = width / height;
                const fov = events.invoke('camera.fov') ?? 60;

                const cameras = buildVirtualCameraList(markers, scene.bound, total, fov);
                drawCameraFrustums(scene, cameras, fov, aspect);
            }
        });

        // Strategy summary (updates dynamically)
        const strategySummary = new Label({
            id: 'vc-strategy-summary',
            text: '40 global + 60 per-POI close-ups (no POIs placed yet)'
        });
        this.append(strategySummary);

        const updateSummary = () => {
            const markers = (events.invoke('poi.list') as PoiMarker[]) || [];
            const total = Math.round(countInput.value ?? 100);
            const globalCount = Math.round(total * 0.4);
            const closeupTotal = total - globalCount;
            const nPois = markers.length;

            if (nPois === 0) {
                strategySummary.text = `${globalCount} global + ${closeupTotal} close-up cameras (place markers first)`;
            } else {
                const perPoi = Math.floor(closeupTotal / nPois);
                strategySummary.text = `${globalCount} global + ${perPoi} close-ups × ${nPois} POI${nPois > 1 ? 's' : ''} = ${globalCount + perPoi * nPois} cameras`;
            }
        };

        countInput.on('change', updateSummary);
        events.on('poi.listChanged', updateSummary);
        events.on('poi.added', updateSummary);
        updateSummary();

        // ----------------------------------------------------------------
        // Step 3 — Generate & Export
        // ----------------------------------------------------------------

        const step3Header = new Container({ class: 'vc-section-header' });
        step3Header.dom.innerHTML = '<span class="vc-step-badge">3</span><span>Export</span>';
        this.append(step3Header);

        const generateBtn = new Button({
            id: 'vc-generate-btn',
            class: 'vc-btn-primary',
            text: '⬇  Generate & Export'
        });

        generateBtn.dom.addEventListener('click', async () => {
            const markers = (events.invoke('poi.list') as PoiMarker[]) || [];

            if (markers.length === 0) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: 'No markers placed',
                    message: 'Please place at least one Point of Interest marker before generating cameras.'
                });
                return;
            }

            // Open folder picker if supported, otherwise fallback to ZIP export
            let folderHandle: FileSystemDirectoryHandle | undefined;
            if (window.showDirectoryPicker) {
                try {
                    folderHandle = await (window as any).showDirectoryPicker({
                        id: 'VirtualCamerasExport',
                        mode: 'readwrite'
                    });
                } catch (e) {
                    if ((e as DOMException).name === 'AbortError') return;
                    await events.invoke('showPopup', {
                        type: 'error',
                        header: 'Folder selection failed',
                        message: String(e)
                    });
                    return;
                }
            }

            // Parse resolution
            const resParts = (resInput.value as string).split('x');
            const width = parseInt(resParts[0], 10);
            const height = parseInt(resParts[1], 10);
            const totalCameras = Math.round(countInput.value ?? 100);

            // Get scene via events (guaranteed to exist at click time)
            const scene = getScene();

            // Build camera list
            const virtualCameras = buildVirtualCameraList(markers, scene.bound, totalCameras);

            generateBtn.enabled = false;
            try {
                await batchRenderAndExport(scene, events, virtualCameras, width, height, folderHandle);
            } finally {
                generateBtn.enabled = true;
            }
        });

        this.append(generateBtn);
    }
}

export { VirtualCameraPanel };
