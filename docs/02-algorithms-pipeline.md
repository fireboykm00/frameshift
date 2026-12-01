# 02 — Image Processing & Zoom-and-Enhance Algorithms

## 1. Tier-1 Full-Frame Real-Time Pipeline (`backend/app/enhance.py`)

Color/gamma correction, local contrast enhancement (CLAHE), and noise reduction solve three distinct optical defects and **must run in strict order**. Running CLAHE before denoising amplifies dark-room sensor grain; running CLAHE on raw BGR channels distorts colors.

### Exact Execution Order

1. **Stage 1 — Noise Reduction (`denoise_strength`: `0.0` to `1.0`, default `0.35`)**
   - **Temporal EMA Blending (Primary, ~0.5 ms):** Maintain `prev_frame` in memory and compute an edge-aware motion mask (`absdiff`). Blend static background pixels (`alpha = 1.0 - 0.5 * denoise_strength`) while keeping moving objects sharp (zero ghosting on walking people).
   - **Spatial Edge-Preserving Filter (Optional at `denoise_strength > 0.5`):** Apply a fast small-kernel [OpenCV bilateral filter](https://lindevs.com/bilateral-filtering-of-the-image-using-opencv) (`cv2.bilateralFilter(frame, d=5, sigmaColor=35, sigmaSpace=35)`) only when heavy grain is present.
2. **Stage 2 — Gamma Correction & White Balance (`gamma`: `0.5` to `2.2`, default `1.15`)**
   - Precompute a 256-entry uint8 [Look-Up Table (LUT)](https://pyimagesearch.com/2015/10/05/opencv-gamma-correction/) whenever the `gamma` slider changes:
     ```python
     inv_gamma = 1.0 / max(gamma, 0.1)
     lut = np.array([((i / 255.0) ** inv_gamma) * 255 for i in range(256)], dtype=np.uint8)
     frame = cv2.LUT(frame, lut)
     ```
   - Cache `lut` by `round(gamma, 2)` so per-frame application takes **<0.5 ms** at 1080p.
   - Optional lightweight **Gray-World White Balance** toggle to neutralize yellow sodium streetlight casts.
3. **Stage 3 — Local Contrast Enhancement via LAB-Channel CLAHE (`clahe_clip`: `0.0` to `4.0`, default `2.0`)**
   - If `clahe_clip > 0.0`, convert `BGR → LAB` (`cv2.COLOR_BGR2LAB`), apply [OpenCV `cv2.createCLAHE`](https://opencv24-python-tutorials.readthedocs.io/en/latest/py_tutorials/py_histograms/py_histogram_equalization/py_histogram_equalization.html) (`clipLimit=clahe_clip, tileGridSize=(8, 8)`) **exclusively to the `L` channel** ([PyImageSearch CLAHE guide](https://pyimagesearch.com/2021/02/01/opencv-histogram-equalization-and-adaptive-histogram-equalization-clahe/)), and convert back `LAB → BGR`.
   - Cache the `cv2.CLAHE` object per `round(clahe_clip, 1)` rather than recreating it on every frame.
4. **Stage 4 — Subtle Unsharp Mask (`sharpen`: `0.0` to `1.0`, default `0.25`)**
   - Counteracts soft CCTV plastic dome optics without ringing halos:
     ```python
     blur = cv2.GaussianBlur(frame, (0, 0), sigmaX=1.2)
     frame = cv2.addWeighted(frame, 1.0 + 0.6 * sharpen, blur, -0.6 * sharpen, 0)
     ```

---

## 2. Tier-2 "Zoom & Enhance" ROI Pipeline (`backend/app/upscaler.py`)

### Forensic Principle: Recovery Before Hallucination

Single-frame neural upscalers invent plausible textures when pixels are missing; forensic research ([IPTA Facial Forensics Study](https://vbn.aau.dk/ws/files/215609407/IPTA_Forensics.pdf)) warns against relying on single-image hallucination for identity. Meanwhile, cascaded restoration research ([MDPI / PMC MFSR-SFSR Study](https://pmc.ncbi.nlm.nih.gov/articles/PMC11397888/)) shows that **multi-frame fusion first** recovers genuine sub-pixel detail across consecutive video frames and reduces error at high zoom factors.

### Default Mode — Pure Algorithmic Multi-Frame Super-Resolution (MFSR, 0 MB Models)

Given an ROI rectangle `(x, y, w, h)` normalized `[0..1]` from the browser:
1. **Clamp & Extract:** Convert normalized coordinates to pixel bounds on the raw frame. Clamp `w, h` to `[32, 320]` pixels so CPU compute stays bounded.
2. **Pull Raw Buffer:** Copy the latest `N` frames (`N = 6` to `8`) from `RingBuffer` and crop the same `(x, y, w, h)` patch (plus a 12 px alignment margin on each side) from every frame.
3. **Sub-Pixel Upsample + ECC Alignment:**
   - Upsample each cropped patch by `scale` (`2x`, `3x`, or `4x`, default `4x`) using `cv2.INTER_LANCZOS4`.
   - Use the newest frame as the reference (`ref_gray`). Align each older frame to `ref_gray` via `cv2.findTransformECC` (`MOTION_TRANSLATION` or `MOTION_EUCLIDEAN`, max 25 iterations, `eps=1e-3`). If alignment fails (e.g., rapid occlusion or large motion), skip that frame gracefully rather than blurring the result.
4. **Robust Temporal Fusion:**
   - Compute a **weighted median or trimmed mean** across the aligned frames (rejecting outlier pixels from fast motion) to suppress noise and synthesize real sub-pixel edges.
5. **Local Detail Polish:**
   - Run a gentle LAB-channel CLAHE (`clipLimit=1.8, tileGridSize=(4, 4)`) + adaptive unsharp mask on the fused tile, then trim the 12 px alignment margin.
6. **Return Paired Output:**
   - `raw_crop_b64`: Simple `INTER_NEAREST` or `INTER_LINEAR` upscale of the single newest raw crop (forensic baseline).
   - `enhanced_crop_b64`: The fused MFSR output (plus latency in ms and number of aligned frames).

### Optional Plugin — Tiny ONNX AI Upscaler (`backend/app/upscaler_onnx.py`)

- When `mode="mfsr_ai"` is requested **and** `models/realesr-general-x4v3.onnx` (or a [SPAN](https://github.com/hongyuanyu/SPAN) ONNX model — ~40% lower attention overhead per [arXiv 2026 benchmark](https://arxiv.org/html/2602.11339v2)) exists on disk:
  - Run MFSR fusion first at 1× or 2× to denoise and align real detail, then pass the clean tile through [ONNX Runtime](https://onnxruntime.ai/inference) using [Real-ESRGAN-General-x4v3](https://huggingface.co/qualcomm/Real-ESRGAN-General-x4v3) (1.21M parameters, 4.66 MB; see [Real-ESRGAN Model Zoo](https://github.com/xinntao/Real-ESRGAN/blob/master/docs/model_zoo.md)).
  - Always label the output `"AI-Enhanced (Non-Forensic)"` in the UI badge and `meta.json`.
