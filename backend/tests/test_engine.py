from threading import Thread
from time import monotonic, sleep

import cv2
import numpy as np

from backend.app.capture import Capture, Frame
from backend.app.enhance import clahe_lightness, gamma_lut
from backend.app.upscaler import compare


def test_cached_gamma_full_hd_budget():
    cv2.setNumThreads(2)
    frame = np.full((1080, 1920, 3), 70, dtype=np.uint8)
    table = gamma_lut(1.5)
    assert gamma_lut(1.5) is table and table[70] > 70
    cv2.LUT(frame, table)
    times = []
    for _ in range(16):
        start = monotonic()
        cv2.LUT(frame, table)
        times.append(monotonic() - start)
    assert np.median(times) < .002


def test_clahe_preserves_lab_chroma():
    original = np.empty((128, 128, 3), dtype=np.uint8)
    original[..., 0] = np.linspace(90, 150, 128, dtype=np.uint8)
    original[..., 1:] = [131, 124]
    rgb = cv2.cvtColor(original, cv2.COLOR_LAB2RGB)
    before = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(int)
    after = cv2.cvtColor(clahe_lightness(rgb, 2), cv2.COLOR_RGB2LAB).astype(int)
    assert np.mean(abs(after[..., 0] - before[..., 0])) > 2
    assert np.max(abs(after[..., 1:] - before[..., 1:])) <= 3


def test_capture_ring_under_concurrent_readers():
    capture = Capture({'kind': 'synthetic'})
    capture.start()
    try:
        def read():
            for _ in range(50):
                frame = capture.latest()
                if frame:
                    values = capture.through(frame.number)
                    assert len(values) <= 8
                    assert [f.number for f in values] == sorted({f.number for f in values})
                sleep(.01)

        readers = [Thread(target=read) for _ in range(4)]
        for thread in readers:
            thread.start()
        for thread in readers:
            thread.join()
        latest = capture.latest()
        assert latest is not None and latest.number >= 8
        assert len(capture.through(latest.number)) == 8
        assert not latest.pixels.flags.writeable
    finally:
        capture.stop()


def test_exact_roi_and_subpixel_alignment():
    rng = np.random.default_rng(42)
    texture = cv2.GaussianBlur(rng.integers(32, 224, (110, 140), dtype=np.uint8), (5, 5), 1)
    clean = np.repeat(texture[..., None], 3, axis=2)
    samples = []
    for n, shift in enumerate([-.65, .65, 0], 1):
        moved = cv2.warpAffine(clean, np.float32([[1, 0, shift], [0, 1, shift / 2]]), (140, 110), borderMode=cv2.BORDER_REFLECT_101)
        noise = rng.normal(0, 2, (110, 140, 1))
        samples.append(Frame(n, n, np.clip(moved + noise, 0, 255).astype(np.uint8), 'same-generation'))
    box = dict(x=20, y=20, width=90, height=64)
    settings = dict(denoise=0, brightness=1, contrast=0, sharpen=0)
    raw, baseline, fused, used = compare(samples[-1], samples, box, settings, 'multi')
    assert used >= 2
    assert np.array_equal(raw, samples[-1].pixels[20:84, 20:110])
    assert baseline.shape == fused.shape == (256, 360, 3)
    assert np.mean(abs(cv2.Laplacian(fused[..., 0], cv2.CV_32F))) > .45
    big = Frame(1, 0, np.zeros((360, 640, 3), dtype=np.uint8), 'different-generation')
    raw, *_ = compare(big, [], dict(x=10, y=20, width=999, height=999), settings, 'single')
    assert raw.shape == (320, 320, 3)


def test_fusion_improves_noisy_text_against_clean_reference():
    clean = np.full((104, 162, 3), 52, np.uint8)
    cv2.rectangle(clean, (16, 26), (140, 75), (155, 149, 128), -1)
    cv2.putText(clean, 'RAD-492K', (20, 58), cv2.FONT_HERSHEY_SIMPLEX, .7, (34, 36, 42), 2, cv2.LINE_AA)
    rng = np.random.default_rng(42)
    frames = []
    shifts = [(-.3,.2), (.25,-.2), (.1,.3), (-.35,-.1), (.3,-.25), (0.,0.)]
    for n, (dx, dy) in enumerate(shifts, 1):
        shifted = cv2.warpAffine(clean, np.float32([[1,0,dx],[0,1,dy]]), (162,104), borderMode=cv2.BORDER_REFLECT_101)
        noise = rng.normal(0, 7, shifted.shape[:2])
        frames.append(Frame(n, n, np.clip(shifted+noise[...,None], 0, 255).astype(np.uint8), 'plate'))
    box = dict(x=12, y=20, width=136, height=64)
    settings = dict(denoise=0, brightness=1, contrast=0, sharpen=0)
    expected = cv2.resize(clean[20:84,12:148], (544,256), interpolation=cv2.INTER_LANCZOS4)
    _, baseline, single, _ = compare(frames[-1], frames, box, settings, 'single')
    _, _, fused, used = compare(frames[-1], frames, box, settings, 'multi')
    assert used >= 5
    assert cv2.PSNR(expected, fused) > max(cv2.PSNR(expected, baseline), cv2.PSNR(expected, single)) + 1.5