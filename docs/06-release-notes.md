# FrameShift 0.1.0 — Linux x64

FrameShift is a single-user, loopback-only video workspace for synthetic footage, imported videos, V4L2 cameras, and direct RTSP/HTTP feeds. It does not require a camera, cloud service, account, GPU, or AI model.

## What ships

- 720p live enhancement, original/enhanced preview, debounced controls, and exact-frame selection with a keyboard or pointer.
- Side-by-side detail comparisons at 2×, 3×, and 4×, conservative multi-frame fusion, and paired PNG/JSON snapshots.
- Automatic reconnect for interrupted network feeds. A new generation on reconnect prevents stale frames from being used for comparison or recording.
- Segmented local recording, browser playback for supported H.264, MP4 downloads, and explicit deletion in the Vault. The 10 GiB cap protects existing media; the recorder stops instead of purging it.
- A Linux x64 archive with a SHA-256 checksum. The runtime requires Python 3.12 and the pinned Python packages, not Node. See the included README for installation.

## Verification

- `pnpm verify` runs type checks, workspace unit and integration tests, FastAPI tests, and a Chrome workflow at 1440×900 and 390×844. `FRAMESHIFT_APP_DIR=/absolute/path/to/extracted/archive pnpm smoke` reruns the browser workflow against the packaged launcher.
- The noisy-text regression measures PSNR against a clean fixture. It is evidence of noise reduction on that fixture, not of general optical recovery or identification accuracy.
- On Linux, an integrated UVC camera was tested via `/dev/video0`. A local MediaMTX RTSP publisher was stopped and restarted to verify reconnect and recording finalization. HTTP reconnect is covered by a local MJPEG fixture. No Android handset or external IP camera was attached during validation. Use the Android setup guide and verify the target device on its actual network before relying on it.

## Tested optional model

The CPU integration test used Qualcomm’s [Real-ESRGAN-General-x4v3 ONNX export at revision `fe119b6`](https://huggingface.co/qualcomm/Real-ESRGAN-General-x4v3/tree/fe119b62b7cb27c3fa5fd3d992122f8e5a3a52c4) with ONNX Runtime 1.20.1. The test model is not part of the archive.

```text
bea98dff749104082449888501454b85a05ace135c89249599caec7ef2dace23  Real-ESRGAN-General-x4v3.onnx
```

`FRAMESHIFT_TEST_ONNX=/absolute/path/to/model.onnx pnpm verify` adds real CPU inference and verifies that the saved result is labeled as AI-enhanced. Neither conventional enhancement nor AI output proves details not recorded by the sensor.