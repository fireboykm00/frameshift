from dataclasses import dataclass
import json
import os
from pathlib import Path
from threading import Thread
from time import monotonic, sleep

import cv2
import numpy as np
import pytest

from backend.app.capture import Capture, Frame
from backend.app.enhance import clahe_lightness, enhance, exposure_lut, gamma_lut
from backend.app.upscaler import compare, compare_detail


PRESETS = json.loads((Path(__file__).resolve().parents[1] / 'app/presets.json').read_text(encoding='utf-8'))
NEUTRAL = dict(denoise=0, brightness=1, contrast=0, sharpen=0, autoWB=False)


def test_exposure_shoulder_is_monotonic_and_limits_highlight_lift():
    for gamma in (0.5, 1.0, 1.1, 1.45, 2.2):
        table = exposure_lut(gamma).astype(int)
        assert table[0] == 0 and table[-1] == 255 and np.all(np.diff(table) >= 0)
    strong = exposure_lut(2.2)
    assert strong[32] > 80 and strong[240] < gamma_lut(2.2)[240]


def test_live_denoise_does_not_reintroduce_a_dim_moving_patch():
    previous = np.full((72, 112, 3), 40, np.uint8)
    current = previous.copy()
    previous[20:40, 12:34] = 52
    current[20:40, 66:88] = 52
    settings = dict(NEUTRAL, denoise=.35)
    temporal = enhance(current, settings, previous)
    spatial = enhance(current, settings)
    np.testing.assert_array_equal(temporal[20:40, 12:34], spatial[20:40, 12:34])
    np.testing.assert_array_equal(temporal[20:40, 66:88], spatial[20:40, 66:88])


@dataclass(frozen=True)
class InspectionFrame:
    """Exercise the Frame protocol; preview pixels are deliberately unrelated."""
    number: int
    captured_at: int
    inspection: np.ndarray
    temporal_epoch: int = 3
    generation: str = 'same'

    @property
    def pixels(self):
        return np.zeros((12, 8, 3), dtype=np.uint8)


def test_cached_gamma_full_hd_budget():
    # Always check repeatability and report timings. Only gate machine speed
    # when requested: FRAMESHIFT_STRICT_PERF=1 python -m pytest -s ...
    original_threads = cv2.getNumThreads()
    try:
        cv2.setNumThreads(2)
        frame = np.arange(1080 * 1920 * 3, dtype=np.uint8).reshape(1080, 1920, 3)
        table = gamma_lut(1.5)
        expected_table = np.rint(255 * (np.arange(256) / 255) ** (1 / 1.5)).astype(np.uint8)
        assert gamma_lut(1.5) is table
        np.testing.assert_array_equal(table, expected_table)
        np.testing.assert_array_equal(cv2.LUT(frame, table), expected_table[frame])
        times = []
        for _ in range(16):
            start = monotonic()
            cv2.LUT(frame, table)
            times.append(monotonic() - start)
        median_ms = 1000 * np.median(times)
        print(f'1080p cached gamma LUT (2 OpenCV threads, n=16): median {median_ms:.3f} ms')
        if os.environ.get('FRAMESHIFT_STRICT_PERF') == '1':
            assert median_ms < 2
    finally:
        cv2.setNumThreads(original_threads)


def test_clahe_preserves_lab_chroma():
    original = np.empty((128, 128, 3), dtype=np.uint8)
    original[..., 0] = np.linspace(90, 150, 128, dtype=np.uint8)
    original[..., 1:] = [131, 124]
    rgb = cv2.cvtColor(original, cv2.COLOR_LAB2RGB)
    before = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(int)
    after = cv2.cvtColor(clahe_lightness(rgb, 2), cv2.COLOR_RGB2LAB).astype(int)
    assert np.mean(abs(after[..., 0] - before[..., 0])) > 2
    assert np.max(abs(after[..., 1:] - before[..., 1:])) <= 3


def test_natural_defaults_and_letterboxed_preview():
    rng = np.random.default_rng(42)
    roi = rng.integers(16, 192, (40, 65, 3), dtype=np.uint8)
    roi[..., 2] //= 2  # color cast to exercise white balance
    previous = np.roll(roi, 1, axis=1)
    preview = cv2.copyMakeBorder(roi, 11, 9, 13, 7, cv2.BORDER_CONSTANT)
    history = cv2.copyMakeBorder(previous, 11, 9, 13, 7, cv2.BORDER_CONSTANT)
    assert np.array_equal(enhance(roi, {}), enhance(roi, PRESETS['natural']))
    settings = dict(PRESETS['low-light'], autoWB=True)
    result = enhance(preview, settings, history, content_rect=(13, 11, 65, 40))
    expected = preview.copy()
    expected[11:51, 13:78] = enhance(roi, settings, previous)
    np.testing.assert_array_equal(result, expected)


