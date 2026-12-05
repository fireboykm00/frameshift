# FrameShift

Open a real camera or video, improve the picture, and save clips or side-by-side detail comparisons. FrameShift runs locally in your browser on the Mac or Linux computer you start it on. It starts without a source connected.

## Install and start

**[Installation and user guide](INSTALLATION.md)** — Fresh Mac and Linux setup, iPhone and Android connections, all app controls, the Vault, troubleshooting, and automated tests.

Once the host tools are installed, run from the FrameShift folder:

```sh
sh start.sh
```

Open `http://127.0.0.1:8000`. First launch installs the app dependencies and the verified AI model automatically. Leave Terminal open while using FrameShift; press **Ctrl+C** to stop it.

## First comparison

1. Open a video file, turn on a webcam, or enter a direct camera stream address. FrameShift runs on the computer, not the phone.
2. Drag a box on the picture. The **Detail inspector** starts at **2×**, with **Original** beside the **CPU** result. For the AI result, check **AI Zoom** in the inspector and switch between **CPU** and **AI** against Original. AI runs locally and is off by default.
3. **Save snapshot** to preserve the decoded crop separately from the enhanced versions. **Original quality** is the default recording mode; it creates a silent, re-encoded MP4, not a copy of the source bitstream.

AI can invent textures or change edges; keep the source video and use Original as your reference. See [how the image pipeline works](docs/02-algorithms-pipeline.md) and [what changed](docs/06-release-notes.md).

## Checks

From a source checkout with the [verification prerequisites](INSTALLATION.md#automated-checks-source-checkout), run `pnpm install --frozen-lockfile` and `pnpm verify:all`. The full suite tests both CPU-only and real ONNX inference.