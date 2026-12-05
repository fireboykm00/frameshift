"""CPU geometry regressions for the pinned model installed by ``sh setup-ai.sh``.

Run with uv and both specs/requirements.txt and specs/requirements-ai.txt.
Set FRAMESHIFT_TEST_ONNX to require inference instead of allowing skips.
"""
from hashlib import sha256
import os
from pathlib import Path

import cv2
import numpy as np
import pytest

from backend.app.upscaler_onnx import _tiles, model_info, upscale


PINNED_SHA = 'bea98dff749104082449888501454b85a05ace135c89249599caec7ef2dace23'
DEFAULT_MODEL = Path(__file__).resolve().parents[2] / 'models/realesr-general-x4v3.onnx'


@pytest.fixture(scope='module')
def realesrgan():
    explicit_path = os.getenv('FRAMESHIFT_TEST_ONNX')
    path = Path(explicit_path) if explicit_path else DEFAULT_MODEL
    if not explicit_path:
        if not path.is_file():
            pytest.skip('Run sh setup-ai.sh to install the pinned model.')
        pytest.importorskip('onnxruntime')
    # Fail rather than silently skipping if the caller explicitly opts in.
    assert sha256(path.read_bytes()).hexdigest() == PINNED_SHA
    return path


@pytest.mark.parametrize('pixels,scale', [
    (np.zeros((3, 9), np.uint8), 2),
    (np.zeros((3, 9, 3), np.float32), 2),
    (np.zeros((0, 9, 3), np.uint8), 2),
    (np.zeros((321, 2, 3), np.uint8), 2),
    (np.zeros((3, 9, 3), np.uint8), True),
    (np.zeros((3, 9, 3), np.uint8), 5),
])
def test_rejects_invalid_crops_before_loading_model(pixels, scale):
    with pytest.raises(ValueError):
        upscale(pixels, 'not-installed.onnx', scale)


def test_tiles_cover_without_gaps_and_keep_interior_context():
    tiles = list(_tiles(271, 128, 0, 0))
    cursor = 0
    for lo, hi, start, end, trim in tiles:
        assert lo == cursor and lo < hi
        assert end - start == 128
        assert start + trim == lo
        assert lo == 0 or lo - start >= 16
        assert hi == 271 or end - hi >= 16
        cursor = hi
    assert cursor == 271


@pytest.mark.parametrize('h,w,scale', [(21, 45, 4), (61, 263, 3), (137, 271, 2), (143, 51, 1)])
def test_realesrgan_keeps_off_center_rgb_landmarks(realesrgan, h, w, scale):
    # Asymmetric, thin features make stretch or mis-trimming visible. Larger
    # cases place markers across internal tile boundaries on both axes.
    pixels = np.full((h, w, 3), [22, 33, 47], np.uint8)
    pixels[:, 3:9, 0] = 223
    pixels[:, w-16:w-9, 1] = 205
    pixels[h-9:h-4, :, 2] = 181
    if w > 240:
        pixels[:, 108:116, 0] = 223
        pixels[:, 202:211, 1] = 205
    if h > 130:
        pixels[108:116, :, 2] = 181

    output = upscale(pixels, realesrgan, scale)
    assert output.shape == (h * scale, w * scale, 3)
    assert output.dtype == np.uint8
    for channel, axis in enumerate((0, 0, 1)):
        actual = output[:, :, channel].mean(axis=axis) > 120
        expected = pixels[:, :, channel].mean(axis=axis) > 120
        np.testing.assert_allclose(np.flatnonzero(np.diff(np.r_[False, actual, False])),
                                   np.flatnonzero(np.diff(np.r_[False, expected, False])) * scale, atol=1)
    assert model_info(str(realesrgan)) == {'name': realesrgan.name, 'sha256': PINNED_SHA}


def test_realesrgan_matches_manually_padded_native_crop(realesrgan, tmp_path):
    # Compare with direct CPU inference on an explicitly padded rectangle,
    # not with native inference on a geometrically distorted 128x128 resize.
    import onnxruntime as ort

    model = tmp_path / 'copied-model.onnx'
    model.write_bytes(realesrgan.read_bytes())
    info = {'name': model.name, 'sha256': PINNED_SHA}
    assert model_info(model) == info  # Also supported before the first upscale.
    h, w = 21, 45
    pixels = np.random.default_rng(7).integers(0, 256, (h, w, 3), dtype=np.uint8)
    top, left = (128 - h) // 2, (128 - w) // 2
    tile = cv2.copyMakeBorder(pixels, top, 128 - h - top, left, 128 - w - left, cv2.BORDER_REFLECT_101)
    tensor = tile.transpose(2, 0, 1)[None].astype(np.float32) / 255
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    net = ort.InferenceSession(str(model), sess_options=options, providers=['CPUExecutionProvider'])
    result = net.run(['upscaled_image'], {'image': tensor})[0][0].transpose(1, 2, 0)
    expected = np.rint(np.clip(result[top * 4:(top + h) * 4, left * 4:(left + w) * 4], 0, 1) * 255)
    output = upscale(pixels, model, 4)
    np.testing.assert_allclose(output, expected, atol=1)
    assert model_info(model) == info


def test_realesrgan_accepts_single_pixel(realesrgan):
    pixel = np.array([[[21, 196, 201]]], np.uint8)
    output = upscale(pixel, realesrgan, 4)
    assert output.shape == (4, 4, 3)
    np.testing.assert_allclose(output.mean(axis=(0, 1)), pixel[0, 0], atol=12)
