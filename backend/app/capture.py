"""One capture producer per source, with a fixed-size raw RGB frame ring."""
from collections import deque
from dataclasses import dataclass
import os
from pathlib import Path
import re
from statistics import NormalDist
from threading import Event, Lock, Thread
from time import monotonic, time_ns
from uuid import uuid4

import cv2
import numpy as np

WIDTH, HEIGHT = 1280, 720
OPEN_TIMEOUT_MS, READ_TIMEOUT_MS = 3000, 2500
RECONNECT_SECONDS = 2
# OpenCV's FFmpeg backend reads this option when opening a capture.
os.environ.setdefault('OPENCV_FFMPEG_CAPTURE_OPTIONS', 'rtsp_transport;tcp')


@dataclass(frozen=True, slots=True)
class Frame:
    number: int
    captured_at: int
    pixels: np.ndarray
    generation: str


def devices():
    result = []
    for path in sorted(Path('/sys/class/video4linux').glob('video*')):
        dev = Path('/dev') / path.name
        if not re.fullmatch(r'video\d+', path.name) or not dev.is_char_device():
            continue
        try:
            name = (path / 'name').read_text().strip()
        except OSError:
            name = 'V4L2 camera'
        # The UVC driver exposes its metadata endpoint alongside the image node.
        try:
            if (path / 'device/driver').resolve().name == 'uvcvideo' and (path / 'index').read_text().strip() != '0':
                continue
        except OSError:
            pass
        result.append({'id': str(dev), 'label': f'{name} ({path.name})'})
    return result


