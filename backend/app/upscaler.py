"""Native-resolution ROI restoration. Enlargement interpolates; it adds no detail."""
from dataclasses import dataclass
from typing import Literal

import cv2
import numpy as np

from .enhance import _max_channel, enhance, restore_ai_input


_MAX_CROP = 320
_MAX_AGE_MS = 500
_MARGIN = 12
_BLOCK = 8


@dataclass(frozen=True, slots=True)
class DetailComparison:
    raw: np.ndarray
    baseline: np.ndarray
    enhanced: np.ndarray
    frames_used: int
    ai_input: np.ndarray
    method: Literal['single-frame', 'multi-frame-denoise']
    coverage: float


def _inspection(frame):
    inspection = getattr(frame, 'inspection', None)
    return frame.pixels if inspection is None else inspection


def _neighbors(frame, neighbors, shape):
    """Use each recent, earlier observation at most once, newest first."""
    epoch = getattr(frame, 'temporal_epoch', 0)
    seen = set()
    for other in sorted(neighbors, key=lambda other: other.number, reverse=True):
        if (other.generation != frame.generation or getattr(other, 'temporal_epoch', 0) != epoch
                or not 0 < frame.number - other.number < 8
                or not 0 < frame.captured_at - other.captured_at <= _MAX_AGE_MS
                or other.number in seen):
            continue
        pixels = _inspection(other)
        if pixels.shape == shape:
            seen.add(other.number)
            yield pixels


def _block_veto(reference, aligned, observed):
    """A conflicting observation vetoes temporal blending for the whole block."""
    # A native-resolution residual checks thin, high-contrast details, while a
    # signed, low-passed residual detects coherent changes hidden below noise.
    delta = cv2.subtract(reference, aligned, dtype=cv2.CV_16S)
    delta[~observed] = 0
    coherent_delta = cv2.GaussianBlur(delta, (5, 5), 1)
    conflict = (_max_channel(np.abs(delta)) > 48) | (_max_channel(np.abs(coherent_delta)) > 12)
    # Protect adjacent pixels too, including either side of a block boundary.
    conflict = cv2.dilate((conflict & observed).astype(np.uint8), None).astype(bool)
    h, w = conflict.shape
    tiles = np.pad(conflict, ((0, -h % _BLOCK), (0, -w % _BLOCK)))
    veto = tiles.reshape(tiles.shape[0] // _BLOCK, _BLOCK, tiles.shape[1] // _BLOCK, _BLOCK).any(axis=(1, 3))
    return veto.repeat(_BLOCK, axis=0).repeat(_BLOCK, axis=1)[:h, :w]


def _fuse(frame, neighbors, inspection, crop, raw, x, y, width, height):
    h, w = inspection.shape[:2]
    a, b = max(0, x - _MARGIN), max(0, y - _MARGIN)
    c, d = min(w, x + width + _MARGIN), min(h, y + height + _MARGIN)
    ref_patch = inspection[b:d, a:c]
    ref_gray = cv2.cvtColor(ref_patch, cv2.COLOR_RGB2GRAY)
    # A genuinely flat patch has no translation to estimate reliably. Try
    # unshifted samples only, with the same local veto as registered samples.
    flat = cv2.meanStdDev(cv2.GaussianBlur(ref_gray, (5, 5), 1.2))[1][0, 0] < 3
    left, top = x - a, y - b
    xs = np.arange(left, left + width)
    ys = np.arange(top, top + height)
    sums = raw.astype(np.uint16) * 2  # The selected frame has double weight.
    counts = np.zeros(raw.shape[:2], dtype=np.uint8)
    veto = np.zeros(raw.shape[:2], dtype=bool)
    masks = []
    for pixels in _neighbors(frame, neighbors, inspection.shape):
        candidate = pixels[b:d, a:c]
        if flat:
            aligned = pixels[crop]
            observed = np.ones(raw.shape[:2], dtype=bool)
        else:
            gray = cv2.cvtColor(candidate, cv2.COLOR_RGB2GRAY)
            try:
                score, warp = cv2.findTransformECC(
                    ref_gray, gray, np.eye(2, 3, dtype=np.float32), cv2.MOTION_TRANSLATION,
                    (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 25, .001), None, 5,
                )
            except cv2.error:
                continue
            dx, dy = warp[:, 2]
            if not np.isfinite([score, dx, dy]).all() or score < .88 or max(abs(dx), abs(dy)) > 8:
                continue
            # Keep only samples with a real interpolation footprint. Missing
            # support at the patch or image border is not an observation.
            observed = ((0 <= xs + dx) & (xs + dx <= c - a - 1))[None, :]
            observed = observed & ((0 <= ys + dy) & (ys + dy <= d - b - 1))[:, None]
            warp[:, 2] += (left, top)
            aligned = cv2.warpAffine(candidate, warp, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
        veto |= _block_veto(raw, aligned, observed)
        sums += aligned * observed[..., None]
        counts += observed
        masks.append(observed)

    # Veto from any aligned observation protects the selected block even if
    # other neighbors matched it. No temporal averaging with any of them.
    accepted = (counts > 0) & ~veto
    if not accepted.any():
        return raw, 1, 0.
    used = 1 + sum(int(np.any(mask & accepted)) for mask in masks)
    divisor = counts[..., None] + 2
    fused = np.where(accepted[..., None], (sums + divisor // 2) // divisor, raw).astype(np.uint8)
    return fused, used, float(accepted.mean())


def compare_detail(frame, neighbors, box, filters, mode: Literal['single', 'multi'], scale: int = 4) -> DetailComparison:
    """Compare the exact selected native crop with its CPU restoration.

    Coverage is the fraction of native ROI pixels where an older observation
    contributed. ``frames_used`` includes the selected frame in every mode.
    """
    if type(scale) is not int or scale not in (1, 2, 3, 4):
        raise ValueError('Unsupported zoom scale.')
    if mode not in ('single', 'multi'):
        raise ValueError('Unsupported detail mode.')
    inspection = _inspection(frame)
    h, w = inspection.shape[:2]
    x = max(0, min(w - 1, int(box['x'])))
    y = max(0, min(h - 1, int(box['y'])))
    width = max(1, min(_MAX_CROP, w - x, int(box['width'])))
    height = max(1, min(_MAX_CROP, h - y, int(box['height'])))
    crop = np.s_[y:y + height, x:x + width]
    raw = inspection[crop].copy()
    size = width * scale, height * scale
    restored, used, coverage = raw, 1, 0.
    if mode == 'multi' and min(width, height) >= 12:
        restored, used, coverage = _fuse(frame, neighbors, inspection, crop, raw, x, y, width, height)
    enhanced = enhance(restored, filters)
    return DetailComparison(
        raw=raw,
        baseline=raw.copy() if scale == 1 else cv2.resize(raw, size, interpolation=cv2.INTER_CUBIC),
        enhanced=enhanced.copy() if scale == 1 else cv2.resize(enhanced, size, interpolation=cv2.INTER_LANCZOS4),
        frames_used=used,
        ai_input=restore_ai_input(restored, filters).copy(),
        method='multi-frame-denoise' if used > 1 else 'single-frame',
        coverage=coverage,
    )


def compare(frame, neighbors, box, filters, mode, scale=4):
    """Legacy four-item comparison tuple."""
    result = compare_detail(frame, neighbors, box, filters, 'single' if mode == 'single' else 'multi', scale)
    return result.raw, result.baseline, result.enhanced, result.frames_used