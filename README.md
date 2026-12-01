# ClearView CCTV — Real-Time Video Enhancement & Zoom-and-Enhance Blueprint

A complete, agent-ready engineering blueprint for building a **real-time CCTV/camera enhancement and forensic zoom-and-enhance web portal** powered by **Python ([FastAPI](https://github.com/fastapi/fastapi) + OpenCV)** and a **Vite + React + TypeScript** frontend.

## Core Design Philosophy

1. **Two-Tier Processing (Fast by Default):**
   - **Tier 1 (Always-On Full Frame, 25–30 FPS on CPU):** Runs deterministic, zero-hallucination optical restoration in strict order—**Denoise → Gamma LUT → LAB-Channel CLAHE → Subtle Unsharp Mask**—while streaming to the browser and recording rolling 5-minute MP4 segments.
   - **Tier 2 (On-Demand Cropped Zoom ROI):** Runs only when the operator drags a zoom rectangle over a person, face, or license plate. Cropping a 160×160 tile reduces pixel count by **81×** compared to 1080p (25,600 px vs. 2,073,600 px). Default mode uses **Multi-Frame Super-Resolution (MFSR)** across an 8-frame raw ring buffer to recover *real* sub-pixel detail with zero AI hallucination, with an optional pluggable hook for a tiny 4.66 MB [Real-ESRGAN-General-x4v3](https://huggingface.co/qualcomm/Real-ESRGAN-General-x4v3) [ONNX Runtime](https://onnxruntime.ai/inference) upscaler.
2. **Demo-Ready Multi-Source Input:** Works seamlessly with an **Android phone over USB** ([`scrcpy` V4L2 webcam](https://github.com/Genymobile/scrcpy/blob/master/doc/v4l2.md)), an **Android phone over Wi-Fi** ([IP Webcam](https://dev.to/jhparmar/building-a-live-streaming-viewer-with-python-and-opencv-44d8)), **RTSP IP cameras**, **local video files** (loop/pause/scrub), and a built-in **Synthetic Dark-Scene Demo Generator** when no camera is attached.
3. **Simple, Honest UI:** Clean light Swiss-style single-screen workspace with 3 core sliders, click-and-drag zoom, a mandatory **Raw vs. Enhanced** forensic comparison toggle, and one-click recording + evidence snapshots.

## Repository Contents

```text
cctv-enhancer-blueprint/
├── README.md                          # Project overview and quick start for humans
├── AGENTS.md                          # Master instructions & guardrails for coding agents
├── docs/
│   ├── 01-architecture.md             # Two-tier architecture, threading model & ring buffer
│   ├── 02-algorithms-pipeline.md      # Tier-1 OpenCV filters & Tier-2 MFSR + optional ONNX spec
│   ├── 03-api-contract.md             # FastAPI REST, MJPEG & WebSocket schemas + TS types
│   ├── 04-storage-and-android-setup.md# FFmpeg rolling storage, evidence bundles & Android setup
│   └── 05-build-tasks.md              # Step-by-step atomic build plan & acceptance tests
├── specs/
│   ├── requirements.txt               # Pinned Python backend dependencies
│   └── package.json                   # Starter Vite + React + TypeScript frontend manifest
└── ui-screens/
    ├── index.html                     # Screen directory & design tokens reference
    ├── 01-live-workspace.html         # Main live stream + zoom-and-enhance screen
    ├── 02-source-connector.html       # Camera / Android / File / Demo source picker screen
    └── 03-recordings-vault.html       # Rolling recordings & paired zoom snapshots vault
```

## How to Use With Coding Agents

1. Extract this archive into a new project folder.
2. Point your coding agent to `AGENTS.md` first—it defines the exact build order, non-negotiable engineering guardrails, and verification checks.
3. Open `ui-screens/index.html` in any browser to inspect the visual ground-truth UI screens the frontend agent will implement in Vite + React.
