# 05 — Atomic Agent Build Tasks & Acceptance Tests

Execute these 6 tasks in order. Do not advance to the next task until the current task's acceptance check passes.

## Task 1 — Backend Scaffolding & Multi-Source Capture (`backend/app/capture.py`)
- Create `backend/` virtual environment and install `specs/requirements.txt`.
- Implement `RingBuffer(maxlen=8)` (thread-safe via `threading.Lock`).
- Implement `SourceManager` supporting:
  - `usb`: `cv2.VideoCapture(device_path, cv2.CAP_V4L2)` (with fallback to default backend).
  - `ip`: `cv2.VideoCapture(url, cv2.CAP_FFMPEG)` with auto-reconnect backoff (2s) on dropped stream.
  - `file`: local MP4/MKV reader supporting `loop_file`, `pause`, `resume`, `seek`.
  - `synthetic`: real-time 1280×720 procedural dark CCTV scene with moving plate text (e.g., `RAD-492K`), walking figure, uneven shadow gradient, and Gaussian sensor noise.
- **Acceptance Check:** Unit test confirms `synthetic` delivers ≥25 FPS, populates 8 frames in `RingBuffer`, and switching sources does not leak threads.

## Task 2 — Tier-1 Restoration & Tier-2 MFSR Upscaler (`enhance.py`, `upscaler.py`, `upscaler_onnx.py`)
- Implement `Tier1Enhancer` with exact order: **Denoise (motion-masked EMA + optional bilateral) → Cached Gamma LUT + optional Gray-World WB → Cached LAB-channel CLAHE → Subtle Unsharp Mask**.
- Implement `Tier2Upscaler`:
  - Clamps ROI to `[32..320]` px per side.
  - Runs 4× `INTER_LANCZOS4` + `cv2.findTransformECC` alignment across `6..8` raw frames + robust trimmed-mean fusion + subtle LAB-CLAHE polish.
  - Returns both `raw_crop` and `enhanced_crop` PNGs + `frames_aligned` + `processing_ms`.
- Implement `upscaler_onnx.py` with graceful fallback when `models/realesr-general-x4v3.onnx` is absent.
- **Acceptance Check:** `pytest backend/tests/test_enhance.py backend/tests/test_upscaler.py` passes; Tier-1 runs in <20 ms/frame at 720p on CPU; Tier-2 MFSR measurably improves PSNR/sharpness on noisy synthetic text crops.

## Task 3 — Segmented Storage & Snapshot Vault (`recorder.py`)
- Implement `SegmentRecorder` piping Tier-1 BGR frames to `ffmpeg` (`-f segment -segment_time 300`) with OpenCV `VideoWriter` fallback and 10 GB oldest-file rotation.
- Implement `SnapshotVault` saving `raw_crop.png`, `enhanced.png`, and `meta.json` under `storage/snapshots/<id>/`, plus list/delete helpers.
- **Acceptance Check:** Starting and stopping a 5-second recording produces a playable `.mp4`; saving a zoom snapshot writes all three files cleanly.

## Task 4 — FastAPI Server (`main.py`)
- Implement all routes in `docs/03-api-contract.md`, mount `/storage` as static files, and default to `synthetic` source on boot so the UI immediately shows live video.
- **Acceptance Check:** `curl http://localhost:8000/api/health` returns `200 OK`; `POST /api/zoom/enhance` returns valid base64 PNGs; `GET /api/stream/live` streams valid JPEG frames.

## Task 5 — Vite + React + TypeScript Frontend (`frontend/`)
- Initialize `frontend/` from `specs/package.json`.
- Replicate the **clean light Swiss aesthetic** from `ui-screens/`:
  - `LiveCanvas.tsx`: Renders `/api/stream/live` with an interactive mouse drag-to-select cobalt zoom rectangle (`#1D4ED8`) and live coordinate readout.
  - `ZoomInspector.tsx`: Displays Tier-2 output with a **Raw vs. Enhanced** toggle/split view, scale selector (`2× / 3× / 4×`), frame-fusion badge (`6 frames fused · 44 ms`), and **Save Snapshot** button.
  - `ControlRail.tsx`: Three primary sliders (**Denoise**, **Brightness / Gamma**, **Contrast / CLAHE**) debounced to `PATCH /api/filters`, plus **Bypass (Raw Stream)** and **Record** toggles.
  - `SourceModal.tsx`: Four clean tabs (**USB / Android**, **IP / RTSP**, **Video File**, **Synthetic Demo**) with inline Arch Linux `scrcpy` / IP Webcam helper hints.
  - `VaultView.tsx`: Rolling MP4 recordings list + paired zoom snapshot inspector.
- **Acceptance Check:** `npm run build` succeeds with zero TypeScript errors; opening `http://localhost:5173` shows live enhanced video, dragging a box updates the Zoom Inspector, sliders visibly transform the feed, and saved snapshots appear in the Vault.

## Task 6 — Final Smoke Test & README Polish
- Verify live start/stop recording, snapshot download, and source switching (`synthetic` → uploaded video file → `synthetic`) with zero unhandled backend exceptions or browser console errors.
