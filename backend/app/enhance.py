"""RGB restoration; CLAHE changes LAB lightness, not RGB channels."""
from functools import lru_cache
import json
from pathlib import Path
from threading import local

import cv2
import numpy as np

from .grade import GRADE_DEFAULTS, grade

_NATURAL = json.loads(Path(__file__).with_name('presets.json').read_text(encoding='utf-8'))['natural']
_thread = local()


@lru_cache(maxsize=128)
def gamma_lut(gamma):
    table = np.rint(255 * (np.arange(256) / 255) ** (1 / gamma)).astype(np.uint8)
    table.flags.writeable = False
    return table


@lru_cache(maxsize=128)
def exposure_lut(gamma):
    if gamma <= 1:
        return gamma_lut(gamma)
    x = np.arange(256) / 255
    lift = (x ** (1 / gamma) - x) * (1 - x * x)
    return np.rint(255 * (x + lift)).astype(np.uint8)


def _temporal(pixels, previous, strength, strong=False):
    # Keep sign when filtering changes: random noise cancels, a dim moving
    # patch survives. The all-channel peak still catches thin color edges.
    signed = cv2.addWeighted(pixels, 1, previous, -1, 128)
    peak = _max_channel(cv2.absdiff(pixels, previous))
    coherent = _max_channel(cv2.absdiff(cv2.blur(signed, (5, 5)), (128, 128, 128, 0)))
    if strong:
        # Let random differences average, but veto coherent motion and
        # high-contrast changes. A second check protects single-pixel edges.
        signal = cv2.dilate(cv2.max(cv2.subtract(peak, 22), cv2.multiply(coherent, 6)), None)
    else:
        signal = cv2.dilate(cv2.max(peak, cv2.multiply(coherent, 3)), None)
    # A coarse signal-dependent noise floor: trust bright clean pixels less
    # where the residual is clear, and spend the extra tolerance in shadows.
    luma = cv2.cvtColor(pixels, cv2.COLOR_RGB2GRAY)
    tolerance = cv2.addWeighted(luma, -(6 / 255), luma, 0, 16)
    leftover = cv2.subtract(tolerance, signal)
    # Keep only a bounded fraction of the older sample. This integer form
    # avoids full-frame float RGB temporaries and smoothly fades to zero.
    weight = cv2.merge((leftover, leftover, leftover))
    correction = cv2.multiply(cv2.subtract(previous, pixels, dtype=cv2.CV_16S), weight, scale=1/16,
                              dtype=cv2.CV_16S)
    return cv2.addWeighted(pixels, 1, correction, (.58 if strong else .42) * strength, 0, dtype=cv2.CV_8U)