def background():
    y, x = np.indices((360, 640))
    side = (x < 270 - y*.26) | (x > 420 + y*.43)
    ground = y > 190 + np.abs(x-330)*.19
    curb = ground & (y < 194 + np.abs(x-330)*.19)
    light = 26 * np.exp(-((x-443)**2 / 9300 + (y-216)**2 / 12800))
    brick = 5 * (side & ((y % 10 == 0) | ((x + (y // 10 % 2) * 15) % 30 == 0)))
    level = np.where(curb, 38, np.where(ground, 21, np.where(side, 23, 12))) + light - brick
    pixels = np.rint(level[...,None]*[.88,1,1.16]).astype(np.uint8)
    for col in (26,84,148,505,570):
        top = 48 + col % 17
        pixels[top:top+69,col:col+35] = (10,17,24)
        pixels[top+4:top+38,col+3:col+32] = (28,41,49)
        pixels[top+4:top+65,col+16:col+18] = (15,23,29)
    pixels[75:226,442:445] = (35,43,50)
    pixels[76:80,426:446] = (172,139,81)
    pixels[135:192,278:314] = (19,32,38)
    for row in (236,257,284,323,355):
        col = 326-int((row-236)*.06)
        pixels[row:row+2+int((row-230)*.06),col:col+3+int((row-230)*.08)] = (71,68,47)
    return pixels


_BACKGROUND = cv2.resize(background(), (WIDTH, HEIGHT), interpolation=cv2.INTER_LINEAR)
_NOISE = np.array([round(NormalDist(0, 5).inv_cdf((i+.5)/256)) for i in range(256)], dtype=np.int16)


def synthetic(number, noisy=True):
    pixels = _BACKGROUND.copy()
    phase = np.sin(number / 81)
    x, y = round(670 + 226*phase), 484 + round(24*phase)
    pixels[y-30:y+6, x+18:x+112] = (32,47,63)
    pixels[y-22:y-4, x+28:x+102] = (19,32,43)
    pixels[y:y+46, x:x+132] = (46,61,74)
    pixels[y+10:y+18, x+6:x+26] = pixels[y+10:y+18, x+106:x+126] = (157,44,28)
    pixels[y+18:y+38, x+31:x+101] = (139,129,96)
    cv2.putText(pixels, 'RAD-492K', (x+35, y+32), cv2.FONT_HERSHEY_SIMPLEX, .41, (26,28,29), 1, cv2.LINE_AA)
    person = round(465 + 165*np.sin(number/119))
    stride = round(10*np.sin(number/4))
    cv2.circle(pixels, (person, 399), 8, (36,39,43), -1, cv2.LINE_AA)
    cv2.line(pixels, (person, 408), (person, 433), (31,38,48), 13, cv2.LINE_AA)
    for step in (stride, -stride):
        cv2.line(pixels, (person, 429), (person+step, 452), (24,30,37), 5, cv2.LINE_AA)
    if not noisy:
        return pixels
    # Inverse-CDF lookup gives deterministic, approximately Gaussian sensor noise.
    offsets = _NOISE[np.random.default_rng(number).integers(0, 256, (HEIGHT, WIDTH), dtype=np.uint8)]
    return cv2.add(pixels, cv2.merge((offsets, offsets, offsets)), dtype=cv2.CV_8U)


def normalize(bgr):
    h,w = bgr.shape[:2]
    scale = min(WIDTH/w,HEIGHT/h)
    tw,th = max(1,round(w*scale)),max(1,round(h*scale))
    source = bgr if (w,h)==(tw,th) else cv2.resize(bgr,(tw,th),interpolation=cv2.INTER_AREA if scale<1 else cv2.INTER_LINEAR)
    image = cv2.cvtColor(source,cv2.COLOR_BGR2RGB)
    if (tw,th) != (WIDTH,HEIGHT):
        x,y = (WIDTH-tw)//2,(HEIGHT-th)//2
        image = cv2.copyMakeBorder(image,y,HEIGHT-th-y,x,WIDTH-tw-x,cv2.BORDER_CONSTANT)
    return image


class Capture:
    def __init__(self, spec):
        self.spec = spec.copy()
        self.generation = str(uuid4())
        self.fps = 30. if spec['kind'] == 'synthetic' else 25.
        self.error = None
        self.reconnecting = False
        self._lock = Lock()
        self._stop, self._paused = Event(), Event()
        self._frames = deque(maxlen=8)
        self._latest = None
        self._thread = Thread(target=self._read,daemon=True,name=f'capture-{spec["kind"]}')

    @property
    def paused(self):
        return self._paused.is_set()

    def pause(self):
        self._paused.set()

    def resume(self):
        self._paused.clear()

    def latest(self):
        with self._lock:
            return self._latest

    def status(self):
        with self._lock:
            return self.generation, self._latest, len(self._frames), self.error, self.reconnecting

    def find(self, number):
        with self._lock:
            return next((f for f in reversed(self._frames) if f.number==number),None)

    def through(self, number):
        with self._lock:
            return [f for f in self._frames if f.number <= number]

    def start(self):
        self._thread.start()

    def stop(self, timeout=1.5):
        self._stop.set()
        self._thread.join(timeout=timeout)

    def _open(self):
        kind, target = self.spec['kind'], self.spec['target']
        if kind == 'usb':
            if not re.fullmatch(r'/dev/video\d+', target):
                raise ValueError('Invalid camera device.')
            cap = cv2.VideoCapture(target, cv2.CAP_V4L2)
            if not cap.isOpened():
                cap.release()
                cap = cv2.VideoCapture(target)
            if cap.isOpened():
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*'MJPG'))
                cap.set(cv2.CAP_PROP_FRAME_WIDTH, WIDTH)
                cap.set(cv2.CAP_PROP_FRAME_HEIGHT, HEIGHT)
            return cap
        options = [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, OPEN_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, READ_TIMEOUT_MS]
        return cv2.VideoCapture(target, cv2.CAP_FFMPEG, options)

    def _read(self):
        kind = self.spec['kind']
        connected = False
        while not self._stop.is_set():
            cap = None
            message = 'The video source could not produce a usable frame.'
            try:
                if kind != 'synthetic':
                    cap = self._open()
                    if not cap.isOpened():
                        raise ValueError('The video source could not be opened.')
                    reported = cap.get(cv2.CAP_PROP_FPS)
                    if np.isfinite(reported) and 1 <= reported <= 120:
                        self.fps = reported
                    if kind == 'file' and self.spec.get('seek', 0) > 0 and not cap.set(cv2.CAP_PROP_POS_MSEC, self.spec['seek']*1000):
                        raise ValueError('The video could not seek to that position.')
                number, next_frame, rewound = 0, monotonic(), False
                while not self._stop.is_set():
                    if self.paused:
                        self._stop.wait(.02)
                        next_frame = monotonic()
                        continue
                    if kind in ('file', 'synthetic'):
                        if self._stop.wait(max(0, next_frame-monotonic())):
                            return
                        next_frame = max(next_frame+1/self.fps, monotonic())
                    if cap is None:
                        pixels = synthetic(number+1)
                    else:
                        ok, image = cap.read()
                        if not ok:
                            if kind == 'file' and not rewound and number > 0 and self.spec.get('loop') and cap.set(cv2.CAP_PROP_POS_FRAMES, 0):
                                rewound = True
                                continue
                            message = 'Playback ended.' if kind == 'file' else 'The source stopped sending frames.'
                            break
                        rewound = False
                        pixels = normalize(image)
                    if self._stop.is_set() or self.paused:
                        continue
                    number += 1
                    pixels.flags.writeable = False
                    frame = Frame(number, time_ns()//1_000_000, pixels, self.generation)
                    with self._lock:
                        self._latest = frame
                        self._frames.append(frame)
                        self.reconnecting = False
                        self.error = None
                    connected = True
            except ValueError as exc:
                message = str(exc)
            except (cv2.error, OSError):
                pass
            finally:
                if cap is not None:
                    cap.release()
            if self._stop.is_set():
                return
            if kind == 'network' and connected:
                with self._lock:
                    if not self.reconnecting:
                        self.generation = str(uuid4())
                        self._frames.clear()
                        self._latest = None
                    self.reconnecting = True
                if self._stop.wait(RECONNECT_SECONDS):
                    return
            else:
                with self._lock:
                    self.error = message
                return