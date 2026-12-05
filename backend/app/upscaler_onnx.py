"""Optional CPU upscaling of RGB crops with standalone float32 NCHW models."""
from functools import lru_cache
from hashlib import sha256
from pathlib import Path

import cv2
import numpy as np


MAX_CROP = 320
MAX_TILE = 512
DYNAMIC_TILE = 128
HALO = 16  # Context in source pixels; discarded from interior tile edges.


@lru_cache(maxsize=1)
def _load_model(path, version):
    import onnxruntime as ort

    # Load and hash the same bytes so the reported digest identifies the model
    # in the session, even if the file is replaced during loading.
    data = path.read_bytes()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    net = ort.InferenceSession(data, sess_options=options, providers=['CPUExecutionProvider'])
    return net, sha256(data).hexdigest()


def _model(path):
    stat = path.stat()
    version = stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    return _load_model(path, version)


def model_info(model):
    """Return the filename and SHA-256 of the ONNX bytes used for inference."""
    path = Path(model).absolute()
    _, digest = _model(path)
    return {'name': path.name, 'sha256': digest}


def _tensor_io(net):
    inputs, outputs = net.get_inputs(), net.get_outputs()
    if len(inputs) != 1 or len(outputs) != 1:
        raise ValueError('Expected one model input and one output.')
    for spec in (inputs[0], outputs[0]):
        if spec.type != 'tensor(float)' or len(spec.shape) != 4 or any(
            isinstance(dim, int) and dim != size for dim, size in zip(spec.shape[:2], (1, 3))
        ):
            raise ValueError('Expected float32 RGB NCHW tensors with batch size 1.')
    return inputs[0], outputs[0]


def _tiles(length, window, before, after):
    """Yield crop start/end, input start/end and the trim offset for one axis."""
    if length <= window:
        yield 0, length, 0, length + before + after, before
        return
    halo = min(HALO, (window - 1) // 4)
    start = 0
    while start < length:
        lo = min(max(0, start - halo), length - window)
        hi = lo + window
        stop = length if hi == length else hi - halo
        yield start, stop, lo, hi, start - lo
        start = stop


def _infer(pixels, net, scale):
    spec, output_spec = _tensor_io(net)
    h, w = pixels.shape[:2]
    fixed_h, fixed_w = (dim if isinstance(dim, int) else None for dim in spec.shape[2:])
    if any(dim is not None and not 1 <= dim <= MAX_TILE for dim in (fixed_h, fixed_w)):
        raise ValueError('Unsupported model input size.')

    # Small fixed-shape inputs are padded, never resized. Dynamic dimensions
    # use the original extent when small and bounded windows when large.
    dh, dw = max(0, (fixed_h or h) - h), max(0, (fixed_w or w) - w)
    top, left = dh // 2, dw // 2
    padded = pixels
    if dh or dw:
        padded = cv2.copyMakeBorder(pixels, top, dh - top, left, dw - left, cv2.BORDER_REFLECT_101)
    columns = tuple(_tiles(w, fixed_w or DYNAMIC_TILE, left, dw - left))
    native, stitched = None, None
    for y0, y1, iy0, iy1, trim_y in _tiles(h, fixed_h or DYNAMIC_TILE, top, dh - top):
        for x0, x1, ix0, ix1, trim_x in columns:
            tile = padded[iy0:iy1, ix0:ix1]
            th, tw = tile.shape[:2]
            tensor = np.ascontiguousarray(tile.transpose(2, 0, 1)[None], dtype=np.float32)
            tensor /= 255.0
            result, = net.run([output_spec.name], {spec.name: tensor})
            if result.ndim != 4 or result.shape[:2] != (1, 3):
                raise ValueError('Unexpected model output shape.')
            oh, ow = result.shape[2:]
            factor = oh // th
            if not 1 <= factor <= 4 or (oh, ow) != (th * factor, tw * factor):
                raise ValueError('Expected uniform integer model scaling, at most 4x.')
            if native is None:
                native = factor
                stitched = np.empty((h * native, w * native, 3), dtype=np.uint8)
            if factor != native or not np.isfinite(result).all():
                raise ValueError('Unexpected model output values or inconsistent scaling.')

            rows = slice(trim_y * native, (trim_y + y1 - y0) * native)
            cols = slice(trim_x * native, (trim_x + x1 - x0) * native)
            patch = result[0, :, rows, cols].transpose(1, 2, 0)
            stitched[y0 * native:y1 * native, x0 * native:x1 * native] = np.rint(np.clip(patch, 0, 1) * 255)

    if scale != native:
        method = cv2.INTER_AREA if scale < native else cv2.INTER_CUBIC
        return cv2.resize(stitched, (w * scale, h * scale), interpolation=method)
    return stitched


def upscale_with_info(pixels, model, scale):
    """Upscale a uint8 RGB crop, reporting the exact model used for that result."""
    if (not isinstance(pixels, np.ndarray) or pixels.dtype != np.uint8
            or pixels.ndim != 3 or pixels.shape[2] != 3
            or not all(1 <= dim <= MAX_CROP for dim in pixels.shape[:2])):
        raise ValueError('Expected a nonempty uint8 RGB crop of at most 320x320.')
    if isinstance(scale, (bool, np.bool_)) or not isinstance(scale, (int, np.integer)) or not 1 <= scale <= 4:
        raise ValueError('Expected an integer scale between 1 and 4.')
    try:
        path = Path(model).absolute()
        net, digest = _model(path)
        return _infer(pixels, net, int(scale)), {'name': path.name, 'sha256': digest}
    except Exception as error:
        raise RuntimeError('Optional ONNX model failed.') from error


def upscale(pixels, model, scale):
    """Upscale a nonempty uint8 RGB crop (up to 320×320) by 1–4×."""
    return upscale_with_info(pixels, model, scale)[0]
