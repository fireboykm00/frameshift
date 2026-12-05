# 03 — API & WebSocket Contract (FastAPI ↔ Vite React)

Base URL in development: `http://localhost:8000` (CORS enabled for `http://localhost:5173`).

The shipped service binds to loopback. Browser mutations use `X-FrameShift-Request: 1`. The shipped UI uses binary RGBA via `/api/preview` and pins the exact `(generation, frame)` via `/api/pin` before sending a pixel `box`, `token`, and `key` to `/api/zoom/enhance`. MJPEG and the normalized JSON shape below remain available for clients that do not need frame pinning. A reconnect changes the generation, clears old capture frames, and temporarily reports `sourceState: "reconnecting"`.

## 1. Source Management Endpoints

### `GET /api/sources/devices`
Enumerates available local V4L2/USB cameras (`/dev/video0..9`) and uploaded video files in `storage/uploads/`.
```json
{
  "cameras": [
    { "id": "/dev/video0", "label": "Integrated Webcam (0)" },
    { "id": "/dev/video2", "label": "Android USB Camera (scrcpy v4l2)" }
  ],
  "uploaded_files": ["street_night_demo.mp4"],
  "onnx_model_available": false
}
```

### `POST /api/sources/connect`
Switches the active input without restarting the server. The workspace starts without a source (`kind: "none"`, `sourceState: "idle"`).
```json
// Request body:
{
  "source_type": "usb" | "ip" | "file",
  "target": "/dev/video2",          // legacy device path, direct stream URL, or uploaded file ID/name
  "loop_file": true                 // only used when source_type == "file"
}
```
Response (`200 OK`):
```json
{
  "status": "connected",
  "source_type": "usb",
  "target": "/dev/video2",
  "resolution": [1280, 720],
  "fps": 30.0
}
```

### `POST /api/sources/upload`
`multipart/form-data` upload of a `.mp4`, `.mkv`, `.avi`, or `.mov` file into `storage/uploads/`. Returns `{ "filename": "...", "size_bytes": 12345678 }`.

### `POST /api/sources/browser`
The browser obtains camera permission and sends PNGs without adding JPEG compression. Legacy local clients can still send JPEG. The first request returns workspace health, including a `generation`. Subsequent frames sent with `?generation=…` return `204`. A stale generation is rejected; an idle browser source expires automatically.

### `POST /api/sources/disconnect`
Send `{ "generation": "…" }` for the current source. Returns idle workspace health. Stop recording before disconnecting.

### `POST /api/sources/playback` *(when `source_type == "file"`)*
Controls file playback: `{ "action": "pause" | "resume" | "seek", "timestamp_sec": 12.5 }`.

---

## 2. Live Stream & Tier-1 Filter Controls

### `GET /api/stream/live`
Returns `multipart/x-mixed-replace; boundary=frame` MJPEG stream of the Tier-1 enhanced full frame (JPEG quality `82`). Add `?raw=true` to inspect the unprocessed feed for comparison.

### `GET /api/filters` & `PATCH /api/filters`
Reads or updates live Tier-1 parameters immediately (applies on the very next frame).
Use `{ "filters": { "exposure": 0.4, "greenSaturation": 55 } }` to patch individual controls. The complete range/default specification is in `backend/app/grade-controls.json`; use `toneContrast` for the visible Contrast control and normalized `denoise` (`0..1`) in the API. Mixer keys use a lowercase band name and `Hue`, `Saturation` or `Luminance`, each `−100..100`. `{ "preset": "natural" }` resets to Enhanced defaults. `low-light` survives for older API clients. `GET` returns the effective `filters`, `original` and legacy fields below; `PATCH` also returns a `revision` reflected in preview headers. Health lists presets, `enhancementBackend` and decoded, inspection, and active preview resolutions.
```json
{
  "denoise_strength": 0.35,   // 0.0 .. 1.0
  "gamma": 1.10,              // 0.5 .. 2.2
  "clahe_clip": 0.6,          // 0.0 .. 4.0
  "sharpen": 0.12,            // 0.0 .. 1.0
  "auto_white_balance": false,
  "bypass_all": false         // instant raw vs enhanced toggle for full stream
}
```

