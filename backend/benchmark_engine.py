"""Reproduce CPU engine timings from repo root: python -m backend.benchmark_engine.

Timings exclude fixture creation, capture, JPEG/PNG encoding and transport.
For the opt-in <2 ms gamma assertion use:
    FRAMESHIFT_STRICT_PERF=1 python -m pytest -s backend/tests/test_engine.py -k cached_gamma
"""
import argparse
from hashlib import sha256
import importlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from types import ModuleType
from time import perf_counter_ns

import cv2
import numpy as np

from backend.app.capture import Frame, synthetic
from backend.app.enhance import enhance, gamma_lut
from backend.app.upscaler import compare_detail


def measure(label, call, samples):
    for _ in range(3):
        call()
    timings = []
    for _ in range(samples):
        start = perf_counter_ns()
        call()
        timings.append((perf_counter_ns() - start) / 1e6)
    p50, p95 = np.percentile(timings, (50, 95))
    print(f'{label:34s} median {p50:8.3f} ms   p95 {p95:8.3f} ms')


def previous_module(ref, name):
    """Load an explicitly selected, trusted local revision under a separate name."""
    package = '_frameshift_benchmark_previous'
    if package not in sys.modules:
        parent = sys.modules[package] = ModuleType(package)
        parent.__path__ = []
        for part in ('enhance', 'upscaler'):
            source = subprocess.check_output(['git', 'show', f'{ref}:backend/app/{part}.py'])
            qualified = f'{package}.{part}'
            module = sys.modules[qualified] = ModuleType(qualified)
            module.__package__ = package
            exec(compile(source, f'{ref}:backend/app/{part}.py', 'exec'), module.__dict__)
    return importlib.import_module(f'{package}.{name}')


def ssim(reference, candidate):
    a, b = (cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) for img in (reference, candidate))
    blur = lambda array: cv2.GaussianBlur(array, (11, 11), 1.5)
    ma, mb = blur(a), blur(b)
    va, vb, cov = blur(a*a) - ma*ma, blur(b*b) - mb*mb, blur(a*b) - ma*mb
    return float(((2*ma*mb + 6.5025)*(2*cov + 58.5225) /
                  ((ma*ma + mb*mb + 6.5025)*(va + vb + 58.5225))).mean())


