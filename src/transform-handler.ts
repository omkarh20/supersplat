import { Mat4, Vec3 } from 'playcanvas';

import { EntityTransformHandler } from './entity-transform-handler';
import { Events } from './events';
import { Pivot } from './pivot';
import { registerPivotEvents } from './pivot';
import { Splat } from './splat';
import { SplatsTransformHandler } from './splats-transform-handler';

interface TransformHandler {
    activate: () => void;
    deactivate: () => void;
}

const registerTransformHandlerEvents = (events: Events) => {
    const transformHandlers: TransformHandler[] = [];

    const push = (handler: TransformHandler) => {
        if (transformHandlers.length > 0) {
            const transformHandler = transformHandlers[transformHandlers.length - 1];
            transformHandler.deactivate();
        }
        transformHandlers.push(handler);
        handler.activate();
    };

    const pop = () => {
        if (transformHandlers.length > 0) {
            const transformHandler = transformHandlers.pop();
            transformHandler.deactivate();
        }
        if (transformHandlers.length > 0) {
            const transformHandler = transformHandlers[transformHandlers.length - 1];
            transformHandler.activate();
        }
    };

    // bind transform target when selection changes
    const entityTransformHandler = new EntityTransformHandler(events);
    const splatsTransformHandler = new SplatsTransformHandler(events);

    const update = (splat: Splat) => {
        pop();
        if (splat) {
            if (splat.numSelected > 0) {
                push(splatsTransformHandler);
            } else {
                push(entityTransformHandler);
            }
        }
    };

    events.on('selection.changed', update);
    events.on('splat.stateChanged', update);

    events.on('transformHandler.push', (handler: TransformHandler) => {
        push(handler);
    });

    events.on('transformHandler.pop', () => {
        pop();
    });

    registerPivotEvents(events);

    // --- Keyboard translation (Alt + IJKLOP) ---
    // Track key states for 6 directional keys
    let keyForward = false;
    let keyBackward = false;
    let keyLeft = false;
    let keyRight = false;
    let keyDown = false;
    let keyUp = false;
    let keyDragging = false;  // whether we've started a pivot transform via keyboard

    const moveVec = new Vec3();

    // Cache the camera world transform, updated every frame via 'prerender'
    let cachedCameraWorldTransform: Mat4 | null = null;

    events.on('prerender', (worldTransform: Mat4) => {
        cachedCameraWorldTransform = worldTransform;
    });

    events.on('transform.key.forward', (down: boolean) => { keyForward = down; });
    events.on('transform.key.backward', (down: boolean) => { keyBackward = down; });
    events.on('transform.key.left', (down: boolean) => { keyLeft = down; });
    events.on('transform.key.right', (down: boolean) => { keyRight = down; });
    events.on('transform.key.down', (down: boolean) => { keyDown = down; });
    events.on('transform.key.up', (down: boolean) => { keyUp = down; });

    // Clear all keyboard translation keys when window loses focus
    const clearKeyTransform = () => {
        keyForward = false;
        keyBackward = false;
        keyLeft = false;
        keyRight = false;
        keyDown = false;
        keyUp = false;
    };

    window.addEventListener('blur', clearKeyTransform);

    // On each frame, apply keyboard translation to the pivot
    events.on('update', (deltaTime: number) => {
        const anyKeyPressed = keyForward || keyBackward || keyLeft || keyRight || keyDown || keyUp;

        if (!anyKeyPressed) {
            // If we were dragging and all keys are now released, end the transform
            if (keyDragging) {
                const pivot = events.invoke('pivot') as Pivot;
                if (pivot) {
                    pivot.end();
                }
                keyDragging = false;
            }
            return;
        }

        // Check that we have a valid selection with a transform handler active
        const splat = events.invoke('selection') as Splat;
        if (!splat) return;

        const pivot = events.invoke('pivot') as Pivot;
        if (!pivot) return;

        if (!cachedCameraWorldTransform) return;

        // Start the transform on first key press
        if (!keyDragging) {
            pivot.start();
            keyDragging = true;
        }

        // Calculate movement direction in camera space
        const forward = (keyForward ? 1 : 0) - (keyBackward ? 1 : 0);
        const strafe = (keyRight ? 1 : 0) - (keyLeft ? 1 : 0);
        const vertical = (keyUp ? 1 : 0) - (keyDown ? 1 : 0);

        if (forward || strafe || vertical) {
            // Base speed: scale by distance to pivot to keep movement proportional
            let distance = 10;
            if (cachedCameraWorldTransform) {
                distance = pivot.transform.position.distance(cachedCameraWorldTransform.getTranslation());
            }
            // clamp distance so we don't go too crazy when very far
            distance = Math.max(1, Math.min(distance, 1000));
            const speed = distance * deltaTime;

            moveVec.set(0, 0, 0);

            // Forward/backward along camera's forward direction (projected to XZ horizontal plane)
            if (forward) {
                const zAxis = cachedCameraWorldTransform.getZ();
                zAxis.y = 0;
                zAxis.normalize();
                moveVec.add(zAxis.mulScalar(-forward * speed));
            }

            // Left/right along camera's right direction (projected to XZ horizontal plane)
            if (strafe) {
                const xAxis = cachedCameraWorldTransform.getX();
                xAxis.y = 0;
                xAxis.normalize();
                moveVec.add(xAxis.mulScalar(strafe * speed));
            }

            // Up/down in world Y axis
            if (vertical) {
                moveVec.y += vertical * speed;
            }

            // Apply movement to the pivot position
            const pos = pivot.transform.position.clone().add(moveVec);
            pivot.moveTRS(pos, pivot.transform.rotation, pivot.transform.scale);

            // Force render so the user sees movement immediately
            events.invoke('scene.dirty');
        }
    });
};

export { registerTransformHandlerEvents, TransformHandler };