def test_unsharp_bounds_halos_and_leaves_small_grain_unchanged():
    clean = np.full((48, 80, 3), 80, np.uint8)
    clean[:, 40:] = 175
    noise = np.random.default_rng(11).integers(-1, 2, (48, 80, 1), dtype=np.int16)
    raw = (clean + noise).astype(np.uint8)
    result = enhance(raw, dict(NEUTRAL, sharpen=1))
    np.testing.assert_array_equal(result[:, :36], raw[:, :36])
    np.testing.assert_array_equal(result[:, 44:], raw[:, 44:])
    assert 2 <= np.abs(result.astype(np.int16) - raw).max() <= 8


def test_spatial_denoise_reduces_grain_without_erasing_a_sharp_edge():
    clean = np.full((64, 96, 3), 45, np.uint8)
    clean[:, 48:] = 175
    noise = np.random.default_rng(10).normal(0, 5, (64, 96, 1))
    raw = np.rint(clean + noise).astype(np.uint8)
    result = enhance(raw, dict(NEUTRAL, denoise=PRESETS['low-light']['denoise']))
    assert cv2.PSNR(clean, result) > cv2.PSNR(clean, raw) + 3
    assert result[:, 48, 0].mean() - result[:, 47, 0].mean() > 120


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
    native = compare_detail(samples[-1], samples, box, settings, 'multi', 1)
    # The 4x display is an interpolation of the exact same native result.
    np.testing.assert_array_equal(fused, cv2.resize(native.enhanced, (360, 256), interpolation=cv2.INTER_LANCZOS4))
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


@pytest.mark.parametrize('scale', [1, 2, 3, 4])
def test_comparison_contract_uses_native_and_preserves_raw(scale):
    native = np.random.default_rng(6).integers(10, 220, (90, 120, 3), dtype=np.uint8)
    native.flags.writeable = False
    frame = InspectionFrame(10, 400, native)
    box = dict(x=63, y=47, width=40, height=26)
    settings = PRESETS['natural']
    detail = compare_detail(frame, [], box, settings, 'single', scale)
    assert detail.method == 'single-frame' and detail.coverage == 0 and detail.frames_used == 1
    np.testing.assert_array_equal(detail.raw, native[47:73, 63:103])
    assert not np.shares_memory(detail.raw, native)
    assert detail.enhanced.shape == detail.baseline.shape == (26 * scale, 40 * scale, 3)
    expected = cv2.resize(detail.raw, (40 * scale, 26 * scale), interpolation=cv2.INTER_CUBIC)
    np.testing.assert_array_equal(detail.baseline, expected)
    if scale == 1:
        np.testing.assert_array_equal(detail.baseline, detail.raw)
    gentle = dict(settings, contrast=0, sharpen=0, brightness=1.05)
    np.testing.assert_array_equal(detail.ai_input, enhance(detail.raw, gentle))
    assert detail.ai_input.shape == detail.raw.shape
    assert not np.shares_memory(detail.ai_input, detail.raw)
    for actual, expected in zip(compare(frame, [], box, settings, 'single', scale),
                                (detail.raw, detail.baseline, detail.enhanced, 1)):
        np.testing.assert_array_equal(actual, expected)


def test_neighborhood_requires_earlier_timestamp_same_epoch_generation_and_shape():
    native = np.full((30, 32, 3), 70, dtype=np.uint8)
    selected = InspectionFrame(10, 900, native)
    bright = native + 8
    candidates = [
        InspectionFrame(9, 866, bright, temporal_epoch=2),
        InspectionFrame(9, 866, bright, generation='other'),
        InspectionFrame(9, 866, bright[:-1]),
        InspectionFrame(9, 399, bright),
        InspectionFrame(9, 900, bright),
        InspectionFrame(9, 901, bright),
        InspectionFrame(10, 880, bright),
        InspectionFrame(11, 880, bright),
        InspectionFrame(2, 850, bright),
    ]
    box = dict(x=0, y=0, width=32, height=30)
    rejected = compare_detail(selected, candidates, box, NEUTRAL, 'multi', 1)
    assert rejected.method == 'single-frame' and rejected.frames_used == 1 and rejected.coverage == 0
    np.testing.assert_array_equal(rejected.enhanced, native)
    valid = InspectionFrame(9, 867, bright)
    accepted = compare_detail(selected, [valid, *candidates, valid], box, NEUTRAL, 'multi', 1)
    assert accepted.method == 'multi-frame-denoise' and accepted.frames_used == 2 and accepted.coverage == 1
    np.testing.assert_array_equal(accepted.enhanced, native + 3)


