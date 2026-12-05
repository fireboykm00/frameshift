"""Creative grading for rendered stills only, in float32 Oklab and display sRGB."""
import cv2
import numpy as np


STUDIO_PRESET = 'studio-v1'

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
_SRGB = np.arange(256, dtype=np.float32) / 255
_LINEAR = np.where(_SRGB <= .04045, _SRGB / 12.92, ((_SRGB + .055) / 1.055) ** 2.4)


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


def studio_look(rgb, scale):
    """Render a bold, non-generative grade without mutating the CPU image."""
    lms = cv2.transform(_LINEAR[rgb], _RGB_LMS)
    lab = cv2.transform(np.cbrt(lms, out=lms), _LMS_LAB)
    del lms
    light, a, b = cv2.split(lab)
    chroma = cv2.magnitude(a, b)
    direction = np.maximum(chroma, 1e-6)
    ha, hb = a / direction, b / direction

    # Broad, overlapping hue ranges keep color transitions smooth. The skin
    # protection is hue-based, not face detection; preserve warmth without
    # pushing it toward orange. No chroma is added to neutral ramps.
    skin = _smooth(.84, .98, .76 * ha + .65 * hb) * (1 - _smooth(.13, .24, chroma))
    blue = _smooth(.22, .98, -.25 * ha - .97 * hb)
    green = _smooth(.30, .97, -.79 * ha + .61 * hb)
    red = _smooth(.50, .98, .97 * ha + .24 * hb)
    color = _smooth(.008, .043, chroma)
    light_mask = _smooth(.18, .43, light) * (1 - _smooth(.82, .99, light))
    headroom = 1 - .86 * _smooth(.065, .22, chroma)
    gain = (.56 + .32 * blue + .24 * green + .18 * red) * (1 - .86 * skin)
    gain = 1 + gain * color * headroom * light_mask

    # Lightly cool colored shadows, warm midtones and keep whites neutral.
    shadows = _smooth(.17, .33, light) * (1 - _smooth(.43, .66, light))
    mids = _smooth(.42, .65, light) * (1 - _smooth(.75, .95, light))
    split = color * chroma * (1 - .9 * skin)
    lab[..., 1] = a * gain + split * (.035 * mids - .055 * shadows)
    lab[..., 2] = b * gain + split * (.105 * mids - .16 * shadows)

    # A gentle midtone shape, with no lift at black or push at white.
    graded = light + .30 * light * (1 - light) * (light - .48)
    if min(light.shape) >= 8:
        # Scale radii with enlargement; suppress flat-area noise and fade out
        # across hard edges, where local-contrast boosts would leave halos.
        fine = light - cv2.GaussianBlur(light, (0, 0), .75 * scale)
        medium = light - cv2.GaussianBlur(light, (0, 0), 2.1 * scale)
        strength = (_smooth(.003, .024, np.abs(medium)) * (1 - _smooth(.039, .095, np.abs(medium)))
                    * (1 - .65 * skin) * light_mask)
        graded += strength * np.clip(.22 * medium + .30 * fine, -.013, .013)
    lab[..., 0] = np.clip(graded, 0, 1)

    linear = np.clip(_fit_gamut(lab), 0, 1)
    display = np.where(linear <= .0031308, 12.92 * linear, 1.055 * cv2.pow(linear, 1 / 2.4) - .055)
    return np.rint(255 * display).astype(np.uint8)