# Install and use FrameShift

FrameShift runs on your **Mac or Linux computer**, not on your phone. The browser opens the local workspace at `http://127.0.0.1:8000`. A phone can provide video over your local network or appear as a webcam. You don't need an account, Docker, a GPU, or a camera to launch FrameShift.

1. [Set up macOS](#macos) or [set up Linux](#linux).
2. [Get the source or extract an archive](#get-frameshift), then [start with one command](#start-and-stop).
3. [Connect a phone, camera, or video file](#connect-a-video-source).
4. [Turn on AI and adjust the image](#app-controls), [save to the Vault](#recordings-and-snapshots), and [run the checks](#verification).

## macOS

Open **Terminal**. On Apple Silicon use a native `arm64` terminal, not one running under Rosetta; on Intel use `x86_64`. Check with `uname -m` and `sw_vers -productVersion`.

### Homebrew path

Use this path on a supported Apple Silicon Mac. Check [Homebrew's support tiers](https://docs.brew.sh/Support-Tiers) and the binary availability for [Node 24](https://formulae.brew.sh/formula/node@24) and [FFmpeg](https://formulae.brew.sh/formula/ffmpeg); on Intel or without those packages, use the alternative below. If Homebrew is not installed, use the [official installer](https://brew.sh/) and follow its printed **Next steps** to add `brew` to your shell's PATH. If prompted for Apple's command-line tools, let the install finish before continuing.

```sh
brew install uv node@24 ffmpeg
export PATH="$(brew --prefix node@24)/bin:$HOME/.local/bin:$PATH"
npm install --global --prefix "$HOME/.local" pnpm@12.23.0
```

For new Terminal windows, put the `export PATH=…` line in `~/.zshrc` once (or your shell's startup file). If you already use a Node version manager, activate Node 24 through that instead of installing another copy. Google Chrome is the browser used by the smoke tests; install it from [Google](https://www.google.com/chrome/) or use `brew install --cask google-chrome`.

### Older macOS or Intel without supported Homebrew

For macOS **13.5 or later** ([Node.js 24's minimum](https://nodejs.org/en/blog/migrations/v22-to-v24)), an alternative is the official [Node.js 24 installer](https://nodejs.org/en/download) and the [uv installer](https://docs.astral.sh/uv/getting-started/installation/). For FFmpeg, install [MacPorts for your macOS version](https://www.macports.org/install.php), including the required Apple command-line tools, and use the [FFmpeg port with `libx264`](https://ports.macports.org/port/ffmpeg/details/). After installing Node and MacPorts:

```sh
curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="$HOME/.local/bin:/opt/local/bin:$PATH"
npm install --global --prefix "$HOME/.local" pnpm@12.23.0
sudo port install ffmpeg +gpl2
```

Use Chrome if [your macOS version supports it](https://support.google.com/chrome/a/answer/7100626). Python wheels for the pinned FrameShift dependencies resolved and unpacked for Intel and Apple Silicon targeting Ventura 13; that is **not** a native launch or playback test. On an older Mac, use the checklist below before relying on it.

## Linux

Use a 64-bit glibc-based distribution (the [official Node.js 24 Linux binaries](https://nodejs.org/en/blog/migrations/v22-to-v24) require glibc 2.28 or newer). Linux x86-64 is the tested configuration. Install the host packages for your distribution. On Ubuntu or Debian:

```sh
sudo apt update
sudo apt install curl ca-certificates ffmpeg git
```

Or on Arch Linux:

```sh
sudo pacman -Syu curl ca-certificates ffmpeg git
```

For source use, install [Node.js 24](https://nodejs.org/en/download) using a supported user-level installer/version manager or the official binary for your architecture. Open a shell with `node` and `npm` on PATH, then run:

```sh
curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
npm install --global --prefix "$HOME/.local" pnpm@12.23.0
```

Keep `~/.local/bin` on PATH in future shells. Install [Google Chrome](https://www.google.com/chrome/) for verification; if it's installed somewhere other than `/usr/bin/google-chrome`, point `CHROME_BIN` at the executable when testing. If you only use the **prebuilt Linux x64 archive**, you can skip Node and pnpm; `uv`, an H.264-capable FFmpeg, and a browser are still needed for the full workflow.

### Check the host tools

```sh
uv --version
node --version          # source only: 22.18+ (24 recommended)
pnpm --version          # source only: 12.x (project pin: 12.23.0)
ffmpeg -hide_banner -encoders | grep -E '[[:space:]]libx264[[:space:]]'
```

No manual Python or pip setup is needed. Do not use `sudo` to run FrameShift, uv, or the user-local npm command. Without `libx264`, the full recording/playback workflow is not supported; if FFmpeg is missing, FrameShift can fall back to MP4V, which may not play in the browser.

## Get FrameShift

From the repository, after the changes you want are pushed to `main`:

```sh
git clone https://github.com/fireboykm00/frameshift.git
cd frameshift
```

Or copy the **archive and its matching `.sha256` file** together into `Downloads`. Verify before extracting. Example for the cross-platform source-test archive:

```sh
cd "$HOME/Downloads"
archive=frameshift-mac-test-2026-12-05.tar.gz
shasum -a 256 -c "$archive.sha256" && tar -xzf "$archive" && cd "${archive%.tar.gz}"
```

For the prebuilt Linux x64 archive, use `archive=frameshift-0.2.0-linux-x64.tar.gz` and the same pattern. On Linux, `sha256sum -c "$archive.sha256"` is also fine. Stop if verification fails. If you already have the source checkout, stop the app and run `git pull --ff-only` before restarting. The Vault lives outside the source folder by default; archives do not contain your footage, Vault, or model.

## Start and stop

From the checkout or extracted directory:

```sh
sh start.sh
```

This is the **same command every time**. On first launch, it installs locked UI dependencies and builds the browser app (source only), provisions Python 3.12 and the pinned Python dependencies through uv, downloads and verifies the pinned Qualcomm Real-ESRGAN ONNX model, and prepares ONNX Runtime for CPU inference. Subsequent launches reuse the model and cached packages. You don't need to run `setup-ai.sh`, pass `--ai`, or restart to switch AI on or off in the app. First launch needs network access to the dependency registries and Hugging Face; allow time for the downloads and build. After that, processing stays local. If AI setup fails, the terminal explains why and FrameShift still offers the non-AI features.

Open the address printed in Terminal (default `http://127.0.0.1:8000`) **on the computer running FrameShift**. Leave that terminal running. Stop recording and wait for it to finish before stopping FrameShift with **Ctrl+C**. If port 8000 is occupied, use `PORT=8001 sh start.sh` and open `http://127.0.0.1:8001` instead. Do not expose the app or camera feed to the internet.

## Connect a video source

### Start with a local clip or webcam

- **Video file → Choose a video → Open video**: Start with an H.264 MP4 under 512 MiB. Files loop; you can pause, resume, or jump to a specific time. If your phone records HEVC and your clip won't open, keep the original and export a separate H.264 test copy.
- **This device’s camera → Turn on camera → Allow**: Works with a built-in or plugged-in camera recognized by the host browser. If Chrome initially hides device names, grant camera permission, then reopen **Change source** to choose the device from the **Camera** list when shown. If needed, set the default in Chrome's **Settings → Privacy and security → Site settings → Camera**, and reconnect. On macOS also allow Camera access for Chrome in **System Settings → Privacy & Security → Camera**. Leave the browser tab open. There is no microphone capture.

### iPhone or Android over Wi-Fi (macOS or Linux)

1. Connect the phone and computer to the **same trusted LAN**. A wired computer can join the same LAN as a Wi-Fi phone. Avoid guest Wi-Fi with device isolation, and check that a VPN does not block local traffic.
2. On your phone, use a camera streaming app that **serves a direct HTTP MJPEG or RTSP stream** that the computer can open. A viewer page, cloud/share link, or app that only *pushes* RTMP to a service won't work as a direct feed. Allow the phone app to use the camera and, if prompted, access the local network. Start streaming. For a first test use 720p and, for RTSP, choose H.264 and a short keyframe interval (around 1–2 seconds if configurable).
3. Copy the app's exact stream URL, including the port and path. Example shapes only: `http://192.168.1.23:8080/video` or `rtsp://192.168.1.23:8554/live`. If the app only shows `localhost` or `0.0.0.0`, use the phone's LAN address instead. When authentication is required, use the app's authenticated stream address and don't share it in logs or screenshots.
4. In FrameShift on the computer, choose **Network camera → Direct video address → Connect camera**. Wait for the first image. For an IP camera, use the same connector with the camera's direct stream URL from its own settings or manual.
5. Check landscape and portrait orientation. If the image is sideways or mirrored, adjust orientation/mirroring in the publisher or rotate the phone; FrameShift doesn't have a rotation or mirror control. Keep the publisher in the foreground for the first test. Some publishers stop returning frames when the phone locks or the OS puts them to sleep.
6. Stop the publisher for a few seconds, then restart it at the **same URL**. Check that FrameShift reports **Reconnecting** and returns to a moving preview. If the phone gets a new IP, use **Change source** and enter the new address. Test phone auto-lock separately; fixture tests do not prove individual app or firmware behavior.

### iPhone as a Mac webcam (Continuity Camera)

This is a **device camera**, not a network URL. Check [Apple's requirements and troubleshooting](https://support.apple.com/en-us/102546): iPhone XR or later with iOS 16+, macOS Ventura 13+, same Apple Account with two-factor authentication, and Wi-Fi and Bluetooth enabled with the devices nearby. Enable **Settings → General → AirPlay & Continuity → Continuity Camera** on the iPhone (the menu may instead say **AirPlay & Handoff**). Mount or prop the phone in landscape, lock it, and stay near the Mac. Turn off Personal Hotspot and Mac Internet Sharing; for wireless use, stop AirPlay or Sidecar. For USB, use a data cable and accept the trust/accessory prompts. Try the iPhone in FaceTime or Photo Booth if it doesn't appear, then close that app and select the iPhone through FrameShift's **This device’s camera** flow above. If the native option doesn't work, use the LAN method.

### Android as a USB webcam (macOS or Linux)

Use a **data-capable USB cable**. On supported models, unlock the phone, tap the USB notification, then choose **Use USB for → Webcam**. See [Google's Pixel webcam instructions](https://support.google.com/pixelcamera/answer/14274129). Not all Android devices offer UVC webcam mode; use the LAN method if it isn't available. On the host, choose **This device’s camera → Turn on camera** and select the phone if the browser lists it. Close other apps using the camera before retrying.

## App controls

**Enhanced** is the default live look: bold color across the full hue range, with separate luminance and color noise reduction. It needs no AI. Click **Adjust** for the detailed controls, or **Reset to Enhanced defaults** for the original recipe. When the live settings change after inspecting a crop, choose **Reapply to this frame** to compare the same captured moment using the new settings.

**Full-screen viewing:** Click an image in the Detail Inspector or the Vault. In **Wipe**, use the expand button beside **1:1**. The viewer fills the browser window and can switch between the available image versions. Select **Fullscreen** to hide browser chrome where supported. Select **Close** or press **Esc** to return.

| Control | Where to find it and what it does |
| --- | --- |
| **Original / Enhanced** | Above **Live preview**. Original bypasses the preview filters; Enhanced uses the sliders below, independently of the detail and recording choices. |
| **Exposure / Contrast / Denoise** | Always shown under **Live adjustments**. The starting values are +0.20 EV, +18 and 80/100. Switch to **Enhanced** to adjust them. |
| **Adjust** | Open Light (Highlights, Shadows, Whites, Blacks), Color (Temperature, Tint, Vibrance, Saturation), Effects (Texture, Clarity, Dehaze), or Detail (Color Denoise, Sharpening). The **Color Mixer** edits Hue, Saturation and Luminance in eight overlapping ranges. Enter an exact value with the number field and press Enter. Temperature is relative to the camera's already decoded video. |
| **Select a detail** | Drag a box on the picture, or use **Select detail**, adjust the X/Y/width/height fields, and choose **Inspect detail**. With the image focused, Enter starts/inspects, arrows nudge the box, Shift+arrow takes larger steps, and Escape cancels. |
| **2× / 3× / 4×** | **Detail inspector**. It starts at **2×** with **Original** alongside the single-frame **Enhanced** result. Original is enlarged for like-for-like comparison; the saved raw crop is not enlarged. |
| **Multi-frame** | **Detail inspector**. Off by default. Check it to reduce noise using matching neighboring frames. Motion or poor matches can cause a single-frame fallback; check **Restoration**, **Frames used**, and **Fusion coverage** when shown. |
| **AI Zoom** | Check **AI Zoom** in the **Detail inspector** and select the **AI** comparison when it appears. It uses the same grade but a different enlargement method. AI is off by default, runs locally on the selected crop, and is never used for live preview or recordings. The separate Multi-frame toggle is disabled while AI mode is active. |
| **Side by side / Wipe / 1:1 output pixels** | In the detail comparison. Wipe overlays both versions with a slider; 1:1 shows each output pixel without fitting the image to the panel. Neither mode changes what gets exported. |
| **Recording mode** | **Recording** panel. **Original quality** is the default; switch to **Enhanced** to burn in the preview filters. Stop the recording before changing source or mode. |

These processing choices are in the app and don't require a restart. Detail and recording selections reset on page reload; live adjustments stay with the running workspace. There is no saved settings profile. Enter the stream URL in the source connector; phone permissions and rotation are configured on the phone, and host tools, storage location, and port are configured outside the app. Zoom cannot recover reliably identifiable details that weren't captured. AI can invent textures or change small letters and edges; use Original and the source footage as your reference.

## Recordings and snapshots

- **Save snapshot** writes `raw_crop.png`, `original_preview.png`, `enhanced.png`, `ai.png` only when AI was used successfully, and metadata. In **Vault → Snapshots**, choose **Download Enhanced PNG**. The PNG matches the inspected result; the crop uses up to 320×320 decoded inspection pixels, not the preview. Older graded snapshots still open as Enhanced without rewriting their files. Keep the original camera footage separately.
- To test playback, choose **Original quality → Start recording**, wait about 10 seconds, choose **Stop recording**, then **Vault → Recordings → Play**. Original quality bypasses enhancements but is still a **silent, re-encoded MP4**, not a bitstream copy. Enhanced records the filtered preview even if you're viewing Original. With FFmpeg, recordings are H.264 and split into roughly five-minute segments. Repeated frames may be reported if the recorder needed to maintain playback cadence.
- The Vault persists at `~/.local/share/frameshift` on both platforms, or `$XDG_DATA_HOME/frameshift` when set. The 10 GiB quota stops writes rather than deleting old media. Download or delete explicitly from the Vault. Before changing machines, stop FrameShift and back up the whole data directory. Do not share a writable Vault between running instances.

### Startup settings outside the app

```sh
PORT=8001 FRAMESHIFT_DATA_DIR="$HOME/FrameShiftVault" sh start.sh
```

`FRAMESHIFT_FFMPEG` can point to an absolute path to an FFmpeg executable with `libx264`. Advanced users can point `FRAMESHIFT_MODEL` at an absolute path to a trusted compatible ONNX file instead of the verified default. Custom models are not validated against the project's model checksum and may not work with the adapter.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Startup says a tool is missing or of the wrong version | Run the host tool checks above in the **same shell**. Check `command -v uv node pnpm ffmpeg`; select a native architecture and reopen the shell after changing PATH. |
| Browser can't connect | Leave the launcher terminal open and read its output. Use its printed loopback URL and port on that computer, not on the phone. Try `PORT=8001 sh start.sh` if the default port is busy. |
| AI Zoom is greyed out or inference fails | Wait for an active source. Read the launcher output for model download/checksum and ONNX runtime messages. Check local disk space, HTTPS access to Hugging Face and the package registries, and whether `FRAMESHIFT_MODEL` was set. For the pinned model only, `sh setup-ai.sh` verifies or repairs the download; restart with `sh start.sh`, then use **AI Zoom** in the app. If only one crop fails, retry with a smaller selection; Enhanced remains available. |
| The live preview is slow or the GPU driver is unstable | FrameShift tests OpenCL at runtime and uses it only if it is faster and visually close to the CPU path. Try `FRAMESHIFT_OPENCL=0 sh start.sh` to force the fallback. The capture thread keeps the latest frame instead of queueing stale video; throughput varies by machine. |
| Camera not listed | Check OS and browser permissions, test the camera in another app, then close that app. Reconnect USB using a data cable. For a phone, check its webcam mode; if unavailable, try a direct LAN stream. |
| Network video won't start or keeps reconnecting | Verify the full URL and credentials (try the same feed in an independent local player on the host), ensure local-network access and camera permission, check for guest Wi-Fi/VPN isolation, switch RTSP to H.264 with a shorter keyframe interval, or try HTTP MJPEG. The RTSP opener and reader have bounded 6.5-second timeouts; retries are separate. |
| Clip plays poorly or recording won't play | Test a small H.264 MP4 in Chrome and verify `libx264`. Stop recording and wait for finalization before playback. If a file doesn't play in the Vault, download it and try a local player. If the Vault is full, export and delete old items before recording again. |

## Verification

### On the actual Mac, Linux computer, or phone

1. Start `sh start.sh`. Confirm the workspace opens without a selected source and without an AI setup error.
2. Open a short H.264 MP4. Let it play, seek, pause/resume, and switch Original/Enhanced. Adjust each slider in Enhanced mode.
3. Inspect a small crop. Check that **2×**, **Original** and **CPU** are the initial comparison; try 3×/4×, Multi-frame, Wipe, and 1:1. Enable AI, confirm the **AI** label, switch to CPU, and turn AI off again. Save one AI-enabled and one CPU-only snapshot and check their respective assets in the Vault.
4. Make and play a short **Original quality** recording. Make a separate **Enhanced** recording. Restart FrameShift and confirm the saved items are still present.
5. Connect the actual phone or camera. Check orientation, motion, disconnect/reconnect, and play an Original quality recording from that feed. Note the OS, phone/camera model, protocol, and firmware/app version; report the symptom and sanitized log if a check fails.

### Automated checks (source checkout)

With the host tools and Chrome installed, run this from the repo. Stop a launcher first if you want to avoid running both at once; tests use separate ports and temporary media storage.

```sh
pnpm install --frozen-lockfile
pnpm verify:all
```

This runs the full suite twice (CPU-only, then real ONNX): TypeScript checks, builds, Node unit and integration tests, Python tests, and Chrome desktop and Pixel-emulated touch smoke tests. It doesn't prove behavior on a physical phone or a particular camera firmware. Set `CHROME_BIN=/absolute/path/to/chrome` in your environment if needed. `pnpm verify` alone checks CPU-only unless `FRAMESHIFT_TEST_ONNX` is set. Screenshots go to `artifacts/`. Internal `backend/start.sh` and `backend/verify.sh` are for development/testing; normal use is `sh start.sh`.

To build the prebuilt Linux x64 archive (from a Linux checkout with GNU tar) and smoke-test it from a fresh extraction:

```sh
pnpm release:archive
archive=frameshift-0.2.0-linux-x64
(unset FRAMESHIFT_MODEL FRAMESHIFT_TEST_ONNX
(cd artifacts && sha256sum -c "$archive.tar.gz.sha256") &&
test_dir=$(mktemp -d) &&
trap 'rm -rf -- "$test_dir"' EXIT &&
tar -xzf "artifacts/$archive.tar.gz" -C "$test_dir" &&
FRAMESHIFT_APP_DIR="$test_dir/$archive" pnpm smoke)
```

The archive smoke check uses `sh start.sh` with no AI flag and requires it to make the model available automatically. Media used by automated checks is generated for the tests, not installed into your Vault.