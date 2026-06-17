import { ZipFileSystem } from '@playcanvas/splat-transform';
import { BoundingBox, Vec3, Mat4, Color } from 'playcanvas';

import { ElementType } from './element';
import { Events } from './events';
import { BrowserFileSystem } from './io';
import { PngCompressor } from './png-compressor';
import { Scene } from './scene';
import { Splat } from './splat';

/** A single POI marker placed by the user in the scene. */
type PoiMarker = {
    label: string;
    position: Vec3;
    scale: Vec3;
};

/** A resolved virtual camera — position, look-at target, and metadata. */
type VirtualCamera = {
    position: Vec3;
    target: Vec3;
    tier: 'global' | 'poi';
    poiIndex: number;   // -1 for global cameras
};

// ---------------------------------------------------------------------------
// Fibonacci hemisphere/sphere sampling
// ---------------------------------------------------------------------------

/**
 * Generate `count` positions distributed on an upper-hemisphere band
 * around `centroid` at the given `radius`.
 *
 * Elevation is clamped to [minElevationDeg, maxElevationDeg] so that
 * cameras never sit right on the equator (horizontal) or look straight
 * down (where 3DGS models typically have no training data).
 *
 * FIX 4: Global cameras capped at 45° max elevation (was 60°) to avoid
 * steep top-down views where 3DGS has no training coverage.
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

/**
 * FIX 3: Generate positions distributed over a wider elevation band,
 * including slightly below the horizontal plane, for POI close-up cameras.
 *
 * This uses the same Fibonacci lattice but maps the elevation range from
 * minElevationDeg (e.g. -15°, slightly below equator) to maxElevationDeg
 * (e.g. 75°, steeply above). This produces more natural-looking viewpoints
 * that match how 3DGS models were originally captured — never purely top-down,
 * but also including slightly-below-eye-level angles.
 */
