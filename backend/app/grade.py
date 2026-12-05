"""Oklab creative grading and cached trilinear display transform."""
from functools import lru_cache
import json
from pathlib import Path
from threading import local

import cv2
import numpy as np

SCHEMA = json.loads(Path(__file__).with_name('grade-controls.json').read_text(encoding='utf-8'))
_CONTROLS = {k: v for group, items in SCHEMA.items() if group != 'mixer' for k, v in items.items() if k != 'denoise'}
_BANDS = tuple(SCHEMA['mixer'])
_SUFFIXES = ('Hue', 'Saturation', 'Luminance')
_MIXER = {band.lower() + suffix: (0 if suffix != 'Saturation' else SCHEMA['mixer'][band][1])
          for suffix in _SUFFIXES for band in _BANDS}
GRADE_DEFAULTS = {**{k: v[4] for k, v in _CONTROLS.items()}, **_MIXER}
GRADE_RANGES = {**{k: tuple(v[1:3]) for k, v in _CONTROLS.items()}, **dict.fromkeys(_MIXER, (-100, 100))}
DEFAULT_DENOISE = SCHEMA['main']['denoise'][4] / 100

_CUBE = 33
_AXIS = np.linspace(0, 1, _CUBE, dtype=np.float32)
# Stack 33 blue slices vertically. Y encodes green within a blue slice.
_BLUE, _GREEN, _RED = np.meshgrid(_AXIS, _AXIS, _AXIS, indexing='ij')
_GRID = np.stack((_RED, _GREEN, _BLUE), axis=-1).reshape(_CUBE * _CUBE, _CUBE, 3)
_COORD = np.linspace(0, _CUBE - 1, 256, dtype=np.float32)
_NEXT = np.minimum(_COORD.astype(np.int32) + 1, _CUBE - 1)
_SLICE = (_COORD.astype(np.int32) * _CUBE).astype(np.float32)
_NEXT_SLICE = (_NEXT * _CUBE).astype(np.float32)
_FRACTION = _COORD - _COORD.astype(np.int32)
_FRACTION = _FRACTION.astype(np.float32)
_COMPLEMENT = 1 - _FRACTION
_device = local()

# Linear sRGB ↔ Oklab transforms: Björn Ottosson (2021-01-25 revision).
# https://bottosson.github.io/posts/oklab/
_RGB_LMS = np.array([[.4122214708, .5363325363, .0514459929],
                     [.2119034982, .6806995451, .1073969566],
                     [.0883024619, .2817188376, .6299787005]], np.float32)
_LMS_LAB = np.array([[.2104542553, .7936177850, -.0040720468],
                     [1.9779984951, -2.4285922050, .4505937099],
                     [.0259040371, .7827717662, -.8086757660]], np.float32)
_LAB_LMS = np.array([[1, .3963377774, .2158037573],
                     [1, -.1055613458, -.0638541728],
                     [1, -.0894841775, -1.2914855480]], np.float32)
_LMS_RGB = np.array([[4.0767416621, -3.3077115913, .2309699292],
                     [-1.2684380046, 2.6097574011, -.3413193965],
                     [-.0041960863, -.7034186147, 1.7076147010]], np.float32)


def _linear(display):
    return np.where(display <= .04045, display / 12.92, ((display + .055) / 1.055) ** 2.4)


def _smooth(lo, hi, x):
    t = np.clip((x - lo) / (hi - lo), 0, 1)
    return t * t * (3 - 2 * t)


def _linear_rgb(lab):
    lms = cv2.transform(lab, _LAB_LMS)
    return cv2.transform(lms * lms * lms, _LMS_RGB)


def _in_gamut(rgb):
    return cv2.inRange(rgb, (0., 0., 0.), (1., 1., 1.)).astype(bool)


def _fit_gamut(lab):
    # Find the available chroma along a constant hue/lightness ray. Only search
    # pixels near the boundary. Leave an 8% soft knee so shades stay distinct.
    probe = lab.copy()
    probe[..., 1:] *= 1 / .92
    outside = ~_in_gamut(_linear_rgb(probe))
    flat = lab.reshape(-1, 3)
    indices = np.flatnonzero(outside)
    # Batch the boundary work so repeatedly accessed arrays stay small even
    # on a maximum-size crop filled with near-gamut colors.
    for batch in range(0, len(indices), 32768):
        index = indices[batch:batch + 32768]
        colors = flat[index][None, :, :]
        trial = colors.copy()
        lo = np.zeros((1, colors.shape[1], 1), np.float32)
        hi = np.full_like(lo, 1 / .92)
        for _ in range(10):
            mid = (lo + hi) * .5
            trial[..., 1:] = colors[..., 1:] * mid
            fits = _in_gamut(_linear_rgb(trial))[..., None]
            lo = np.where(fits, mid, lo)
            hi = np.where(fits, hi, mid)
        knee = .92 * lo
        room = .08 * lo
        extra = np.maximum(1 - knee, 0)
        flat[index, 1:] = (colors[..., 1:] * (knee + room * extra / (room + extra)))[0]
    return _linear_rgb(lab)


_HUES = np.array([SCHEMA['mixer'][band][0] for band in _BANDS], np.float32)
# The eight adjacent ranges cover the entire hue circle, with a smooth join
# across each boundary (including Magenta -> Red across 360 degrees).
_HUE_AXIS = np.r_[_HUES[-1] - 360, _HUES, _HUES[0] + 360]