### `GET /api/health`
Returns live telemetry polled every 2 seconds by the top status bar (or pushed via `/ws/telemetry`):
```json
{
  "connected": true,
  "source_type": "browser",
  "source_label": "This device’s camera",
  "input_fps": 30.0,
  "processed_fps": 29.4,
  "tier1_ms": 8.2,
  "recording": false,
  "active_segment": null,
  "buffer_frames": 8,
  "onnx_ready": false
}
```

---

## 3. Tier-2 Zoom & Enhance Endpoints

### `POST /api/zoom/enhance`

Processes a user-drawn zoom box from up to eight decoded frames. For the browser, `/api/pin` takes `{generation, frame}` and returns a token for the displayed frame. Pass `{token, key:{generation,frame}, box:{x,y,width,height}, scale, mode}` to zoom using preview coordinates. `/api/preview` supplies the active `contentBox`. The zoom header uses the original preview frame identity, with `sourceFrame` and `box` describing the native crop and `adjustmentRevision` identifying the applied settings. The body contains consecutive RGBA buffers: Original, Enhanced, and AI only when `aiUsed` is true. Missing or incompatible AI leaves Enhanced available with `aiError`. `coverage` is the fraction of native crop pixels where neighboring observations contributed, not a confidence score. The older pinned `studio` flag no longer adds an image; Enhanced is always graded.
```json
// Request (normalized 0.0 .. 1.0 coordinates relative to video frame)
{
  "x": 0.42,
  "y": 0.28,
  "w": 0.14,
  "h": 0.18,
  "scale": 4,                 // 1 | 2 | 3 | 4
  "mode": "mfsr",             // "mfsr" (default pure algo) | "mfsr_ai" (if ONNX ready)
  "frames_to_fuse": 6         // 1 .. 8
}
```
Response (`200 OK`):
```json
{
  "raw_crop_b64": "data:image/png;base64,...",
  "enhanced_crop_b64": "data:image/png;base64,...",
  "ai_crop_b64": "data:image/png;base64,...",  // only when AI ran successfully
  "source_box_px": [537, 201, 179, 130],
  "output_size_px": [716, 520],
  "frames_aligned": 6,
  "mode_used": "mfsr",
  "ai_hallucination_warning": false,
  "processing_ms": 44.6
}
```

### `WebSocket /ws/zoom` *(Optional Live Zoom Tracking)*
When the user turns on "Live Zoom Lock", the frontend sends the ROI JSON once; the server pushes updated `{ raw_crop_b64, enhanced_crop_b64, processing_ms, frames_aligned }` frames at 4–8 FPS while the box is active, and stops immediately when the user clears the zoom box.

---

## 4. Storage, Recording & Evidence Vault Endpoints

### `POST /api/recording/start` & `POST /api/recording/stop`
Start with `{ "mode": "enhanced" }` (default) or `{ "mode": "original" }` (decoded inspection frames, no enhancement). Both write silent MP4 segments at 25 fps. Saved metadata includes `framesWritten` and `repeatedFrames`, which counts reuse of the same source frame identifier within a segment. The original mode is re-encoded, not a bitstream copy.

### `POST /api/snapshots/save`
Saves a paired image bundle plus metadata. Use `{ "resultId": "…", "note": "…" }` to save the exact reviewed result; normalized ROI params also work and generate a new comparison. The normalized zoom response returns `result_id`; the pinned binary response returns `resultId` in its `X-FrameShift` header. Notes are optional.
New bundles store native `raw_crop.png`, `original_preview.png`, graded `enhanced.png`, and optional `ai.png`. `meta.json` records all effective filter values, pipeline version, method, fusion coverage, and the model SHA-256 when AI ran. Old `studio.png` assets remain accessible, but are not written for new bundles.

### `GET /api/vault/recordings` & `GET /api/vault/snapshots`
Lists saved MP4 segments and paired zoom snapshot bundles sorted newest-first, with direct static download/preview URLs under `/storage/recordings/...` and `/storage/snapshots/...`.

### `DELETE /api/vault/recordings/{id}` & `DELETE /api/vault/snapshots/{id}`
Deletes a recording segment or snapshot bundle cleanly from disk.
