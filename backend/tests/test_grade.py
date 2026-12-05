import cv2
import numpy as np
import pytest

from backend.app.enhance import enhance, finish_grade, restore_native
from backend.app.grade import GRADE_DEFAULTS, _fit_gamut, grade
from backend.app.main import DEFAULTS


def lab(rgb):
    return cv2.cvtColor(rgb.astype(np.float32) / 255, cv2.COLOR_RGB2LAB)


def test_enhanced_lifts_muted_chroma_around_the_entire_color_wheel():
    hsv = np.uint8([[[hue, 76, 172] for hue in range(180)]])
    pixels = cv2.cvtColor(hsv, cv2.COLOR_HSV2RGB)
    copy = pixels.copy()
    graded = grade(pixels, GRADE_DEFAULTS)
    np.testing.assert_array_equal(pixels, copy)
    np.testing.assert_array_equal(graded, grade(copy, GRADE_DEFAULTS))
    src_ab, graded_ab = lab(pixels)[0, :, 1:], lab(graded)[0, :, 1:]
    chroma_gain = np.linalg.norm(graded_ab, axis=-1) / np.maximum(1, np.linalg.norm(src_ab, axis=-1))
    assert chroma_gain.min() > 1.25
    assert np.linalg.norm(graded_ab[0] - graded_ab[-1]) < 5


def test_neutral_ramp_keeps_black_white_and_order():
    gray = np.repeat(np.arange(256, dtype=np.uint8)[None, :, None], 3, axis=2)
    graded = grade(gray, GRADE_DEFAULTS)[0].astype(int)
    np.testing.assert_array_equal(graded[:, 0], graded[:, 1])
    np.testing.assert_array_equal(graded[:, 1], graded[:, 2])
    assert graded[0, 0] == 0 and graded[-1, 0] == 255
    assert np.min(np.diff(graded[:, 0])) >= 0


def test_gamut_compresses_chroma_without_rotating_hue():
    values = np.float32([[[.55, .43, .19], [.68, -.42, .21], [.5, -.15, -.58], [.74, .02, -.01]]])
    original = values.copy()
    rgb = _fit_gamut(values)
    assert rgb.min() >= -1e-6 and rgb.max() <= 1 + 1e-6
    np.testing.assert_array_equal(values[..., 0], original[..., 0])
    np.testing.assert_array_equal(values[0, -1], original[0, -1])
    np.testing.assert_allclose(values[..., 1] * original[..., 2], values[..., 2] * original[..., 1], atol=1e-6)
    assert np.all(np.linalg.norm(values[0, :3, 1:], axis=-1) < np.linalg.norm(original[0, :3, 1:], axis=-1))


@pytest.mark.parametrize('height,width,scale', [(1, 1, 1), (8, 1, 4), (64, 48, 2), (96, 160, 4)])
def test_geometry_and_range(height, width, scale):
    pixels = np.random.default_rng(7).integers(0, 256, (height, width, 3), dtype=np.uint8)
    result = finish_grade(pixels, DEFAULTS, scale)
    assert result.shape == pixels.shape and result.dtype == np.uint8


def test_texture_does_not_add_a_rim_to_hard_edges():
    image = np.full((48, 96, 3), 24, dtype=np.uint8)
    image[:, 48:] = 224
    graded = finish_grade(image, dict(DEFAULTS, contrast=0), 2)
    assert np.max(np.ptp(graded[:, :48].astype(int), axis=(0, 1))) <= 2
    assert np.max(np.ptp(graded[:, 48:].astype(int), axis=(0, 1))) <= 2


@pytest.mark.parametrize('key', list(GRADE_DEFAULTS))
def test_each_adjustment_changes_pixels(key):
    rng = np.random.default_rng(27)
    rgb = rng.integers(16, 240, (96, 144, 3), dtype=np.uint8)
    result = enhance(rgb, DEFAULTS)
    adjusted = enhance(rgb, {**DEFAULTS, key: 2 if key == 'exposure' else 100})
    assert not np.array_equal(result, adjusted), key


def test_strong_denoise_reduces_noise_without_trailing_or_wiping_detail():
    clean = np.full((96, 160, 3), 50, np.uint8)
    clean[:, 80:] = 180
    noise = np.random.default_rng(12).normal(0, 7, clean.shape)
    noisy = np.clip(np.rint(clean + noise), 0, 255).astype(np.uint8)
    restored = restore_native(noisy, DEFAULTS)
    ycc = lambda rgb: cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
    noise_before = ycc(noisy)[:, :72].std(axis=(0, 1))
    noise_after = ycc(restored)[:, :72].std(axis=(0, 1))
    assert (noise_after < .7 * noise_before).all()
    assert restored[:, 80].mean() - restored[:, 79].mean() > 118
    previous = clean.copy()
    previous[20:40, 12:34] = 62
    current = clean.copy()
    current[20:40, 52:74] = 62
    a = restore_native(current, DEFAULTS, previous)
    b = restore_native(current, DEFAULTS)
    np.testing.assert_array_equal(a[20:40, 12:34], b[20:40, 12:34])
    np.testing.assert_array_equal(a[20:40, 52:74], b[20:40, 52:74])


def test_umat_pipeline_tracks_cpu_on_color_chart():
    swatches = np.uint8([[[h, 130, 160] for h in range(0, 180, 5)]])
    chart = cv2.resize(cv2.cvtColor(swatches, cv2.COLOR_HSV2RGB), (576, 128), interpolation=cv2.INTER_NEAREST)
    base = enhance(chart, DEFAULTS)
    accelerated = enhance(chart, DEFAULTS, accelerated=True)
    difference = np.abs(base.astype(np.int16) - accelerated)
    assert difference.mean() < 3 and np.quantile(difference, .95) < 12