# AGENTS.md — Master Instructions for Autonomous Build Agents

Read this file completely before writing any code. Your goal is to build **ClearView CCTV**—a fast, reliable, low-complexity real-time video enhancement and zoom-and-enhance web application—strictly following the specifications in `docs/`, `specs/`, and `ui-screens/`.

## 1. Non-Negotiable Engineering Guardrails

1. **Algorithms First — Zero Heavy ML Dependencies in Core Build:**
   - Do **NOT** install PyTorch, TensorFlow, CUDA toolkits, or multi-GB diffusion/GAN checkpoints.
   - Tier 1 (`backend/app/enhance.py`) and default Tier 2 (`backend/app/upscaler.py`) MUST run 100% on `opencv-python-headless` + `numpy` + `scipy` (optional) on a standard CPU.
   - Implement the optional AI upscaler (`backend/app/upscaler_onnx.py`) as a lazy-loaded plugin using [`onnxruntime`](https://onnxruntime.ai/inference) only if a `.onnx` file (such as [Real-ESRGAN-General-x4v3](https://huggingface.co/qualcomm/Real-ESRGAN-General-x4v3), 4.66 MB) is placed in `models/`. If no `.onnx` file is present, the app MUST start cleanly and disable only the optional AI toggle with a clear tooltip.
2. **Never Block the Capture Thread:**
   - `cv2.VideoCapture.read()` MUST run in its own dedicated daemon thread (`backend/app/capture.py`) that overwrites a single lock-protected `latest_raw_frame` slot and appends to a `collections.deque(maxlen=8)` raw frame ring buffer.
   - If Tier-1 processing or MJPEG encoding is slower than the camera FPS, drop stale frames immediately—never build an unbounded frame queue that causes multi-second latency drift.
3. **Strict Filter Execution Order (Tier 1):**
   - Always execute in this exact sequence: **1. Noise Reduction → 2. Gamma LUT & White Balance → 3. LAB-Channel CLAHE → 4. Subtle Unsharp Mask**.
   - Never apply CLAHE directly to RGB/BGR channels; convert to CIE LAB and apply `cv2.createCLAHE` exclusively to the `L` channel.
4. **Tier-2 Zoom Guardrails (Forensic Honesty & Performance):**
   - Tier-2 ROI enhancement MUST read from the **raw 8-frame ring buffer**, never from already-compressed MJPEG output.
   - Clamp incoming ROI crop dimensions to a maximum of **320×320 source pixels** before 4× upscaling so a huge drag box cannot stall the CPU.
   - Always return **both** the raw nearest/bicubic baseline crop and the enhanced crop so the UI can toggle/compare them side by side.
   - Every saved zoom snapshot MUST write a paired bundle: `raw_crop.png`, `enhanced.png`, and `meta.json`.
5. **Zero-Camera Bootability:**
   - The system MUST start and be fully testable even if no USB camera, Android phone, or RTSP stream is connected, using the built-in **Synthetic Dark-Scene Demo Source** (`source_type: "synthetic"`).
6. **UI Fidelity (Clean Light Swiss Design):**
   - Match the layout, typography, spacing, and crisp light palette defined in `ui-screens/01-live-workspace.html`, `02-source-connector.html`, and `03-recordings-vault.html`.
   - Keep the main workspace to **one screen** with **3 core sliders** (Denoise, Brightness/Gamma, Contrast/CLAHE) and **2 primary toggles** (AI Zoom / MFSR Mode, Record). Do not add bloated settings panels or dark-mode-only overrides.

## 2. Exact Build Order

Execute tasks strictly in the order defined in `docs/05-build-tasks.md`:
1. **Task 1 — Backend Core & SourceManager:** Scaffold `backend/` using `specs/requirements.txt`, implement `capture.py` (USB/V4L2, RTSP/HTTP IP, Video File with loop/pause, and Synthetic Demo Generator) + 8-frame ring buffer.
2. **Task 2 — Tier-1 & Tier-2 Algorithms:** Implement `enhance.py` (Denoise → Gamma LUT → LAB CLAHE → Unsharp) and `upscaler.py` (Multi-Frame ECC Alignment + Sub-Pixel Lanczos4 Fusion + optional `upscaler_onnx.py` hook).
3. **Task 3 — Storage & Recorder:** Implement `recorder.py` (FFmpeg subprocess pipe for rolling 5-minute MP4 segments + SQLite/JSON index + paired snapshot bundle saver).
4. **Task 4 — FastAPI Server & API Contract:** Implement `main.py` matching every endpoint and schema in `docs/03-api-contract.md`.
5. **Task 5 — Vite + React + TypeScript Frontend:** Scaffold `frontend/` using `specs/package.json`, replicate all three screens in `ui-screens/`, wire live MJPEG stream, interactive drag-to-zoom canvas overlay, WebSocket/REST controls, and recordings vault.
6. **Task 6 — End-to-End Verification:** Run all verification checks below and confirm zero console/server errors.

## 3. Verification Checklist (Must Pass Before Completion)

- `pytest backend/tests/` passes unit tests for:
  - Gamma LUT speed (<2 ms on 1080p frame) and LAB-CLAHE color preservation.
  - 8-frame ring buffer thread safety and ROI clamp enforcement (≤320×320).
  - Multi-frame alignment & fusion returning a sharp 4× upscaled image on synthetic noisy frames.
  - Snapshot bundle creation (`raw_crop.png`, `enhanced.png`, `meta.json`).
- Backend boots cleanly via `uvicorn app.main:app --host 0.0.0.0 --port 8000` with no camera attached and serves `/api/health`, `/api/stream/live`, and `/api/zoom/enhance` using the synthetic source.
- Frontend builds cleanly via `npm run build` with zero TypeScript errors and connects to the live backend at `http://localhost:8000`.
