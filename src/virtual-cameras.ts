import { BoundingBox, Vec3 } from 'playcanvas';

import { Events } from './events';
import { BrowserFileSystem } from './io';
import { PngCompressor } from './png-compressor';
import { Scene } from './scene';
import { ZipFileSystem } from '@playcanvas/splat-transform';

/** A single POI marker placed by the user in the scene. */
type PoiMarker = {
    label: string;
    position: Vec3;
};

/** A resolved virtual camera — position, look-at target, and metadata. */
type VirtualCamera = {
    position: Vec3;
    target: Vec3;
    tier: 'global' | 'poi';
    poiIndex: number;   // -1 for global cameras
};

// ---------------------------------------------------------------------------
// Fibonacci upper-hemisphere sampling
// ---------------------------------------------------------------------------

/**
 * Generate `count` positions distributed on an upper-hemisphere band
 * around `centroid` at the given `radius`.
 *
 * Elevation is clamped to [minElevationDeg, maxElevationDeg] so that
 * cameras never sit right on the equator (horizontal) or look straight
 * down (where 3DGS models typically have no training data).
 *
 * Uses the Fibonacci lattice for uniform angular spacing.
 */
const generateUpperHemisphereFibonacci = (
    centroid: Vec3,
    radius: number,
    count: number,
    minElevationDeg = 5,
    maxElevationDeg = 90
): Vec3[] => {
    const positions: Vec3[] = [];
    const goldenAngle = Math.PI * (1 + Math.sqrt(5));   // ≈ 2.399 rad ≈ 137.5°

    // cosθ range: elevation 0° → cosθ=0, elevation 90° → cosθ=1
    // We sample cosθ in [sin(minElev), sin(maxElev)]
    const cosMin = Math.sin(minElevationDeg * Math.PI / 180);
    const cosMax = Math.sin(Math.min(maxElevationDeg, 89.9) * Math.PI / 180);

    for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count;
        const cosTheta = cosMin + (cosMax - cosMin) * t;
        const sinTheta = Math.sqrt(1 - cosTheta * cosTheta);
        const phi = goldenAngle * i;

        const x = centroid.x + radius * sinTheta * Math.cos(phi);
        const y = centroid.y + radius * cosTheta;
        const z = centroid.z + radius * sinTheta * Math.sin(phi);

        positions.push(new Vec3(x, y, z));
    }

    return positions;
};

// ---------------------------------------------------------------------------
// Two-tier camera list builder
// ---------------------------------------------------------------------------

const GLOBAL_COUNT = 40;
const CLOSEUP_TOTAL = 60;

/**
 * Build the full list of 100 virtual cameras using the two-tier strategy:
 *   Tier 1 — 40 global cameras orbiting the whole scene bounding box
 *   Tier 2 — 60 close-up cameras split evenly across all POIs
 *
 * @param pois        - Array of user-placed POI markers
 * @param sceneBound  - World-space AABB of the full scene
 * @param totalCameras - Total camera count (default 100)
 */