def _render(display, filters):
    if filters['temperature'] or filters['tint']:
        # Relative balance for already decoded video, not a Kelvin reading.
        warm, magenta = filters['temperature'] / 100, filters['tint'] / 100
        # A bounded adjustment in display space keeps white and black fixed.
        correction = np.float32([.18 * warm + .065 * magenta, -.17 * magenta, -.18 * warm + .065 * magenta])
        display = display + 4 * display * (1 - display) * correction
    lms = cv2.transform(_linear(display), _RGB_LMS)
    lab = cv2.transform(np.cbrt(lms, out=lms), _LMS_LAB)
    light, a, b = cv2.split(lab)
    chroma = cv2.magnitude(a, b)
    hue = np.mod(np.degrees(np.arctan2(b, a)), 360)
    high = np.searchsorted(_HUE_AXIS, hue, side='right')
    low = high - 1
    t = (hue - _HUE_AXIS[low]) / (_HUE_AXIS[high] - _HUE_AXIS[low])
    t = t * t * (3 - 2 * t)

    def mixer(suffix):
        v = np.float32([filters[band.lower() + suffix] / 100 for band in _BANDS])
        v = np.r_[v[-1], v, v[0]]
        return v[low] + t * (v[high] - v[low])

    # Tonal controls use continuous windows and a soft exposure shoulder.
    light = np.clip(light, 0, 1)
    exposure = np.float32(2 ** filters['exposure'])
    light *= np.cbrt(exposure / (1 + (exposure - 1) * light ** 3))
    room = light * (1 - light)
    color = _smooth(.007, .048, chroma)
    light += room * ((filters['toneContrast'] / 100) * 1.8 * (light - .48)
                     + (filters['shadows'] / 100) * 1.25 * (1 - _smooth(.25, .69, light))
                     + (filters['highlights'] / 100) * 1.08 * _smooth(.48, .88, light)
                     + (filters['blacks'] / 100) * 1.45 * (1 - _smooth(.12, .40, light))
                     + (filters['whites'] / 100) * 1.32 * _smooth(.71, .98, light)
                     + (filters['dehaze'] / 100) * (1.5 * light - 1.04)
                     + 1.15 * color * mixer('Luminance'))

    # Vibrance: higher gain for muted colors, softly weighted down for
    # skin-like hues. Saturation still acts globally, and the mixer overrides
    # any band. Strong colors approach the display boundary without clipping.
    warmth = np.maximum(1e-6, chroma)
    skin = _smooth(.88, .99, (.72 * a + .69 * b) / warmth) * (1 - _smooth(.13, .23, chroma))
    available = 1 - .74 * _smooth(.055, .24, chroma)
    vibrance = 1.30 * filters['vibrance'] / 100 * available * (1 - .85 * skin)
    saturation = 1 + filters['saturation'] / 100
    intensity = np.maximum(0, 1 + color * (vibrance + 1.15 * mixer('Saturation') + .32 * filters['dehaze'] / 100))
    angle = np.float32(np.pi / 3) * mixer('Hue') * color
    cos, sin = np.cos(angle), np.sin(angle)
    lab[..., 0] = np.clip(light, 0, 1)
    lab[..., 1] = (a * cos - b * sin) * saturation * intensity
    lab[..., 2] = (a * sin + b * cos) * saturation * intensity

    linear = np.clip(_fit_gamut(lab), 0, 1)
    display = np.where(linear <= .0031308, 12.92 * linear, 1.055 * cv2.pow(linear, 1 / 2.4) - .055)
    return np.rint(255 * display).astype(np.uint8)


_CUBE_KEYS = tuple(key for key in GRADE_DEFAULTS if key not in ('colorDenoise', 'texture', 'clarity', 'sharpening'))


@lru_cache(maxsize=12)
def _tables(values):
    filters = dict(zip(_CUBE_KEYS, values, strict=True))
    lattice = _render(_GRID, filters)
    neutral = _render(np.repeat(np.linspace(0, 1, 256, dtype=np.float32)[None, :, None], 3, axis=2), filters)
    return lattice, neutral


def grade(rgb, filters):
    """Sample a 33³ RGB LUT with two bilinear fetches and a blue-axis blend."""
    lattice, neutral = _tables(tuple(filters.get(key, GRADE_DEFAULTS[key]) for key in _CUBE_KEYS))
    red, green, blue = cv2.split(rgb)
    tables = (_COORD, _SLICE, _NEXT_SLICE, _COMPLEMENT, _FRACTION)
    if isinstance(rgb, cv2.UMat):
        if getattr(_device, 'lattice', None) is not lattice:
            _device.lattice = lattice
            _device.tables = tuple(map(cv2.UMat, (lattice, neutral, *tables)))
        lattice, neutral, *tables = _device.tables
    coord, slice_, next_slice, complement, fraction = tables
    x, y = cv2.LUT(red, coord), cv2.LUT(green, coord)
    below = cv2.remap(lattice, x, cv2.add(y, cv2.LUT(blue, slice_)), cv2.INTER_LINEAR)
    above = cv2.remap(lattice, x, cv2.add(y, cv2.LUT(blue, next_slice)), cv2.INTER_LINEAR)
    result = cv2.blendLinear(below, above, cv2.LUT(blue, complement), cv2.LUT(blue, fraction))
    # Lattice interpolation across diagonal cells can impart a slight cast
    # to exact RGB grays; sample their dedicated 256-entry response instead.
    mask = cv2.bitwise_and(cv2.compare(red, green, cv2.CMP_EQ), cv2.compare(green, blue, cv2.CMP_EQ))
    cv2.copyTo(cv2.LUT(rgb, neutral), mask, result)
    return result