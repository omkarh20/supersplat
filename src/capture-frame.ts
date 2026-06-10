/**
 * Capture a clean rendered frame from the current camera viewpoint along with
 * the full camera intrinsic/extrinsic data needed for 3D reprojection.
 *
 * This hooks into SuperSplat's existing offscreen render pipeline (render.offscreen)
 * so the output is a clean image of just the 3DGS model — no UI, no gizmos, no grid.
 *
 * Usage: After loading a model in SuperSplat, open the browser console and run:
 *   window.captureFrame()
 *   window.captureFrame(1920, 1080)   // custom resolution
 */

import { Events } from './events';
import { Scene } from './scene';
import { PngCompressor } from './png-compressor';

const downloadBlob = (data: ArrayBuffer | Uint8Array, filename: string, mimeType: string) => {
    const blob = new Blob([data as BlobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const el = document.createElement('a');
    el.download = filename;
    el.href = url;
    el.click();
    URL.revokeObjectURL(url);
};

const registerCaptureFrame = (scene: Scene, events: Events) => {
    let compressor: PngCompressor;

    const captureFrame = async (width = 1024, height = 768) => {
        console.log(`[captureFrame] Rendering ${width}x${height} offscreen frame...`);

        // Use the existing offscreen render pipeline — this renders just the
        // 3DGS model with no UI overlays, gizmos, or grid.
        const pixelData: Uint8Array = await events.invoke('render.offscreen', width, height);

        if (!pixelData || pixelData.length === 0) {
            console.error('[captureFrame] Offscreen render returned no data.');
            return;
        }

        // --- Extract camera data BEFORE the offscreen mode is ended ---
        // The offscreen render has already ended by the time we get here,
        // but the camera position/orientation hasn't changed, so the matrices
        // are still valid.
        const camera = scene.camera;
        const pcCamera = camera.camera; // PlayCanvas CameraComponent

        const cameraData = {
            // Image dimensions
            width,
            height,

            // Intrinsics
            fov_deg: camera.fov,
            aspect: width / height,
            near: camera.near,
            far: camera.far,

            // Focal length in pixels (derived from vertical FOV)
            // fy = height / (2 * tan(fov/2))
            // fx = fy * aspect  (for square pixels)
            fy: height / (2 * Math.tan((camera.fov * Math.PI / 180) / 2)),
            fx: (height / (2 * Math.tan((camera.fov * Math.PI / 180) / 2))) * (width / height),

            // Principal point (assuming centered)
            cx: width / 2,
            cy: height / 2,

            // Extrinsics — camera world transform (4x4 column-major)
            // This is the camera-to-world matrix.
            worldTransform: Array.from(camera.worldTransform.data),

            // View matrix (world-to-camera, 4x4 column-major)
            viewMatrix: Array.from(pcCamera.viewMatrix.data),

            // Full projection matrix (4x4 column-major)
            projectionMatrix: Array.from(pcCamera.projectionMatrix.data),

            // Camera world-space position
            position: {
                x: camera.position.x,
                y: camera.position.y,
                z: camera.position.z
            },

            // Camera forward direction
            forward: {
                x: camera.forward.x,
                y: camera.forward.y,
                z: camera.forward.z
            }
        };

        // --- Download camera data as JSON ---
        const jsonStr = JSON.stringify(cameraData, null, 2);
        downloadBlob(new TextEncoder().encode(jsonStr), 'camera_data.json', 'application/json');
        console.log('[captureFrame] camera_data.json downloaded.');

        // --- Compress pixels to PNG and download ---
        if (!compressor) {
            compressor = new PngCompressor();
        }

        const pngBuffer = await compressor.compress(
            new Uint32Array(pixelData.buffer),
            width,
            height
        );

        downloadBlob(pngBuffer, 'capture.png', 'image/png');
        console.log('[captureFrame] capture.png downloaded.');
        console.log('[captureFrame] Done! Both files saved.');
    };

    // Expose to the browser console
    (window as any).captureFrame = captureFrame;

    console.log('[captureFrame] Ready. Run window.captureFrame() or window.captureFrame(width, height) in the console.');
};

export { registerCaptureFrame };