const buildVirtualCameraList = (
    pois: PoiMarker[],
    sceneBound: BoundingBox,
    totalCameras = 100
): VirtualCamera[] => {
    const cameras: VirtualCamera[] = [];

    // Scale the split proportionally if the user changes totalCameras
    const globalCount = Math.round(totalCameras * (GLOBAL_COUNT / 100));
    const closeupTotal = totalCameras - globalCount;

    // ---- Tier 1: global orbit cameras ----
    const sceneCentroid = pois.length > 0
        ? pois.reduce((acc, p) => acc.add(p.position), new Vec3()).mulScalar(1 / pois.length)
        : sceneBound.center.clone();

    // Global orbit radius — 1.5× the scene half-extents diagonal
    const globalRadius = sceneBound.halfExtents.length() * 1.5;

    // Cap global cameras at 60° elevation — top-down views have no data
    const globalPositions = generateUpperHemisphereFibonacci(sceneCentroid, globalRadius, globalCount, 5, 60);
    for (const pos of globalPositions) {
        cameras.push({
            position: pos,
            target: sceneCentroid.clone(),
            tier: 'global',
            poiIndex: -1
        });
    }

    // ---- Tier 2: per-POI close-up cameras ----
    if (pois.length > 0) {
        const perPoi = Math.floor(closeupTotal / pois.length);
        const closeupRadius = sceneBound.halfExtents.length() * 0.4;

        for (let pi = 0; pi < pois.length; pi++) {
            const poi = pois[pi];
            // Give any leftover cameras to the last POI
            const count = pi === pois.length - 1 ? closeupTotal - perPoi * pi : perPoi;
            const positions = generateUpperHemisphereFibonacci(poi.position, closeupRadius, count);

            for (const pos of positions) {
                cameras.push({
                    position: pos,
                    target: poi.position.clone(),
                    tier: 'poi',
                    poiIndex: pi
                });
            }
        }
    }

    return cameras;
};

// ---------------------------------------------------------------------------
// Camera intrinsic/extrinsic extraction
// ---------------------------------------------------------------------------

type CameraEntry = {
    id: number;
    img_name: string;
    width: number;
    height: number;
    position: [number, number, number];
    rotation: [[number, number, number], [number, number, number], [number, number, number]];
    fx: number;
    fy: number;
};

/**
 * Extract camera intrinsics and extrinsics from the current SuperSplat camera
 * state after an offscreen render. The result matches the cameras.json format
 * used by the segmentation pipeline exactly.
 */
const extractCameraEntry = (scene: Scene, id: number, imgName: string, width: number, height: number): CameraEntry => {
    const camera = scene.camera;
    const pcCamera = camera.camera;

    // Focal length in pixels from vertical FOV
    const fy = height / (2 * Math.tan((camera.fov * Math.PI / 180) / 2));
    const fx = fy * (width / height);

    // World-space camera position
    const pos = camera.position;

    // World-to-camera rotation — extract the upper-left 3×3 from the view matrix
    // PlayCanvas viewMatrix is column-major: data[col*4 + row]
    const vm = pcCamera.viewMatrix;
    const d = vm.data;

    // Row-major 3×3 rotation (world-to-camera)
    // PlayCanvas uses OpenGL convention (Y-up, Z-backward).
    // 3DGS/COLMAP expects OpenCV convention (Y-down, Z-forward).
    // We convert by negating the Y (row 1) and Z (row 2) axes.
    const rotation: [[number, number, number], [number, number, number], [number, number, number]] = [
        [d[0], d[4], d[8]],
        [-d[1], -d[5], -d[9]],
        [-d[2], -d[6], -d[10]]
    ];

    return {
        id,
        img_name: imgName,
        width,
        height,
        position: [pos.x, pos.y, pos.z],
        rotation,
        fx,
        fy
    };
};

// ---------------------------------------------------------------------------
// Batch render & export
// ---------------------------------------------------------------------------

/**
 * Wait for a postrender event (one frame has been rendered).
 */
const waitForPostRender = (scene: Scene): Promise<void> => {
    return new Promise<void>((resolve) => {
        const handle = scene.events.on('postrender', () => {
            handle.off();
            resolve();
        });
    });
};

/**
 * Render all virtual cameras and write images + cameras.json to `folderHandle`.
 *
 * Folder structure written:
 *   <folder>/images/00000.png … 00099.png
 *   <folder>/cameras.json
 *
 * Fires progressStart / progressUpdate / progressEnd events.
 */
