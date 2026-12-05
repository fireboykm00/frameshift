# Image restoration and detail inspection

## Live preview

FrameShift separates the bounded 720p preview from decoded source pixels kept for inspection. Preview filters leave internal letterboxing untouched, and the Original preview bypasses the enhancements. The original PNG crop is saved separately from any enlarged preview.

Enhanced first rejects temporal samples around motion, then smooths luminance and the two chroma components separately with edge-aware filters. The color and tonal transform follows, then lightness-only CLAHE and bounded local texture, clarity and sharpening. The capture loop never waits for enhancement; it publishes the latest frame rather than queueing stale ones. Preview and enhanced recording use OpenCV's OpenCL path if a device passes a local speed and image-agreement probe. The regular CPU implementation remains available (`FRAMESHIFT_OPENCL=0` disables the probe).

## Detail inspection

The browser pins the displayed frame and sends preview coordinates. The backend maps the selection into the decoded inspection image, limits the crop to 320×320 source pixels, and returns same-size comparison views. The Original comparison uses bicubic interpolation above 1×. Saved raw crops contain the inspection pixels before interpolation.

Multi-frame mode estimates translation using ECC. Before merging, it rejects unreliable alignment and checks native-resolution blocks for coherent disagreement or strong outliers. A conflicting neighbor vetoes blending in that block; the selected frame supplies those pixels. Only real samples within the overlapping frame footprint contribute. Capture generations, playback discontinuities, and stale timestamps prevent unrelated frames from entering the comparison. Coverage reports the proportion of the crop where older frames contributed, not a guarantee of correctness. A conservative fallback to the selected frame is intentional.

The merge is native-resolution denoising, followed by interpolation for display. FrameShift does not claim measurable optical super-resolution, reconstruction of illegible text, or forensic identification.

## Enhanced color

The default grade is shared by live video, enhanced recording, and detail inspection. It builds a cached 33³ display-RGB LUT from a float Oklab recipe, sampled with trilinear interpolation. Eight hue ranges overlap smoothly around the full circle, with independently adjustable hue, chroma and lightness. Vibrance favors muted colors without detecting people; a hue-based guard reduces the automatic boost on skin-like colors. Saturation and the Color Mixer still respond to user adjustments. Chroma is softly compressed along constant-lightness, constant-hue rays near the display boundary. Exact gray inputs get a separate neutral transform to avoid interpolation casts. Temperature and tint correct already decoded video; Dehaze is a bounded tone and color adjustment, not physical haze reconstruction.

The default recipe is defined in `backend/app/grade-controls.json`. The workspace exposes Exposure, Contrast and Denoise and groups the other controls under Adjust. The look is distinct from pixel enlargement: it can make captured colors more vivid, but it cannot recover clipped highlights, colors the camera never recorded, or colors outside the output display gamut. Older snapshot files remain readable and are not rewritten.

## AI Zoom

The optional local ONNX model receives a lightly restored **native-size** input, with no CLAHE or presharpening. Fixed-shape models use reflection padding or overlapping tile context instead of distorting crops. The adapter trims context, stitches the result, and resizes once only if the requested enlargement differs from the model's output. The same color recipe is then applied. AI stays separate from Original and Enhanced; inference failure leaves Enhanced available. AI output can change real edges and invent textures. The Vault stores it separately and includes the exact model SHA-256.

## Measurement

### Enhanced v2

On Linux with a Core i3-1215U and Intel UHD Graphics, processing 60 warm 1280×720 frames from a 30 fps moving test clip took **70.7/90.7 ms median/p95** on CPU and **18.4/20.4 ms** with OpenCL. In separate five-second application runs, the backend processed about 30 fps. A loopback client received **29.6 distinct frames/s** without recording and **29.0** during Enhanced recording, with p95 age from decoded capture to client of **58 ms** and **63 ms**. This age excludes camera and display latency. The 25 fps H.264 recording wrote 139 frames with no repeated samples. The CPU-only route does not meet the 30 fps target on this host.

The color fixture covers 180 muted hues at one intensity; the initial release criterion is at least 25% more CIE Lab chroma at every sampled hue. The neutral ramp retains the endpoints and channel equality. A seeded flat-field test checks noise before grading, edge contrast and moving-patch trails; luminance standard deviation falls about **61%** without needing a temporal sample. These fixtures do not cover every scene or motion pattern. macOS and a live iPhone RTSP feed still need hardware validation.

### Reference pipeline

The numbers below describe the previous reference pipeline, not `enhanced-v2`. To run the reference restoration benchmark from the source checkout:

```sh
uv run --no-project --python 3.12 --with-requirements specs/requirements.txt \
  python -m backend.benchmark_engine --baseline-ref 5c1e7e1 --quality --samples 8
```

For AI scoring, also pass `--with-requirements specs/requirements-ai.txt` to UV and `--model models/realesr-general-x4v3.onnx` to the benchmark. Use only a trusted local revision for `--baseline-ref`: it runs that revision's engine code.

On Linux x64, using two OpenCV threads and eight measured samples after warmup, the previous and current median/p95 times were **11.8/16.3 → 28.9/39.2 ms** for 720p preview enhancement and **814/905 → 136/175 ms** for 320×320 multi-frame crops at 4×. This measures the engine, not decoding, browser transport or simultaneous recording. A separate limited AI inference run took about **0.25 s** for a 96×64 crop including model startup and **1.93 s** for a 320×320 crop with the session warm. It raised peak RSS by about **61 MiB** over the benchmark process baseline; this is not the browser or full app footprint.

On 12 deterministic crops (text, shapes, lines, texture; each at three noise levels), mean RGB PSNR / luma SSIM was **27.27 dB / 0.846** for bicubic Original, **27.50 / 0.851** for single-frame CPU, **28.15 / 0.884** for multi-frame CPU, and **23.90 / 0.856** for AI. This comparison uses neutral exposure/contrast settings to isolate enlargement and multi-frame denoising. AI helped on some noisy inputs but struggled with fine textures, so it stays opt-in. These fixtures do not replace a large real-footage review or cross-platform testing. The 2 ms full-HD gamma microbenchmark can be enforced separately with `FRAMESHIFT_STRICT_PERF=1`; it is not an end-to-end FPS target.

One short Linux load test used a synthetic 1080p/25 file, loopback polling of the 720p RGBA preview, native Original recording and 320×320 detail requests at 4×. With recording and zoom active, the preview delivered about **9 distinct frames/s** with a **440 ms p95** age at the API client. The CPU detail request took **435 ms** and the two AI requests took **6.33 s** and **5.11 s** end to end. Peak backend RSS was **527 MiB**, excluding the browser and encoder; **151 of 278** encoded frames repeated the last source sample. This is one run on a shared machine, not a sustained-throughput guarantee or a measurement of camera-to-screen latency. Real-footage quality, macOS, physical Android, and external IP cameras were not validated in this pass.