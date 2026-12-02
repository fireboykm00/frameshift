# 04 — Storage Pipeline & Android Demo Setup Guide

## 1. Rolling Video Storage (`backend/app/recorder.py`)

Never write an entire day's stream to one monolithic `.mp4` file—if the power fails or the process stops, the `moov` atom is missing and the file is corrupted. Pipe Tier-1 BGR frames directly into an **FFmpeg segmented writer**:

```bash
ffmpeg -y \
  -f rawvideo -vcodec rawvideo -pix_fmt bgr24 \
  -s 1280x720 -r 25 -i - \
  -c:v libx264 -preset ultrafast -crf 23 -pix_fmt yuv420p \
  -f segment -segment_time 300 -reset_timestamps 1 -strftime 1 \
  storage/recordings/cam_%Y%m%d_%H%M%S.mp4
```

- **Storage guardrail:** The shipped Vault checks its 10 GiB quota during recording and stops without silently deleting existing recordings or snapshots. Free space with the Vault's explicit delete controls.
- **Recording fallback:** If FFmpeg is absent, the recorder uses OpenCV `VideoWriter` (`mp4v`) with the same segment duration. Some browsers cannot play that codec; download the MP4 or install FFmpeg with `libx264` for new recordings.

## 2. Paired Zoom Evidence Bundles

Whenever the user clicks **Save Snapshot** in the Zoom Inspector, create a timestamped folder:

```text
storage/snapshots/20261130_194512_842/
├── raw_crop.png        # Exact unprocessed crop from the ring buffer (ground truth)
├── original_preview.png # Matched enlargement of the original crop
├── enhanced.png        # Tier-2 MFSR (or optional AI) upscaled result
└── meta.json           # Timestamp, source label, ROI box, filter params, frames aligned, AI flag
```

The raw crop is unchanged from the normalized capture buffer. Keep the original recording separately if you need the source bitstream.

---

## 3. Connecting Your Android Device for Live Demonstrations

### Option A — Android Over USB as a Native Webcam (Recommended on Arch Linux)

Using [`scrcpy`](https://github.com/Genymobile/scrcpy/blob/master/doc/v4l2.md) with `v4l2loopback` turns your Android back camera into a low-latency `/dev/video2` device with **no app installed on the phone** (requires Android 12+ and USB Debugging enabled):

```bash
# 1. Install packages on Arch Linux (one-time)
sudo pacman -S scrcpy v4l2loopback-dkms v4l2loopback-utils v4l-utils

# 2. Load virtual camera kernel module
sudo modprobe v4l2loopback devices=1 exclusive_caps=1 card_label="Android_USB_Cam"

# 3. Check which /dev/videoN device was created
v4l2-ctl --list-devices

# 4. Stream Android back camera into /dev/video2 (no mirror window)
scrcpy --video-source=camera --camera-facing=back --camera-size=1280x720 \
       --no-audio --no-window --v4l2-sink=/dev/video2
```

Then open FrameShift → **Change source → USB camera** → select the actual V4L2 device shown by `v4l2-ctl`. Replace `/dev/video2` in the command above if your loopback device has a different number.

### Option B — Android Over Wi-Fi (Zero Linux Kernel Setup)

If you want a 30-second wireless demo on any OS:
1. Install **IP Webcam** on Android ([Python + OpenCV setup guide](https://dev.to/jhparmar/building-a-live-streaming-viewer-with-python-and-opencv-44d8)).
2. Connect phone and PC to the same Wi-Fi network (or phone hotspot).
3. Tap **Start server** in the app and note the IPv4 URL (e.g., `http://192.168.1.42:8080`).
4. In FrameShift → **Change source → Network stream**, enter:
   `http://192.168.1.42:8080/video`

### Option C — No Camera / Offline Demonstration

Select **Synthetic Night Demo** in the Source Connector. The backend generates a live 1280×720 30 FPS simulated dark-alley CCTV feed with moving high-contrast license plates, walking silhouettes, dynamic sensor noise, and uneven streetlamp shadows—so you can demonstrate Denoise, Gamma, CLAHE, and Multi-Frame Zoom-and-Enhance anywhere with zero hardware.