const batchRenderAndExport = async (
    scene: Scene,
    events: Events,
    virtualCameras: VirtualCamera[],
    width: number,
    height: number,
    folderHandle?: FileSystemDirectoryHandle
): Promise<void> => {
    const total = virtualCameras.length;
    events.fire('progressStart', `Generating ${total} virtual cameras…`, true);

    let cancelled = false;
    const cancelHandle = events.on('progressCancel', () => {
        cancelled = true;
    });

    const compressor = new PngCompressor();
    const cameraEntries: CameraEntry[] = [];

    let zipFs: any;
    let imagesFolderHandle: any;

    if (folderHandle) {
        imagesFolderHandle = await folderHandle.getDirectoryHandle('images', { create: true });
    } else {
        const browserFs = new BrowserFileSystem('virtual_cameras.zip');
        const browserWriter = await browserFs.createWriter('virtual_cameras.zip');
        zipFs = new ZipFileSystem(browserWriter);
    }

    try {
        // Enter offscreen render mode — disables UI overlays and gizmos
        scene.camera.startOffscreenMode(width, height);
        scene.camera.renderOverlays = false;
        scene.gizmoLayer.enabled = false;

        for (let i = 0; i < total; i++) {
            if (cancelled) break;

            const vc = virtualCameras[i];

            // Move the camera to this virtual position
            scene.camera.setPose(vc.position, vc.target, 0);
            scene.camera.onUpdate(0);   // force-apply pose immediately

            // Trigger a render
            scene.forceRender = true;
            await waitForPostRender(scene);

            // Read pixels from the offscreen render target
            const { mainTarget, workTarget } = scene.camera;
            scene.dataProcessor.copyRt(mainTarget, workTarget);

            const data = new Uint8Array(width * height * 4);
            await workTarget.colorBuffer.read(0, 0, width, height, { renderTarget: workTarget, data });

            // Flip Y (WebGL origin is bottom-left)
            const line = new Uint8Array(width * 4);
            for (let y = 0; y < height / 2; y++) {
                const top = y * width * 4;
                const bottom = (height - y - 1) * width * 4;
                line.set(data.subarray(top, top + width * 4));
                data.copyWithin(top, bottom, bottom + width * 4);
                data.set(line, bottom);
            }

            // Compress to PNG
            const pngBuffer = await compressor.compress(new Uint32Array(data.buffer), width, height);

            // Write PNG to images/ subfolder
            const imgName = `${String(i).padStart(5, '0')}.png`;
            if (folderHandle) {
                const fileHandle = await imagesFolderHandle.getFileHandle(imgName, { create: true });
                const writable = await fileHandle.createWritable();
                await writable.write(pngBuffer);
                await writable.close();
            } else {
                const imgWriter = await zipFs.createWriter(`images/${imgName}`);
                await imgWriter.write(pngBuffer);
                await imgWriter.close();
            }

            // Extract camera data for cameras.json
            cameraEntries.push(extractCameraEntry(scene, i, imgName, width, height));

            events.fire('progressUpdate', {
                text: `Rendered ${i + 1} / ${total} cameras`,
                progress: ((i + 1) / total) * 100
            });
        }

        if (!cancelled) {
            // Write cameras.json
            const json = JSON.stringify(cameraEntries, null, 2);
            if (folderHandle) {
                const jsonHandle = await folderHandle.getFileHandle('cameras.json', { create: true });
                const jsonWritable = await jsonHandle.createWritable();
                await jsonWritable.write(json);
                await jsonWritable.close();
            } else {
                const jsonWriter = await zipFs.createWriter('cameras.json');
                await jsonWriter.write(new TextEncoder().encode(json));
                await jsonWriter.close();
            }
        }
    } finally {
        if (zipFs) {
            await zipFs.close();
        }
        cancelHandle.off();
        scene.camera.endOffscreenMode();
        scene.camera.renderOverlays = true;
        scene.gizmoLayer.enabled = true;
        scene.forceRender = true;
        events.fire('progressEnd');
    }
};

export {
    PoiMarker,
    VirtualCamera,
    buildVirtualCameraList,
    batchRenderAndExport,
    extractCameraEntry
};
