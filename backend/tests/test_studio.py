import cv2
import numpy as np
import pytest

from backend.app.studio import _fit_gamut, studio_look


def lab(rgb):
    return cv2.cvtColor(rgb.astype(np.float32) / 255, cv2.COLOR_RGB2LAB)


def test_studio_lifts_muted_color_without_turning_neutrals_or_skin_orange():
    # Muted blue, green, red, light and deep skin-like swatches, white.
    pixels = np.array([[(90, 130, 170), (75, 132, 103), (154, 101, 112),
                        (194, 136, 111), (116, 74, 53), (235, 235, 235)]], dtype=np.uint8)
    copy = pixels.copy()
    graded = studio_look(pixels, 1)
    np.testing.assert_array_equal(pixels, copy)
    np.testing.assert_array_equal(graded, studio_look(copy, 1))
    src_ab, graded_ab = lab(pixels)[0, :, 1:], lab(graded)[0, :, 1:]
    chroma_gain = np.linalg.norm(graded_ab, axis=-1) / np.maximum(1, np.linalg.norm(src_ab, axis=-1))
    assert min(chroma_gain[:3]) > 1.23
    assert max(chroma_gain[3:5]) < 1.27
    assert np.linalg.norm(graded_ab[-1]) < .1


def test_neutral_ramp_keeps_black_white_and_order():
    gray = np.repeat(np.arange(256, dtype=np.uint8)[None, :, None], 3, axis=2)
    graded = studio_look(gray, 1)[0].astype(int)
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
    result = studio_look(pixels, scale)
    assert result.shape == pixels.shape and result.dtype == np.uint8


def test_texture_does_not_add_a_rim_to_hard_edges():
    image = np.full((48, 96, 3), 24, dtype=np.uint8)
    image[:, 48:] = 224
    graded = studio_look(image, 2)
    assert np.max(np.ptp(graded[:, :48].astype(int), axis=(0, 1))) <= 2
    assert np.max(np.ptp(graded[:, 48:].astype(int), axis=(0, 1))) <= 2