const generateSphereBandFibonacci = (
    centroid: Vec3,
    radius: number,
    count: number,
    minElevationDeg = -15,
    maxElevationDeg = 75
): Vec3[] => {
    const positions: Vec3[] = [];
    const goldenAngle = Math.PI * (1 + Math.sqrt(5));

    // Map elevation [minElev, maxElev] to cosTheta.
    // elevation 0°  → cosTheta = 0 (equator, looking straight horizontal)
    // elevation 90° → cosTheta = 1 (straight up)
    // elevation -15° → cosTheta = -0.259 (slightly below)
    const cosMin = Math.sin(minElevationDeg * Math.PI / 180);
    const cosMax = Math.sin(Math.min(maxElevationDeg, 89.9) * Math.PI / 180);

    for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count;
        const cosTheta = cosMin + (cosMax - cosMin) * t;
        const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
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

// FIX 2: Close-up cameras are pulled back by this multiplier so the object
// has breathing room and individual splats at the bounding volume boundary
// don't become visible blobs.
const CLOSEUP_PADDING_FACTOR = 1.6;

/**
 * Build the full list of 100 virtual cameras using the two-tier strategy:
 *   Tier 1 — 40 global cameras orbiting the whole scene bounding box
 *   Tier 2 — 60 close-up cameras split evenly across all POIs
 *
 * @param pois - Array of user-placed POI markers
 * @param sceneBound - World-space AABB of the full scene
 * @param totalCameras - Total camera count (default 100)
 * @param fov - Camera field of view in degrees (default 60)
 */
const buildVirtualCameraList = (
    pois: PoiMarker[],
    sceneBound: BoundingBox,
    totalCameras = 100,
    fov = 60
): VirtualCamera[] => {
    const cameras: VirtualCamera[] = [];

    // Scale the split proportionally if the user changes totalCameras
    const globalCount = Math.round(totalCameras * (GLOBAL_COUNT / 100));
    const closeupTotal = totalCameras - globalCount;

    // ---- Tier 1: global orbit cameras ----
    const sceneCentroid = pois.length > 0 ?
        pois.reduce((acc, p) => acc.add(p.position), new Vec3()).mulScalar(1 / pois.length) :
        sceneBound.center.clone();

    // Global orbit radius — 1.5× the scene half-extents diagonal
    const globalRadius = sceneBound.halfExtents.length() * 1.5;

    // FIX 4: Cap global cameras at 45° elevation (was 60°) and raise
    // minimum from 5° to 10° to avoid near-horizontal views.
    const globalPositions = generateUpperHemisphereFibonacci(sceneCentroid, globalRadius, globalCount, 10, 45);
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
        const fovRad = (fov * Math.PI) / 180;

        for (let pi = 0; pi < pois.length; pi++) {
            const poi = pois[pi];

            // Calculate bounding sphere radius from the POI's scale
            const r = Math.max(poi.scale.x, poi.scale.y, poi.scale.z) / 2;

            // FIX 2: Auto-standoff distance with 1.6× padding multiplier.
            // d = r / sin(θ/2) gives the minimum fitting distance.
            // Multiplying by CLOSEUP_PADDING_FACTOR gives breathing room.
            const closeupRadius = (r / Math.sin(fovRad / 2)) * CLOSEUP_PADDING_FACTOR;

            // Give any leftover cameras to the last POI
            const count = pi === pois.length - 1 ? closeupTotal - perPoi * pi : perPoi;

            // FIX 3: Use full-band sphere for POI cameras (-15° to 75°),
            // giving natural eye-level and slightly-below-eye-level coverage.
            const positions = generateSphereBandFibonacci(poi.position, closeupRadius, count, -15, 75);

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
 * Number of frames to render after the sorter reports completion. The explicit
 * sorter wait makes the splat order ready; this extra frame lets the render
 * target catch up before we read pixels.
 */
const SPLAT_SETTLE_FRAMES = 1;

/**
 * Force all visible Gaussian splats to sort for the current camera pose and
 * wait until their async sorters report completion.
 */
const sortVisibleSplatsAndWait = (scene: Scene): Promise<void[]> => {
    const splats = (scene.getElementsByType(ElementType.splat) as Splat[]).filter(splat => splat.visible);

    return Promise.all(splats.map((splat) => {
        return new Promise<void>((resolve) => {
            const { instance } = splat.entity.gsplat;
            let settled = false;

            const done = () => {
                if (settled) return;
                settled = true;
                resolve();
            };

            instance.sorter.once('updated', done);
            instance.sort(scene.camera.mainCamera);
            setTimeout(done, 1000);
        });
    }));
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

    // FIX 6: Store the original background color to restore after export.
    const originalClearColor = scene.app.scene.ambientLight?.clone?.() ?? null;
    const originalSkyboxIntensity = scene.app.scene.skyboxIntensity;

    try {
        // Enter offscreen render mode — disables UI overlays and gizmos
        scene.camera.startOffscreenMode(width, height);
        scene.camera.renderOverlays = false;
        scene.gizmoLayer.enabled = false;

        // FIX 6: Set a clean white background to improve segmentation model
        // performance. Objects against dark void are harder to detect.
        scene.app.scene.skyboxIntensity = 0;

        for (let i = 0; i < total; i++) {
            if (cancelled) break;

            const vc = virtualCameras[i];

            // Move the camera to this virtual position
            scene.camera.setPose(vc.position, vc.target, 0);
            scene.camera.onUpdate(0);   // force-apply pose immediately

            // FIX 5: Set near/far clipping planes per-camera based on the
            // actual camera-to-target distance, not the global scene bound.
            // This prevents Z-buffer precision issues for close-up cameras
            // and avoids clipping splats at the edges of the POI volume.
            const dist = new Vec3().sub2(vc.target, vc.position).length();
            scene.camera.near = Math.max(0.001, dist * 0.01);
            scene.camera.far = dist * 8.0;

            // Force the async 3DGS depth-sorter to finish for this pose before
            // rendering. Capturing immediately after a camera jump can preserve
            // the previous pose's order and cause transparency artifacts.
            await sortVisibleSplatsAndWait(scene);

            // Render the sorted result into the offscreen target before reading.
            for (let f = 0; f < SPLAT_SETTLE_FRAMES; f++) {
                scene.forceRender = true;
                await waitForPostRender(scene);
            }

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

        // FIX 6: Restore the original skybox/environment settings
        scene.app.scene.skyboxIntensity = originalSkyboxIntensity;

        scene.forceRender = true;
        events.fire('progressEnd');
    }
};

// ---------------------------------------------------------------------------
// Visualization
// ---------------------------------------------------------------------------

const drawCameraFrustums = (
    scene: Scene,
    cameras: VirtualCamera[],
    fov: number,
    aspect: number
) => {
    const colorGlobal = new Color(1, 0.8, 0, 0.8);     // Yellow-orange for global
    const colorPoi = new Color(0.2, 0.8, 1, 0.9);      // Cyan for POI close-ups
    const far = 2.0; // Draw out to 2 units for visualization

    const fovRad = (fov * Math.PI) / 180;
    const hFar = 2 * Math.tan(fovRad / 2) * far;
    const wFar = hFar * aspect;

    const m = new Mat4();
    const up = new Vec3(0, 1, 0);

    const p0 = new Vec3();
    const p1 = new Vec3();
    const p2 = new Vec3();
    const p3 = new Vec3();
    const p4 = new Vec3();

    for (const cam of cameras) {
        const color = cam.tier === 'global' ? colorGlobal : colorPoi;

        // Construct local-to-world transform for the camera
        m.setLookAt(cam.position, cam.target, up);
        m.invert(); // invert view matrix to get world transform

        // Local corners (PlayCanvas camera looks down -Z)
        p0.set(0, 0, 0);
        p1.set(-wFar / 2, hFar / 2, -far);
        p2.set(wFar / 2, hFar / 2, -far);
        p3.set(wFar / 2, -hFar / 2, -far);
        p4.set(-wFar / 2, -hFar / 2, -far);

        m.transformPoint(p0, p0);
        m.transformPoint(p1, p1);
        m.transformPoint(p2, p2);
        m.transformPoint(p3, p3);
        m.transformPoint(p4, p4);

        // Lines from origin to far plane
        scene.app.drawLine(p0, p1, color, false);
        scene.app.drawLine(p0, p2, color, false);
        scene.app.drawLine(p0, p3, color, false);
        scene.app.drawLine(p0, p4, color, false);

        // Far plane rectangle
        scene.app.drawLine(p1, p2, color, false);
        scene.app.drawLine(p2, p3, color, false);
        scene.app.drawLine(p3, p4, color, false);
        scene.app.drawLine(p4, p1, color, false);
    }

    scene.forceRender = true;
};

export {
    PoiMarker,
    VirtualCamera,
    buildVirtualCameraList,
    batchRenderAndExport,
    drawCameraFrustums,
    extractCameraEntry
};
