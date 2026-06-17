import { Container } from '@playcanvas/pcui';

import { Events } from '../events';

const BACKEND_URL = 'http://localhost:8000';

// ── Types ────────────────────────────────────────────────────────────────────

interface PipelineConfig {
    // Metadata
    case_id: string;
    investigator: string;
    scene_description: string;
    // Video pre-processing
    frame_rate: string;
    blur_threshold: number;
    // COLMAP
    colmap_quality: string;
    colmap_matcher: string;
    colmap_camera_model: string;
    colmap_use_gpu: boolean;
    // 3DGS
    gs_iterations: number;
    gs_max_resolution: number;
    gs_densification_interval: number;
    // Segmentation
    seg_vote_ratio: number;
}

interface ProgressMsg {
    type: 'step_start' | 'log' | 'done';
    step?: number;
    total?: number;
    label?: string;
    progress?: number;
    text?: string;
    result_url?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Show one screen, hide all others. */
const showScreen = (screens: HTMLElement[], index: number) => {
    screens.forEach((s, i) => {
        s.classList.toggle('pw-active', i === index);
    });
};

// ── PipelineWizard ───────────────────────────────────────────────────────────

class PipelineWizard extends Container {

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'pipeline-wizard',
            hidden: true
        };
        super(args);

        // events is captured in the closure below