def clahe_lightness(pixels, contrast, tiles=8, *, shape=None):
    h, w = pixels.shape[:2] if shape is None else shape[:2]
    if min(h, w) < 4 or contrast <= 0:
        return pixels
    # Very small CLAHE cells amplify both quantization and noise. OpenCV
    # rounds its histogram counts, so fade in low slider values separately.
    key = (max(1., round(contrast, 1)), min(tiles, max(1, w // 16)), min(tiles, max(1, h // 16)))
    if getattr(_thread, 'clahe_key', None) != key:
        _thread.clahe_key = key
        _thread.clahe = cv2.createCLAHE(clipLimit=key[0], tileGridSize=key[1:])
    light, a, b = cv2.split(cv2.cvtColor(pixels, cv2.COLOR_RGB2LAB))
    adjusted = _thread.clahe.apply(light)
    weight = min(1., contrast) * .75
    # Keep the residual in an unsigned byte centered at 128. Saturation at
    # the byte limits is irrelevant because our useful residual is ±24.
    delta = cv2.addWeighted(adjusted, 1, light, -1, 128)
    cv2.min(cv2.max(delta, 104), 152, dst=delta)
    light = cv2.addWeighted(light, 1, delta, weight, -128 * weight)
    return cv2.cvtColor(cv2.merge((light, a, b)), cv2.COLOR_LAB2RGB)


def _max_channel(rgb):
    a, b, c = cv2.split(rgb)
    return cv2.max(cv2.max(a, b), c)


def enhance(pixels, filters, previous=None, *, content_rect=None, accelerated=False):
    """Restore RGB in filter order, optionally excluding preview letterboxing."""
    if content_rect is not None:
        x, y, w, h = content_rect
        if (x, y, w, h) != (0, 0, pixels.shape[1], pixels.shape[0]):
            region = np.s_[y:y + h, x:x + w]
            history = previous[region] if previous is not None and previous.shape == pixels.shape else None
            output = pixels.copy()
            output[region] = _enhance(pixels[region], filters, history, accelerated)
            return output
    return _enhance(pixels, filters, previous, accelerated)


def _enhance(pixels, filters, previous, accelerated):
    if 'exposure' in filters:
        if accelerated:
            history = cv2.UMat(previous) if previous is not None and previous.shape == pixels.shape else None
            restored = restore_native(cv2.UMat(pixels), filters, history, shape=pixels.shape)
            return finish_grade(restored, filters, shape=pixels.shape).get()
        return finish_grade(restore_native(pixels, filters, previous), filters)
    denoise = filters.get('denoise', _NATURAL['denoise'])
    view = pixels
    if denoise > 0:
        if previous is not None and previous.shape == pixels.shape:
            view = _temporal(pixels, previous, denoise)
        if min(view.shape[:2]) >= 3:
            # Restore at the resolution observed by the camera. Never denoise
            # an interpolated image as if its new pixels were observations.
            smooth = cv2.bilateralFilter(view, 3 if denoise <= .5 else 5, 18 + 16 * denoise, 1.4)
            weight = min(.8, denoise)
            view = cv2.addWeighted(view, 1 - weight, smooth, weight, 0)
    gamma = round(filters.get('brightness', _NATURAL['brightness']), 2)
    if gamma != 1:
        view = cv2.LUT(view, exposure_lut(gamma))
    if filters.get('autoWB', _NATURAL['autoWB']):
        channels = np.array(cv2.mean(view)[:3])
        gain = np.clip(channels.mean() / np.maximum(1, channels), .8, 1.25)
        table = np.rint(np.clip(np.arange(256)[:, None] * gain, 0, 255)).astype(np.uint8).reshape(1, 256, 3)
        view = cv2.LUT(view, table)
    view = clahe_lightness(view, filters.get('contrast', _NATURAL['contrast']))
    amount = .6 * filters.get('sharpen', _NATURAL['sharpen'])
    if amount > 0 and min(view.shape[:2]) >= 3:
        gray = cv2.cvtColor(view, cv2.COLOR_RGB2GRAY)
        blurred = cv2.GaussianBlur(gray, (5, 5), .85)
        # Noise-floor threshold and bounded luminance-only correction avoid
        # sharpening grain, amplifying color fringes, or drawing strong halos.
        centered = cv2.addWeighted(gray, 1, blurred, -1, 128)
        detail = cv2.LUT(centered, _detail_lut(2 + round(4 * denoise)))
        view = cv2.addWeighted(view, 1, cv2.merge((detail, detail, detail)), amount, -128 * amount)
    return view


def restore_native(pixels, filters, previous=None, *, shape=None):
    """Denoise sampled pixels before any interpolation or creative color."""
    strength = filters['denoise']
    chroma_strength = filters.get('colorDenoise', GRADE_DEFAULTS['colorDenoise']) / 100
    if min((pixels.shape if shape is None else shape)[:2]) < 3 or not (strength or chroma_strength):
        return pixels
    if strength and previous is not None and (shape is not None or previous.shape == pixels.shape):
        pixels = _temporal(pixels, previous, strength, strong=True)
    luma, cr, cb = cv2.split(cv2.cvtColor(pixels, cv2.COLOR_RGB2YCrCb))
    if strength:
        smooth = cv2.bilateralFilter(luma, 5, 7 + 21 * strength, 1.5)
        luma = cv2.addWeighted(luma, 1 - strength, smooth, strength, 0)
    if chroma_strength:
        # Per-component bilateral filtering removes color speckle without
        # treating an isoluminant color boundary as a flat luminance patch.
        def clean(channel):
            smooth = cv2.bilateralFilter(channel, 5, 11 + 24 * chroma_strength, 1.8)
            return cv2.addWeighted(channel, 1 - chroma_strength, smooth, chroma_strength, 0)
        cr, cb = clean(cr), clean(cb)
    return cv2.cvtColor(cv2.merge((luma, cr, cb)), cv2.COLOR_YCrCb2RGB)


def finish_grade(view, filters, scale=1, *, shape=None):
    """Apply the shared display recipe to restored or AI-upscaled pixels."""
    # Keep the legacy gamma/WB/CLAHE API working without exposing a second
    # set of controls in the workspace.
    gamma = round(filters.get('brightness', 1), 2)
    if gamma != 1:
        view = cv2.LUT(view, exposure_lut(gamma))
    if filters.get('autoWB', False):
        channels = np.array(cv2.mean(view)[:3])
        gain = np.clip(channels.mean() / np.maximum(1, channels), .8, 1.25)
        table = np.rint(np.clip(np.arange(256)[:, None] * gain, 0, 255)).astype(np.uint8).reshape(1, 256, 3)
        view = cv2.LUT(view, table)
    view = grade(view, filters)
    view = clahe_lightness(view, filters.get('contrast', .32), shape=shape)
    if min((view.shape if shape is None else shape)[:2]) < 3:
        return view

    texture = filters.get('texture', GRADE_DEFAULTS['texture']) / 100
    clarity = filters.get('clarity', GRADE_DEFAULTS['clarity']) / 100
    sharpen = filters.get('sharpening', GRADE_DEFAULTS['sharpening']) / 100 + filters.get('sharpen', 0)
    if not (texture or clarity or sharpen):
        return view
    gray = cv2.cvtColor(view, cv2.COLOR_RGB2GRAY)
    delta = None
    for sigma, amount, threshold, limit in ((.75, texture * .7, 1, 10), (2.1, clarity * .85, 2, 14),
                                             (.9, sharpen * .55, 2 + round(4 * filters['denoise']), 12)):
        if not amount:
            continue
        sigma *= scale
        size = 2 * int(np.ceil(2 * sigma)) + 1
        blur = cv2.GaussianBlur(gray, (size, size), sigma)
        residual = cv2.addWeighted(gray, 1, blur, -1, 128)
        layer = cv2.LUT(residual, _effect_lut(amount, threshold, limit))
        delta = layer if delta is None else cv2.addWeighted(delta, 1, layer, 1, -128)
    return cv2.addWeighted(view, 1, cv2.merge((delta, delta, delta)), 1, -128)


@lru_cache(maxsize=128)
def _effect_lut(amount, threshold, limit):
    d = np.arange(256) - 128
    residual = d - np.clip(d, -threshold, threshold)
    # Fade hard edges rather than adding bright/dark outlines.
    fade = np.clip((42 - np.abs(d)) / 20, 0, 1)
    return np.rint(128 + amount * np.clip(residual, -limit, limit) * fade).astype(np.uint8)


@lru_cache(maxsize=8)
def _detail_lut(noise_floor):
    residual = np.arange(256) - 128
    detail = residual - np.clip(residual, -noise_floor, noise_floor)
    return (128 + np.clip(detail, -12, 12)).astype(np.uint8)


def restore_ai_input(pixels, filters):
    """Native input for the optional model: no CLAHE or presharpening."""
    if 'exposure' in filters:
        return restore_native(pixels, dict(filters, denoise=.5 * filters['denoise'],
                                           colorDenoise=.45 * filters.get('colorDenoise', 75)))
    gamma = filters.get('brightness', _NATURAL['brightness'])
    return enhance(pixels, dict(filters, contrast=0, sharpen=0, brightness=1 + .5 * (gamma - 1)))