@pytest.mark.parametrize('change', ['isoluminant stroke', 'subtle coherent patch', 'history-only stroke'])
def test_selected_frame_block_veto_rejects_all_history_in_moving_blocks(change):
    # A seeded, high-SNR background allows ECC to pass despite a local change.
    rng = np.random.default_rng(19)
    texture = cv2.GaussianBlur(rng.integers(8, 232, (96, 128), dtype=np.uint8), (5, 5), .85)
    clean = np.repeat(texture[..., None], 3, axis=2)
    # The crop starts at (16,16); this clean stable tile also borders the glyph.
    clean[32:64, 48:80] = 100
    selected = clean.copy()
    if change == 'subtle coherent patch':
        selected[42:46, 58:62] = 122  # below the hard residual threshold
    else:
        # The stroke is only one pixel wide, and all RGB changes cancel in gray.
        altered = clean if change == 'history-only stroke' else selected
        altered[42:46, 58] = (155, 72, 100)
        np.testing.assert_array_equal(cv2.cvtColor(clean, cv2.COLOR_RGB2GRAY), cv2.cvtColor(selected, cv2.COLOR_RGB2GRAY))
    # One neighbor has a conflict; two agree with the big picture but have
    # measurable noise/bias in the block. None may alter any pixel in it.
    frames = [InspectionFrame(7, 700, clean + 4), InspectionFrame(8, 733, selected + 5),
              InspectionFrame(9, 766, selected + 6)]
    frame = InspectionFrame(10, 800, selected)
    box = dict(x=16, y=16, width=96, height=64)
    result = compare_detail(frame, frames, box, NEUTRAL, 'multi', 1)
    assert result.method == 'multi-frame-denoise' and result.frames_used == 4
    assert .85 < result.coverage < 1
    np.testing.assert_array_equal(result.enhanced[24:32, 40:48], result.raw[24:32, 40:48])
    np.testing.assert_array_equal(result.enhanced[0:16, 0:24], result.raw[0:16, 0:24] + 3)
    # The absence of a conflicting observation allows the same block to blend.
    stable = compare_detail(frame, frames[1:], box, NEUTRAL, 'multi', 1)
    assert stable.coverage == 1
    np.testing.assert_array_equal(stable.enhanced[24:32, 40:48], stable.raw[24:32, 40:48] + 3)


def test_scene_cut_without_temporal_support_matches_single():
    box = dict(x=2, y=5, width=80, height=66)
    rng = np.random.default_rng(9)
    a, b = rng.integers(4, 252, (2, 90, 110, 3), dtype=np.uint8)
    frame = InspectionFrame(5, 100, a)
    neighbor = InspectionFrame(4, 67, b)
    multi = compare_detail(frame, [neighbor], box, PRESETS['natural'], 'multi', 2)
    single = compare_detail(frame, [], box, PRESETS['natural'], 'single', 2)
    assert multi.method == 'single-frame' and multi.frames_used == 1 and multi.coverage == 0
    np.testing.assert_array_equal(multi.enhanced, single.enhanced)
    np.testing.assert_array_equal(multi.ai_input, single.ai_input)


def test_flat_patch_still_vetoes_a_global_change():
    pixels = np.full((26, 30, 3), 40, dtype=np.uint8)
    frame = InspectionFrame(2, 100, pixels)
    neighbor = InspectionFrame(1, 67, pixels + 18)
    box = dict(x=0, y=0, width=30, height=26)
    multi = compare_detail(frame, [neighbor], box, NEUTRAL, 'multi', 1)
    assert multi.method == 'single-frame' and multi.frames_used == 1 and multi.coverage == 0
    np.testing.assert_array_equal(multi.enhanced, pixels)


def test_alignment_does_not_fuse_pixels_outside_observed_border(monkeypatch):
    # Keep ECC independent of the exact OpenCV fit: deliberately return a
    # subpixel warp with 3 missing columns and 2 missing rows at native size.
    warp = np.float32([[1, 0, 2.25], [0, 1, -1.25]])
    monkeypatch.setattr(cv2, 'findTransformECC', lambda *args: (.99, warp.copy()))
    texture = np.tile(np.arange(20, 116, 2, dtype=np.uint8), (32, 1))
    pixels = np.repeat(texture[..., None], 3, axis=2)
    frame = InspectionFrame(2, 100, pixels)
    neighbor = InspectionFrame(1, 67, pixels + 3)
    box = dict(x=0, y=0, width=48, height=32)
    multi = compare_detail(frame, [neighbor], box, NEUTRAL, 'multi', 1)
    assert multi.frames_used == 2 and multi.coverage == (48 - 3) * (32 - 2) / (48 * 32)
    np.testing.assert_array_equal(multi.enhanced[:2], pixels[:2])
    np.testing.assert_array_equal(multi.enhanced[:, -3:], pixels[:, -3:])
    assert np.all(multi.enhanced[2:, :-3] > pixels[2:, :-3])