        // Stop canvas from receiving pointer events while wizard is open
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick', 'keydown', 'keyup'].forEach((name) => {
            this.dom.addEventListener(name, (e: Event) => e.stopPropagation());
        });

        // ── State ────────────────────────────────────────────────────────────
        let selectedFiles: File[] = [];
        let currentJobId: string | null = null;
        let progressSocket: WebSocket | null = null;
        let cancelRequested = false;

        // ── Dialog wrapper ───────────────────────────────────────────────────
        const dialog = document.createElement('div');
        dialog.className = 'pw-dialog';
        this.dom.appendChild(dialog);

        // ── Screen containers ────────────────────────────────────────────────
        const screens: HTMLElement[] = [];
        const makeScreen = () => {
            const el = document.createElement('div');
            el.className = 'pw-screen';
            dialog.appendChild(el);
            screens.push(el);
            return el;
        };

        // ════════════════════════════════════════════════════════════════════
        // SCREEN 0 — Start
        // ════════════════════════════════════════════════════════════════════
        const s0 = makeScreen();

        const s0title = document.createElement('div');
        s0title.className = 'pw-title';
        s0title.textContent = 'Virtual Investigation Tool';
        s0.appendChild(s0title);

        const s0sub = document.createElement('div');
        s0sub.className = 'pw-subtitle';
        s0sub.textContent = 'Upload a crime scene video or images to begin 3D reconstruction.';
        s0.appendChild(s0sub);

        // Drop zone
        const dropZone = document.createElement('div');
        dropZone.className = 'pw-drop-zone';
        dropZone.id = 'pw-drop-zone';

        const dropIcon = document.createElement('div');
        dropIcon.className = 'pw-drop-zone-icon';
        dropIcon.textContent = '⬆';
        dropZone.appendChild(dropIcon);

        const dropLabel = document.createElement('div');
        dropLabel.textContent = 'Drag & drop video or image folder here';
        dropZone.appendChild(dropLabel);

        const dropSub = document.createElement('div');
        dropSub.style.fontSize = '11px';
        dropSub.style.color = '#666';
        dropSub.textContent = 'or click to browse';
        dropZone.appendChild(dropSub);

        // Hidden file input
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.id = 'pw-file-input';
        fileInput.multiple = true;
        fileInput.accept = 'video/*,image/*';
        fileInput.style.display = 'none';
        s0.appendChild(fileInput);

        // File list display
        const fileList = document.createElement('ul');
        fileList.className = 'pw-file-list';
        fileList.id = 'pw-file-list';
        s0.appendChild(fileList);

        const updateFileList = () => {
            fileList.innerHTML = '';
            selectedFiles.forEach(f => {
                const li = document.createElement('li');
                li.textContent = `✓ ${f.name}`;
                fileList.appendChild(li);
            });
        };

        // Click on drop zone to open file picker
        dropZone.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            if (fileInput.files && fileInput.files.length > 0) {
                selectedFiles = Array.from(fileInput.files);
                updateFileList();
            }
        });

        // Drag events
        dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropZone.classList.add('pw-drag-over');
        });
        dropZone.addEventListener('dragleave', () => {
            dropZone.classList.remove('pw-drag-over');
        });
        dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropZone.classList.remove('pw-drag-over');
            if (e.dataTransfer?.files.length) {
                selectedFiles = Array.from(e.dataTransfer.files);
                updateFileList();
            }
        });

        s0.appendChild(dropZone);

        // Button row
        const s0Buttons = document.createElement('div');
        s0Buttons.className = 'pw-btn-row';

        const btnSkip = document.createElement('button');
        btnSkip.id = 'pw-btn-skip';
        btnSkip.className = 'pw-btn-secondary';
        btnSkip.textContent = 'Skip to Editor';
        btnSkip.addEventListener('click', () => {
            this.hidden = true;
        });

        const btnNext0 = document.createElement('button');
        btnNext0.id = 'pw-btn-to-configure';
        btnNext0.className = 'pw-btn-primary';
        btnNext0.textContent = 'Configure Pipeline →';
        btnNext0.addEventListener('click', () => {
            if (selectedFiles.length === 0) {
                alert('Please select at least one file before continuing.');
                return;
            }
            showScreen(screens, 1);
        });

        s0Buttons.appendChild(btnSkip);
        s0Buttons.appendChild(btnNext0);
        s0.appendChild(s0Buttons);

        // ════════════════════════════════════════════════════════════════════
        // SCREEN 1 — Configure
        // ════════════════════════════════════════════════════════════════════
        const s1 = makeScreen();

        const s1title = document.createElement('div');
        s1title.className = 'pw-title';
        s1title.textContent = 'Configure Pipeline';
        s1.appendChild(s1title);

        // Helper to build a collapsible config section
        const makeSection = (parent: HTMLElement, title: string) => {
            const header = document.createElement('div');
            header.className = 'pw-section-header';

            const headerText = document.createElement('span');
            headerText.textContent = title;
            header.appendChild(headerText);

            const toggle = document.createElement('span');
            toggle.className = 'pw-section-toggle';
            toggle.textContent = '▲';
            header.appendChild(toggle);

            parent.appendChild(header);

            const body = document.createElement('div');
            body.className = 'pw-section-body';
            parent.appendChild(body);

            let collapsed = false;
            header.addEventListener('click', () => {
                collapsed = !collapsed;
                body.classList.toggle('pw-collapsed', collapsed);
                toggle.textContent = collapsed ? '▼' : '▲';
            });

            return body;
        };

        // Helper to build a labelled setting row with a native select
        const makeSelectRow = (parent: HTMLElement, labelText: string, id: string, options: { value: string; label: string }[], defaultValue: string) => {
            const row = document.createElement('div');
            row.className = 'pw-setting-row';

            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            lbl.htmlFor = id;

            const sel = document.createElement('select');
            sel.id = id;

            options.forEach(opt => {
                const o = document.createElement('option');
                o.value = opt.value;
                o.textContent = opt.label;
                if (opt.value === defaultValue) o.selected = true;
                sel.appendChild(o);
            });

            row.appendChild(lbl);
            row.appendChild(sel);
            parent.appendChild(row);
            return sel;
        };

        // Helper for number input row
        const makeNumberRow = (parent: HTMLElement, labelText: string, id: string, defaultValue: number, min: number, max: number, step: number) => {
            const row = document.createElement('div');
            row.className = 'pw-setting-row';

            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            lbl.htmlFor = id;

            const inp = document.createElement('input');
            inp.type = 'number';
            inp.id = id;
            inp.value = String(defaultValue);
            inp.min = String(min);
            inp.max = String(max);
            inp.step = String(step);

            row.appendChild(lbl);
            row.appendChild(inp);
            parent.appendChild(row);
            return inp;
        };

        // Helper for text input row
        const makeTextRow = (parent: HTMLElement, labelText: string, id: string, placeholder = '') => {
            const row = document.createElement('div');
            row.className = 'pw-setting-row';

            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            lbl.htmlFor = id;

            const inp = document.createElement('input');
            inp.type = 'text';
            inp.id = id;
            inp.placeholder = placeholder;

            row.appendChild(lbl);
            row.appendChild(inp);
            parent.appendChild(row);
            return inp;
        };

        // Helper for textarea row
        const makeTextAreaRow = (parent: HTMLElement, labelText: string, id: string, placeholder = '') => {
            const row = document.createElement('div');
            row.className = 'pw-setting-row';

            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            lbl.htmlFor = id;

            const ta = document.createElement('textarea');
            ta.id = id;
            ta.placeholder = placeholder;
            ta.rows = 3;

            row.appendChild(lbl);
            row.appendChild(ta);
            parent.appendChild(row);
            return ta;
        };

        // Helper for checkbox row
        const makeCheckboxRow = (parent: HTMLElement, labelText: string, id: string, defaultChecked: boolean) => {
            const row = document.createElement('div');
            row.className = 'pw-setting-row pw-checkbox-row';

            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            lbl.htmlFor = id;

            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.id = id;
            chk.checked = defaultChecked;

            row.appendChild(lbl);
            row.appendChild(chk);
            parent.appendChild(row);
            return chk;
        };

        // ── Metadata section ──────────────────────────────────────────────
        const metaBody = makeSection(s1, 'Case Metadata');
        const metaCaseId = makeTextRow(metaBody, 'Case ID', 'pw-case-id', 'e.g. VIT-2026-001');
        const metaInvestigator = makeTextRow(metaBody, 'Investigator Name', 'pw-investigator', 'Full name');
        const metaDescription = makeTextAreaRow(metaBody, 'Scene Description', 'pw-scene-description', 'Brief description of the crime scene…');

        // ── Video Processing section ──────────────────────────────────────
        const videoBody = makeSection(s1, 'Video Pre-processing');
        const videoFrameRate = makeSelectRow(videoBody, 'Frame Extraction Rate', 'pw-frame-rate', [
            { value: '1', label: '1 FPS' },
            { value: '2', label: '2 FPS' },
            { value: '5', label: '5 FPS' },
            { value: 'all', label: 'All Frames' }
        ], '2');
        const videoBlurThreshold = makeNumberRow(videoBody, 'Blur Filter Threshold', 'pw-blur-threshold', 20, 0, 100, 1);

        // ── COLMAP section ────────────────────────────────────────────────
        const colmapBody = makeSection(s1, 'COLMAP (Structure-from-Motion)');
        const colmapQuality = makeSelectRow(colmapBody, 'Quality Preset', 'pw-colmap-quality', [
            { value: 'low', label: 'Low (fast)' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High (slow)' }
        ], 'medium');
        const colmapMatcher = makeSelectRow(colmapBody, 'Matcher Type', 'pw-colmap-matcher', [
            { value: 'exhaustive', label: 'Exhaustive' },
            { value: 'sequential', label: 'Sequential (video)' },
            { value: 'spatial', label: 'Spatial' }
        ], 'exhaustive');
        const colmapCameraModel = makeSelectRow(colmapBody, 'Camera Model', 'pw-colmap-camera-model', [
            { value: 'PINHOLE', label: 'PINHOLE' },
            { value: 'OPENCV', label: 'OPENCV (radial distortion)' },
            { value: 'SIMPLE_RADIAL', label: 'SIMPLE_RADIAL' }
        ], 'OPENCV');
        const colmapUseGpu = makeCheckboxRow(colmapBody, 'Use GPU / CUDA', 'pw-colmap-use-gpu', true);

        // ── 3DGS section ──────────────────────────────────────────────────
        const gsBody = makeSection(s1, '3D Gaussian Splatting (Training)');
        const gsIterations = makeNumberRow(gsBody, 'Training Iterations', 'pw-gs-iterations', 30000, 1000, 100000, 1000);
        const gsMaxResolution = makeSelectRow(gsBody, 'Max Image Resolution', 'pw-gs-max-resolution', [
            { value: '1024', label: '1K' },
            { value: '2048', label: '2K' },
            { value: '4096', label: '4K' },
            { value: '0', label: 'Uncapped' }
        ], '2048');
        const gsDensificationInterval = makeNumberRow(gsBody, 'Densification Interval', 'pw-gs-densification-interval', 100, 10, 1000, 10);

        // ── Segmentation section ──────────────────────────────────────────
        const segBody = makeSection(s1, 'Segmentation');
        const segVoteRatio = makeNumberRow(segBody, 'Vote Ratio Threshold', 'pw-seg-vote-ratio', 0.3, 0.0, 1.0, 0.05);

        const s1Buttons = document.createElement('div');
        s1Buttons.className = 'pw-btn-row';

        const btnBack1 = document.createElement('button');
        btnBack1.id = 'pw-btn-back-to-start';
        btnBack1.className = 'pw-btn-secondary';
        btnBack1.textContent = '← Back';
        btnBack1.addEventListener('click', () => showScreen(screens, 0));

        const btnStart = document.createElement('button');
        btnStart.id = 'pw-btn-start-pipeline';
        btnStart.className = 'pw-btn-primary';
        btnStart.textContent = '▶  Start Processing';
        btnStart.addEventListener('click', async () => {
            btnStart.disabled = true;
            btnStart.textContent = 'Uploading...';
            cancelRequested = false;

            try {
                // Upload the first file
                const formData = new FormData();
                formData.append('file', selectedFiles[0]);

                const uploadRes = await fetch(`${BACKEND_URL}/upload`, {
                    method: 'POST',
                    body: formData
                });

                if (!uploadRes.ok) {
                    throw new Error(`Upload failed: ${uploadRes.statusText}`);
                }

                const uploadData = await uploadRes.json();
                currentJobId = uploadData.job_id;

                // Build config
                const config: PipelineConfig = {
                    // Metadata
                    case_id: metaCaseId.value.trim(),
                    investigator: metaInvestigator.value.trim(),
                    scene_description: metaDescription.value.trim(),
                    // Video pre-processing
                    frame_rate: videoFrameRate.value,
                    blur_threshold: parseInt(videoBlurThreshold.value, 10),
                    // COLMAP
                    colmap_quality: colmapQuality.value,
                    colmap_matcher: colmapMatcher.value,
                    colmap_camera_model: colmapCameraModel.value,
                    colmap_use_gpu: colmapUseGpu.checked,
                    // 3DGS
                    gs_iterations: parseInt(gsIterations.value, 10),
                    gs_max_resolution: parseInt(gsMaxResolution.value, 10),
                    gs_densification_interval: parseInt(gsDensificationInterval.value, 10),
                    // Segmentation
                    seg_vote_ratio: parseFloat(segVoteRatio.value)
                };

                // Go to processing screen
                showScreen(screens, 2);
                resetProcessingScreen();

                // Open WebSocket before kicking off the pipeline
                openProgressSocket(currentJobId);

                // Start pipeline
                await fetch(`${BACKEND_URL}/run-pipeline`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ job_id: currentJobId, config })
                });

            } catch (err) {
                alert(`Error: ${err}`);
                btnStart.disabled = false;
                btnStart.textContent = '▶  Start Processing';
            }
        });

        s1Buttons.appendChild(btnBack1);
        s1Buttons.appendChild(btnStart);
        s1.appendChild(s1Buttons);

        // ════════════════════════════════════════════════════════════════════
        // SCREEN 2 — Processing
        // ════════════════════════════════════════════════════════════════════
        const s2 = makeScreen();

        const s2title = document.createElement('div');
        s2title.className = 'pw-title';
        s2title.textContent = 'Processing...';
        s2.appendChild(s2title);

        // Step indicator
        const stepsContainer = document.createElement('div');
        stepsContainer.className = 'pw-steps';
        stepsContainer.id = 'pw-steps';

        const stepNames = ['Frame Extraction', 'COLMAP SfM', '3DGS Training', 'Segmentation'];
        const stepEls: HTMLElement[] = [];

        stepNames.forEach((name, i) => {
            if (i > 0) {
                const sep = document.createElement('span');
                sep.className = 'pw-step-sep';
                sep.textContent = '→';
                stepsContainer.appendChild(sep);
            }
            const el = document.createElement('span');
            el.className = 'pw-step-item';
            el.id = `pw-step-${i}`;
            el.textContent = name;
            stepsContainer.appendChild(el);
            stepEls.push(el);
        });

        s2.appendChild(stepsContainer);

        // Progress bar
        const progressTrack = document.createElement('div');
        progressTrack.className = 'pw-progress-bar-track';
        const progressFill = document.createElement('div');
        progressFill.className = 'pw-progress-bar-fill';
        progressFill.id = 'pw-progress-fill';
        progressTrack.appendChild(progressFill);
        s2.appendChild(progressTrack);

        // Progress label
        const progressLabel = document.createElement('div');
        progressLabel.id = 'pw-progress-label';
        progressLabel.style.color = '#aaa';
        progressLabel.style.fontSize = '11px';
        progressLabel.textContent = 'Starting...';
        s2.appendChild(progressLabel);

        // Log area
        const logArea = document.createElement('div');
        logArea.className = 'pw-log';
        logArea.id = 'pw-log';
        s2.appendChild(logArea);

        // Cancel button
        const s2Buttons = document.createElement('div');
        s2Buttons.className = 'pw-btn-row';

        const btnCancel = document.createElement('button');
        btnCancel.id = 'pw-btn-cancel';
        btnCancel.className = 'pw-btn-danger';
        btnCancel.textContent = 'Cancel';
        btnCancel.addEventListener('click', () => {
            cancelRequested = true;
            if (progressSocket) {
                progressSocket.close();
                progressSocket = null;
            }
            appendLog('⚠ Cancelled by user.');
            showScreen(screens, 0);

            // Re-enable start button
            btnStart.disabled = false;
            btnStart.textContent = '▶  Start Processing';
        });

        s2Buttons.appendChild(btnCancel);
        s2.appendChild(s2Buttons);

        // Processing screen helpers
        const resetProcessingScreen = () => {
            progressFill.style.width = '0%';
            progressLabel.textContent = 'Starting...';
            logArea.textContent = '';
            stepEls.forEach(el => {
                el.className = 'pw-step-item';
            });
        };

        const appendLog = (text: string) => {
            logArea.textContent += text + '\n';
            logArea.scrollTop = logArea.scrollHeight;
        };

        const setProgress = (pct: number) => {
            progressFill.style.width = `${Math.min(100, pct)}%`;
        };

        const setActiveStep = (stepIndex: number) => {
            // stepIndex is 1-based from the backend
            stepEls.forEach((el, i) => {
                if (i < stepIndex - 1) {
                    el.className = 'pw-step-item pw-step-done';
                } else if (i === stepIndex - 1) {
                    el.className = 'pw-step-item pw-step-active';
                } else {
                    el.className = 'pw-step-item';
                }
            });
        };

        const openProgressSocket = (jobId: string) => {
            const wsUrl = `ws://localhost:8000/progress/${jobId}`;
            progressSocket = new WebSocket(wsUrl);

            progressSocket.onopen = () => {
                appendLog('Connected to pipeline...');
            };

            progressSocket.onmessage = (event) => {
                if (cancelRequested) return;

                const msg: ProgressMsg = JSON.parse(event.data);

                if (msg.progress !== undefined) {
                    setProgress(msg.progress);
                    progressLabel.textContent = `${msg.progress}%`;
                }

                if (msg.type === 'step_start') {
                    setActiveStep(msg.step!);
                    appendLog(`\n── Step ${msg.step}/${msg.total}: ${msg.label} ──`);
                } else if (msg.type === 'log') {
                    appendLog(msg.text!);
                } else if (msg.type === 'done') {
                    appendLog('\n✓ Pipeline complete!');
                    progressLabel.textContent = '100% — Done';
                    // Small delay then move to done screen
                    setTimeout(() => {
                        if (!cancelRequested) {
                            showScreen(screens, 3);
                        }
                    }, 800);
                }
            };

            progressSocket.onerror = () => {
                appendLog('⚠ WebSocket error. Is the backend running?');
            };

            progressSocket.onclose = () => {
                if (!cancelRequested) {
                    appendLog('Connection closed.');
                }
                progressSocket = null;
            };
        };

        // ════════════════════════════════════════════════════════════════════
        // SCREEN 3 — Done
        // ════════════════════════════════════════════════════════════════════
        const s3 = makeScreen();

        const doneIcon = document.createElement('div');
        doneIcon.className = 'pw-done-icon';
        doneIcon.textContent = '✓';
        s3.appendChild(doneIcon);

        const doneTitle = document.createElement('div');
        doneTitle.className = 'pw-title';
        doneTitle.style.textAlign = 'center';
        doneTitle.textContent = 'Processing Complete';
        s3.appendChild(doneTitle);

        const doneMsg = document.createElement('div');
        doneMsg.className = 'pw-done-msg';
        doneMsg.textContent = 'Your scene has been reconstructed and segmented. Open it in the editor to begin your investigation.';
        s3.appendChild(doneMsg);

        const s3Buttons = document.createElement('div');
        s3Buttons.className = 'pw-btn-row';

        const btnNewInvestigation = document.createElement('button');
        btnNewInvestigation.id = 'pw-btn-new-investigation';
        btnNewInvestigation.className = 'pw-btn-secondary';
        btnNewInvestigation.textContent = '↩ New Investigation';
        btnNewInvestigation.addEventListener('click', () => {
            selectedFiles = [];
            currentJobId = null;
            fileList.innerHTML = '';
            btnStart.disabled = false;
            btnStart.textContent = '▶  Start Processing';
            showScreen(screens, 0);
        });

        const btnOpenEditor = document.createElement('button');
        btnOpenEditor.id = 'pw-btn-open-editor';
        btnOpenEditor.className = 'pw-btn-primary';
        btnOpenEditor.textContent = 'Open in Editor →';
        btnOpenEditor.addEventListener('click', async () => {
            this.hidden = true;

            if (currentJobId) {
                try {
                    const res = await fetch(`${BACKEND_URL}/result/${currentJobId}`);
                    const data = await res.json();

                    if (data.result_url) {
                        // Load the real .ply file into SuperSplat
                        await events.invoke('import', [{ filename: 'output_labeled.ply', url: data.result_url }]);
                    }
                    // If result_url is null (stub mode), just hide the wizard —
                    // the editor is already usable in its empty state.
                } catch (e) {
                    // Fail silently — editor is still usable without a loaded file
                    console.warn('[VIT] Could not fetch result:', e);
                }
            }
        });

        s3Buttons.appendChild(btnNewInvestigation);
        s3Buttons.appendChild(btnOpenEditor);
        s3.appendChild(s3Buttons);

        // ── Show Screen 0 by default ─────────────────────────────────────────
        showScreen(screens, 0);
    }

    /** Show the wizard overlay. */
    show() {
        this.hidden = false;
    }

    /** Hide the wizard overlay. */
    hide() {
        this.hidden = true;
    }
}

export { PipelineWizard };
