# 01 — System Architecture & Data Flow

## 1. Architectural Thesis: Two-Tier Hybrid Processing

Running heavy 4× super-resolution on every full 1920×1080 CCTV frame at 30 FPS generates 8K output (33.1M pixels per frame) and chokes local hardware. ClearView CCTV solves this by separating **continuous full-frame optical enhancement** from **on-demand cropped zoom enhancement**:

```text
                     ┌──────────────────────────────────────────────────────────┐
                     │                    SourceManager                         │
                     │  USB/Android V4L2 | IP/RTSP | MP4 File | Synthetic Demo  │
                     └───────────────────────────┬──────────────────────────────┘
                                                 │ Dedicated Capture Thread
                                                 │ (never blocks; drops stale frames)
                                                 ▼
                                   ┌───────────────────────────┐
                                   │  Raw 8-Frame Ring Buffer  │
                                   │  deque(maxlen=8) in RAM   │
                                   └──────┬─────────────┬──────┘
                                          │             │
                 ┌────────────────────────┘             └────────────────────────┐
                 ▼                                                               ▼
   ┌───────────────────────────┐                                   ┌───────────────────────────┐
   │  TIER 1: Full-Frame Live  │                                   │  TIER 2: Zoom & Enhance   │
   │  (Always-On, 25–30 FPS)   │                                   │  (On-Demand ROI <=320px)  │
   │  1. Denoise (EMA/Bilat)   │                                   │  1. Crop same ROI across  │
   │  2. Gamma LUT + WB        │                                   │     last 6–8 raw frames   │
   │  3. LAB-Channel CLAHE     │                                   │  2. ECC Sub-Pixel Align   │
   │  4. Mild Unsharp Mask     │                                   │  3. Multi-Frame Fusion    │
   └──────┬─────────────┬──────┘                                   │  4. Optional 4x ONNX SR   │
          │             │                                          └─────────────┬─────────────┘
          ▼             ▼                                                        ▼
   MJPEG Stream    FFmpeg Pipe                                          Zoom ROI API / WS
   (Browser UI)    (5-min MP4s)                                      (Raw vs. Enhanced Pair +
                                                                      Paired Snapshot Vault)
```

### Why This Architecture Works on Modest Hardware

- **81× Pixel Reduction on Zoom:** A 160×160 zoom box contains **25,600 pixels** vs. **2,073,600 pixels** in a 1080p frame (`2,073,600 / 25,600 = 81.0×`). Even a 256×256 zoom box is **31.6×** smaller than 1080p.
- **Zero-Lag Frame Dropping:** The capture thread runs continuously at camera native FPS and overwrites `latest_raw_frame`. The streaming/processing loop always reads the *newest* frame rather than a FIFO queue, keeping live glass-to-glass latency under ~120 ms on LAN/USB.
- **Forensic Integrity:** Tier 2 reads directly from the **unprocessed** 8-frame ring buffer so compression artifacts and Tier-1 sharpening never corrupt multi-frame sub-pixel alignment.

## 2. Target Repository Layout (What Agents Will Build)

```text
clearview-cctv/
├── backend/
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py              # FastAPI app, CORS, REST routes, MJPEG & WS endpoints
│   │   ├── config.py            # Dataclasses/Pydantic models for filter params & paths
│   │   ├── capture.py           # Threaded SourceManager (V4L2/RTSP/File/Synthetic) + RingBuffer
│   │   ├── enhance.py           # Tier-1 deterministic OpenCV pipeline
│   │   ├── upscaler.py          # Tier-2 Multi-Frame Super-Resolution (ECC + Fusion)
│   │   ├── upscaler_onnx.py     # Optional lazy-loaded ONNX Runtime 4x SR plugin
│   │   └── recorder.py          # FFmpeg segmented MP4 writer + paired snapshot vault
│   ├── tests/
│   │   ├── test_enhance.py
│   │   ├── test_upscaler.py
│   │   └── test_api.py
│   └── requirements.txt
├── frontend/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.ts
│   └── src/
│       ├── main.tsx
│       ├── App.tsx              # Top navigation (Live Workspace / Recordings Vault) + Source Modal
│       ├── api/client.ts        # Typed REST & WS client matching docs/03-api-contract.md
│       ├── components/
│       │   ├── TopBar.tsx       # Source badge, FPS/latency telemetry, Record toggle, Switch Source
│       │   ├── LiveCanvas.tsx   # MJPEG feed + interactive drag-to-zoom rectangle overlay
│       │   ├── ZoomInspector.tsx# Tier-2 magnified viewer with Raw vs. Enhanced split/toggle
│       │   ├── ControlRail.tsx  # 3 core sliders (Denoise, Gamma, CLAHE) + Mode/Save controls
│       │   ├── SourceModal.tsx  # 4-tab Source Connector (USB/Android, IP/RTSP, File, Demo)
│       │   └── VaultView.tsx    # Rolling MP4 recordings player + paired snapshot gallery
│       └── styles/tokens.css    # Clean light Swiss design tokens from ui-screens/
├── models/                      # Optional drop-in folder for realesr-general-x4v3.onnx
└── storage/
    ├── recordings/              # Rolling 5-minute MP4 segments
    ├── snapshots/               # Paired raw_crop.png + enhanced.png + meta.json bundles
    └── uploads/                 # Uploaded test video files
```

## 3. Scaling Path (Post-v1 Only)

For v1 (1–2 cameras on local machine or LAN), [FastAPI](https://github.com/fastapi/fastapi) streaming MJPEG over HTTP is simple, reliable, and requires zero extra daemons. If you later scale to 4+ simultaneous IP cameras or remote low-bandwidth viewing, insert [MediaMTX](https://github.com/bluenviron/mediamtx) ([Arch Linux install docs](https://mediamtx.org/docs/kickoff/install)) in front of `SourceManager` to bridge RTSP to WebRTC without changing any enhancement code.