def quality_suite(model):
    """Known high-resolution references, deterministic downsampling and sensor noise."""
    from backend.app.upscaler_onnx import upscale

    print('\n12 controlled 4× fixtures; table: RGB PSNR / luma SSIM (higher is better)')
    print('fixture       Original       CPU single      CPU multi' + ('       AI' if model else ''))
    print('AI model sha256:', sha256(model.read_bytes()).hexdigest()) if model else None
    box = dict(x=0, y=0, width=57, height=41)
    shape = box['height'], box['width']
    width, height = box['width'] * 4, box['height'] * 4
    yy, xx = np.indices((height, width))
    neutral = dict(denoise=0, brightness=1, contrast=0, sharpen=0, autoWB=False)
    scores = {}
    for scene in ('text', 'color', 'lines', 'texture'):
        for noise in (0, 4, 10):
            rng = np.random.default_rng(2106 + noise)
            clean = np.full((height, width, 3), 35, np.uint8)
            if scene == 'text':
                cv2.putText(clean, 'FZ-52', (14, 102), cv2.FONT_HERSHEY_SIMPLEX, 1.8, (170, 200, 215), 3, cv2.LINE_AA)
            elif scene == 'color':
                cv2.circle(clean, (100, 76), 44, (200, 50, 100), -1, cv2.LINE_AA)
                cv2.rectangle(clean, (94, 83), (212, 142), (26, 180, 100), -1)
            elif scene == 'lines':
                for x in range(0, width, 11):
                    cv2.line(clean, (x, 0), (x + 55, height), (140, 205, 220), 3, cv2.LINE_AA)
            else:
                pattern = np.clip(95 + 40*np.sin(xx/5 + yy/19) + 35*np.sin(yy/4 - xx/14), 0, 255)
                clean[:] = pattern[..., None]
            low = cv2.resize(clean, shape[::-1], interpolation=cv2.INTER_AREA)
            frames = [Frame(n, n*33, np.clip(np.rint(low + rng.normal(0, noise, (*shape, 1))), 0, 255).astype(np.uint8), 'quality')
                      for n in range(1, 9)]
            single = compare_detail(frames[-1], [], box, neutral, 'single')
            multi = compare_detail(frames[-1], frames[:-1], box, neutral, 'multi')
            views = {'Original': single.baseline, 'CPU single': single.enhanced, 'CPU multi': multi.enhanced}
            if model:
                views['AI'] = upscale(multi.ai_input, model, 4)
            row = [(cv2.PSNR(clean, image), ssim(clean, image)) for image in views.values()]
            for method, score in zip(views, row, strict=True):
                scores.setdefault(method, []).append(score)
            print(f'{scene}-{noise:<8} ' + '    '.join(f'{psnr:5.2f} / {similarity:.3f}' for psnr, similarity in row))
    print('Mean         ' + '    '.join(f'{psnr:5.2f} / {similarity:.3f}' for psnr, similarity in (np.mean(values, axis=0) for values in scores.values())))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--samples', type=int, default=16)
    parser.add_argument('--threads', type=int, default=2)
    parser.add_argument('--preset', choices=('natural', 'low-light'), default='natural')
    parser.add_argument('--baseline-ref', help='Trusted local Git revision providing the previous Python engine')
    parser.add_argument('--quality', action='store_true', help='Compare methods on 12 controlled ground-truth crops')
    parser.add_argument('--model', type=Path, default=os.environ.get('FRAMESHIFT_TEST_ONNX'), help='Optional model to score with --quality')
    args = parser.parse_args()
    if min(args.samples, args.threads) < 1:
        parser.error('samples and threads must be positive')
    cv2.setNumThreads(args.threads)
    filters = json.loads((Path(__file__).with_name('app') / 'presets.json').read_text(encoding='utf-8'))[args.preset]
    print(f'{platform.platform()}, Python {platform.python_version()}, OpenCV {cv2.__version__}, NumPy {np.__version__}')
    print(f'{args.samples} samples, {args.threads} OpenCV threads, {args.preset} preset, 3 warmups per case')

    full_hd = np.arange(1080 * 1920 * 3, dtype=np.uint8).reshape(1080, 1920, 3)
    table = gamma_lut(1.5)
    measure('Gamma LUT 1920x1080 RGB', lambda: cv2.LUT(full_hd, table), args.samples)

    frames = [Frame(i, 33 * i, synthetic(i), 'benchmark') for i in range(1, 9)]
    current, previous = frames[-1], frames[-2]
    live = lambda: enhance(current.pixels, filters, previous.pixels)
    measure('Preview 1280x720 RGB', live, args.samples)

    box = dict(x=536, y=330, width=320, height=320)
    single = lambda: compare_detail(current, frames[:-1], box, filters, 'single', 4)
    multi = lambda: compare_detail(current, frames[:-1], box, filters, 'multi', 4)
    measure('Detail 320x320 x4 single', single, args.samples)
    measure('Detail 320x320 x4 multi', multi, args.samples)
    result = multi()
    print(f'Multi: {result.method}, {result.frames_used} frames used, {result.coverage:.1%} coverage')
    if args.baseline_ref:
        old_enhance = previous_module(args.baseline_ref, 'enhance').enhance
        old_compare = previous_module(args.baseline_ref, 'upscaler').compare
        old_filters = dict(denoise=.35, brightness=1.15, contrast=2., sharpen=.25, autoWB=False)
        print(f'Previous engine ({args.baseline_ref}, original startup settings, same input):')
        measure('Previous preview 1280x720 RGB', lambda: old_enhance(current.pixels, old_filters, previous.pixels), args.samples)
        measure('Previous detail 320x320 x4 single', lambda: old_compare(current, frames[:-1], box, old_filters, 'single', 4), args.samples)
        measure('Previous detail 320x320 x4 multi', lambda: old_compare(current, frames[:-1], box, old_filters, 'multi', 4), args.samples)
    if args.quality:
        quality_suite(args.model)


if __name__ == '__main__':
    main()