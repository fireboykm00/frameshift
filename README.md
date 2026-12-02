# FrameShift

FrameShift is a local-first video enhancement workspace. Open a file, a Linux V4L2 camera, or a compatible RTSP/HTTP stream; tune the live image, inspect details from an exact frame, and save snapshots or record the enhanced stream to the local Vault. The synthetic night feed is a no-camera fallback.

## Run from source

Use Linux x64, Python 3.12, Node.js 22.18+, and pnpm 12.23.0. OpenCV provides CPU capture and enhancement. For recordings that play in the browser, install FFmpeg with `libx264`. No GPU or model is required.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r specs/requirements.txt
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open `http://127.0.0.1:8000`. Use **Change source** to choose an input. Adjust **Denoise**, **Brightness**, and **Contrast**; drag or select a detail with the keyboard. Compare the same frame at **2×, 3×, or 4×**, then save the pair. **Start recording** saves the enhanced full frame, even when the live preview is showing Original. The Vault can reopen a pair, play finalized clips, and download or delete saved media.

- Local files can loop, pause, resume, and seek on Linux. Each import is capped at 512 MiB; normal shutdown removes imported copies. Only import footage you intend to process locally.
- The synthetic demo runs at 1280×720 and targets 30 FPS. USB cameras must be exposed as Linux V4L2 devices; an Android phone uses the same adapter when bridged into V4L2. See the [Android setup guide](docs/04-storage-and-android-setup.md).
- Network sources accept RTSP over TCP and supported direct HTTP/HTTPS video streams. After a previously working stream drops, the service retries automatically with a two-second delay between attempts. A drop can end the recording; reconnection does not restart recording automatically.
- Multi-frame mode aligns nearby raw frames, rejects inconsistent samples, and falls back if alignment is unreliable. Magnification does not establish recovered optical resolution. Optional **AI Zoom** is labeled because it can invent details. No model is bundled.
- Recordings are silent MP4s in approximately five-minute segments. FFmpeg writes H.264; if FFmpeg is absent, OpenCV writes MPEG-4 Part 2 (`mp4v`), which can be downloaded if the browser cannot play it. A crash can lose the active segment. The recorder stops at its quota rather than deleting existing footage.

## Local storage and configuration

The service listens on `127.0.0.1` only. By default, data lives under `$XDG_DATA_HOME/frameshift` or `~/.local/share/frameshift`. `FRAMESHIFT_DATA_DIR` overrides that directory, `FRAMESHIFT_FFMPEG` overrides the media executable, and `PORT` sets the loopback port. The Vault has a 10 GiB cap. There are no accounts or remote access features; do not expose the service through a public bind, reverse proxy, or tunnel. Treat the data directory as private footage and keep it out of source control.

Snapshots store `raw_crop.png` (native size and unenhanced), `original_preview.png` (the matched enlargement), `enhanced.png` (the reviewed pixels), and `meta.json`. The original crop is downstream of capture/decode and fixed-size preview normalization; it is not a copy of the camera bitstream. Neither view establishes identity or proves a detail that was not captured.

## Optional AI Zoom

Install the CPU runtime and put a trusted RGB NCHW ONNX model at `models/realesr-general-x4v3.onnx` (or set `FRAMESHIFT_MODEL` to its absolute path). The [release notes](docs/06-release-notes.md) identify the exact Real-ESRGAN export used for verification. Restart FrameShift after installing the runtime or replacing the model.

```sh
.venv/bin/python -m pip install -r specs/requirements-ai.txt
```

## Verify and package

```sh
pnpm verify           # types, tests, build, integration and Chromium smoke
pnpm release:archive  # Linux x64 archive and SHA-256 checksum; requires GNU tar
```

The browser tests require Chrome or Chromium (`CHROME_BIN` overrides the default) and FFmpeg with `libx264`. Screenshots are written to `artifacts/`. `FRAMESHIFT_PYTHON` can select another Python executable; `FRAMESHIFT_TEST_ONNX` enables the optional real-model test. The separate TypeScript service is retained for prototype integration tests; `pnpm start` launches FastAPI.

To run the extracted archive, enter its root and use the following commands. Node is not required:

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r specs/requirements.txt
./start.sh
```