"""FrameShift's OpenCV service and compatibility API."""
import asyncio
import base64
from collections import deque
from contextlib import asynccontextmanager
import json
import math
import os
from pathlib import Path
import re
from threading import Event, Lock, Thread
import tempfile
import time
from urllib.parse import unquote, urlsplit
from uuid import UUID, uuid4

os.environ.setdefault('OPENCV_IO_MAX_IMAGE_PIXELS', str(16 * 1024 * 1024))

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from .capture import Capture, devices, prepare
from .enhance import enhance, finish_grade
from .grade import DEFAULT_DENOISE, GRADE_DEFAULTS, GRADE_RANGES
from .recorder import Recorder, ffmpeg_executable, recording_codec
from .upscaler import compare_detail
from .vault import Vault

PRESETS = {
    'natural': dict(GRADE_DEFAULTS, denoise=DEFAULT_DENOISE, brightness=1, contrast=.32, sharpen=0, autoWB=False),
    'low-light': dict(GRADE_DEFAULTS, denoise=.94, brightness=1, contrast=.25, sharpen=0, autoWB=False,
                      exposure=.45, shadows=38, blacks=-7, vibrance=54, saturation=17, colorDenoise=90),
}
DEFAULTS = PRESETS['natural']
PIPELINE_VERSION = 'enhanced-v2'
PIN_BYTES = 96 * 1024 ** 2
DELIVERED_BYTES = 96 * 1024 ** 2
DELIVERED_FRAMES = 32
EMPTY = {'kind': 'none', 'label': 'No source connected'}
ROOT = Path(os.getenv('FRAMESHIFT_DATA_DIR') or Path(os.getenv('XDG_DATA_HOME') or Path.home() / '.local/share') / 'frameshift')
LIMIT = 512 * 1024 ** 2
STATIC = Path(__file__).resolve().parents[2] / 'ui/dist'
MODEL = Path(os.getenv('FRAMESHIFT_MODEL') or Path(__file__).resolve().parents[2] / 'models/realesr-general-x4v3.onnx')


def bad(status, message):
    raise HTTPException(status, message)


def uuid_ok(value):
    try:
        return str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def model_ready():
    from importlib.util import find_spec
    return MODEL.is_file() and find_spec('onnxruntime') is not None


def frame_info(frame, inspection=False):
    h, w = (frame.inspection if inspection else frame.pixels).shape[:2]
    return dict(generation=frame.generation, frame=frame.number, capturedAt=frame.captured_at, width=w, height=h)


def rgba(pixels):
    return cv2.cvtColor(pixels, cv2.COLOR_RGB2RGBA).tobytes()


def png(pixels):
    ok, encoded = cv2.imencode('.png', cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR))
    if not ok:
        bad(500, 'Could not encode the crop.')
    return 'data:image/png;base64,' + base64.b64encode(encoded).decode()


def binary(meta, *pixels):
    return Response(b''.join(rgba(img) for img in pixels), media_type='application/octet-stream',
                    headers={'X-FrameShift': json.dumps(meta, separators=(',', ':'))})


class Workspace:
    def __init__(self):
        cv2.setNumThreads(min(3, os.cpu_count() or 1))
        self.lock = Lock()
        self.stop_event = Event()
        self.vault = Vault(ROOT)
        self.recorder = Recorder(self.vault)
        self.filters = DEFAULTS.copy()
        self.original = False
        self.revision = 0
        self.spec = EMPTY.copy()
        self.capture = Capture(self.spec)
        self.preview = None
        self.delivered = deque()
        self.delivered_bytes = 0
        self.swapping = False
        self.pins = {}
        self.results = {}
        self.last_result = None
        self.uploads = {}
        self.upload_dir = tempfile.TemporaryDirectory(prefix='frameshift-import-')
        self.zoom_lock = Lock()
        self.camera_lock = asyncio.Lock()
        self.upload_lock = asyncio.Lock()
        self.frames = 0
        self.tier_ms = 0.
        self.rate = 0.
        self.live_backend = None
        self.capture.start()
        self.thread = Thread(target=self.process, daemon=True, name='frameshift-live')
        self.thread.start()

    def process(self):
        previous = None
        key = None
        interval = time.monotonic()
        count = 0
        while not self.stop_event.wait(.004):
            with self.lock:
                capture, filters, revision = self.capture, self.filters, self.revision
                bypass = self.original and self.recorder.mode != 'enhanced'
                expired = capture.expired() and not self.swapping
                if expired:
                    self.replace(Capture(EMPTY), EMPTY)
            if expired:
                capture.stop()
                self.recorder.stop()
                continue
            frame = capture.latest()
            if frame is None or (frame.generation, frame.number, revision) == key:
                continue
            key = frame.generation, frame.number, revision
            now = time.monotonic()
            fresh = (previous and previous.generation == frame.generation and previous.temporal_epoch == frame.temporal_epoch
                     and 0 < frame.number - previous.number <= 3 and 0 <= frame.captured_at - previous.captured_at <= 250
                     and previous.content_box == frame.content_box)
            history = previous.pixels if fresh else None
            try:
                pixels = frame.pixels if bypass else self.enhance_live(frame, filters, history)
            except (cv2.error, ValueError):
                continue
            previous = frame
            with self.lock:
                if capture is not self.capture or capture.generation != frame.generation or revision != self.revision:
                    continue
                self.preview = frame, pixels, revision
                self.frames += 1
                self.tier_ms = (time.monotonic() - now) * 1000
                count += 1
                if now - interval >= 1:
                    self.rate = count / (now - interval)
                    interval, count = now, 0
                if not capture.paused and not capture.error:
                    self.recorder.push(frame.inspection if self.recorder.mode == 'original' else pixels,
                                       frame_key=(frame.generation, frame.number))

    def enhance_live(self, frame, filters, history=None):
        # Probe once on the processing thread, never the capture thread. Both
        # paths remain available; UMat can transparently fall back per kernel.
        def run(accelerated=False):
            return enhance(frame.pixels, filters, history, content_rect=frame.content_box, accelerated=accelerated)

        if self.live_backend == 'opencl':
            try:
                return run(True)
            except (cv2.error, ValueError, RuntimeError):
                self.live_backend = 'cpu'
        if self.live_backend is None and frame.content_box[2] * frame.content_box[3] >= 64_000:
            self.live_backend = 'cpu'
            if os.getenv('FRAMESHIFT_OPENCL') != '0':
                try:
                    if cv2.ocl.useOpenCL() and cv2.ocl.Device_getDefault().type() & cv2.ocl.Device_TYPE_GPU:
                        run()
                        run(True)  # Exclude kernel compilation from comparison.
                        start = time.perf_counter()
                        candidate = run(True)
                        gpu = time.perf_counter() - start
                        start = time.perf_counter()
                        baseline = run()
                        cpu = time.perf_counter() - start
                        # Backends round bilateral filtering and CLAHE
                        # differently. Allow small RGB errors, not bad kernels.
                        delta = cv2.absdiff(candidate, baseline)
                        error = sum(cv2.mean(delta)[:3]) / 3
                        outliers = cv2.countNonZero(cv2.compare(delta.reshape(-1, 1), 16, cv2.CMP_GT)) / delta.size
                        if gpu < .85 * cpu and error < 4 and outliers < .01:
                            self.live_backend = 'opencl'
                            return candidate
                        return baseline
                except (cv2.error, ValueError, RuntimeError):
                    pass
        return run()

    def close(self):
        self.stop_event.set()
        self.thread.join(timeout=2)
        self.capture.stop(timeout=6)
        self.recorder.stop()
        self.upload_dir.cleanup()

    def active(self):
        return self.recorder.state['phase'] in ('starting', 'recording', 'finalizing')

    def state(self):
        with self.lock:
            cap, spec, preview = self.capture, self.spec, self.preview
            recorder = self.recorder.state
            generation, frame, count, error, reconnecting = cap.status()
            ready = bool(frame is not None and preview and preview[0].generation == generation and not error and not reconnecting)
            state = 'idle' if spec['kind'] == 'none' else 'reconnecting' if reconnecting else 'disconnected' if error else 'paused' if cap.paused else 'live' if ready else 'starting'
            return dict(connected=ready, source=spec['label'], generation=generation,
                        kind=spec['kind'], sourceState=state, buffer=count, recorder=recorder, filters=self.filters,
                        original=self.original, presets=PRESETS, **({'sourceError': error[:512]} if error else {}),
                        **({'nativeResolution': list(frame.inspection.shape[:2][::-1]), 'sourceResolution': frame.source_size,
                            'previewResolution': [frame.content_box[2], frame.content_box[3]]} if frame is not None else {}),
                        source_type='ip' if spec['kind'] == 'network' else spec['kind'], source_label=spec['label'],
                        input_fps=round(cap.fps, 1), processed_fps=round(self.rate, 1) if ready else 0,
                        tier1_ms=round(self.tier_ms, 1) if ready else 0, enhancementBackend=self.live_backend or 'cpu',
                        recording=self.active(), active_segment=recorder.get('activeSegment'),
                        recordingCodec=recording_codec(),
                        buffer_frames=count, onnx_ready=model_ready())

    def replace(self, candidate, spec):
        # Called while holding the workspace lock.
        old, self.capture = self.capture, candidate
        self.spec, self.preview = spec, None
        self.delivered.clear()
        self.delivered_bytes = 0
        self.pins.clear()
        return old

    def switch(self, spec, pixels=None, generation=None):
        with self.lock:
            if generation is not None and generation != self.capture.generation:
                bad(409, 'This source is no longer active.')
            if self.swapping or self.active():
                bad(409, 'Finish recording or the current source change first.')
            self.swapping = True
        candidate = None
        committed = False
        try:
            candidate = Capture(spec)
            if pixels is not None:
                candidate.receive(pixels)
            elif spec['kind'] != 'none':
                candidate.start()
                end = time.monotonic() + 8
                while not candidate.latest() and not candidate.error and time.monotonic() < end:
                    time.sleep(.025)
                if not candidate.latest():
                    bad(503, 'Could not open the stream. Check the direct video address and make sure the camera is reachable from FrameShift.'
                        if spec['kind'] == 'network' else 'Could not open this video. Try an MP4 encoded as H.264.')
            with self.lock:
                old = self.replace(candidate, spec)
                committed = True
            old.stop()
            return self.state()
        finally:
            if candidate and not committed:
                candidate.stop()
            with self.lock:
                self.swapping = False


@asynccontextmanager
async def lifespan(_):
    global ws
    ws = Workspace()
    try:
        yield
    finally:
        await asyncio.to_thread(ws.close)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(CORSMiddleware, allow_origins=['http://localhost:5173', 'http://127.0.0.1:5173'],
                   allow_methods=['GET', 'POST', 'PATCH', 'DELETE'], allow_headers=['Content-Type', 'X-FrameShift-Request', 'X-Filename'])


@app.exception_handler(HTTPException)
async def errors(_, exc):
    return JSONResponse({'error': str(exc.detail)}, status_code=exc.status_code)


def local_request(headers):
    host = headers.get('host', '')
    return (re.fullmatch(r'(?:127\.0\.0\.1|localhost)(?::\d+)?', host)
            and headers.get('origin') in (None, f'http://{host}', 'http://localhost:5173', 'http://127.0.0.1:5173')
            and headers.get('sec-fetch-site') != 'cross-site')


@app.middleware('http')
async def protect_workspace(request, call_next):
    origin = request.headers.get('origin')
    if not local_request(request.headers):
        return JSONResponse({'error': 'Open FrameShift on the same computer at its localhost address.'}, status_code=403)
    if request.method not in ('GET', 'HEAD', 'OPTIONS') and (origin or request.headers.get('sec-fetch-mode')) and request.headers.get('x-frameshift-request') != '1':
        return JSONResponse({'error': 'FrameShift request header required.'}, status_code=403)
    response = await call_next(request)
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'no-referrer'
    response.headers['Permissions-Policy'] = 'camera=(self), microphone=()'
    return response


async def data(request):
    payload = bytearray()
    async for block in request.stream():
        if len(payload) + len(block) > 8192:
            bad(413, 'Request is too large.')
        payload.extend(block)
    try:
        value = json.loads(payload or b'{}')
    except (ValueError, UnicodeError):
        bad(400, 'Invalid JSON.')
    if not isinstance(value, dict):
        bad(400, 'Expected a JSON object.')
    return value


@app.get('/api/health')
def health():
    return ws.state()


@app.get('/api/preview')
def preview():
    with ws.lock:
        generation, _, _, error, _ = ws.capture.status()
        if error:
            bad(503, error)
        if not ws.preview or ws.preview[0].generation != generation:
            return Response(status_code=204)
        frame, enhanced, revision = ws.preview
        if not ws.delivered or (ws.delivered[-1].generation, ws.delivered[-1].number) != (generation, frame.number):
            ws.delivered.append(frame)
            ws.delivered_bytes += frame.nbytes
            # Keep a short byte-bounded history of what the browser could
            # still be showing, independently of the live capture ring.
            while len(ws.delivered) > 1 and (len(ws.delivered) > DELIVERED_FRAMES or ws.delivered_bytes > DELIVERED_BYTES):
                ws.delivered_bytes -= ws.delivered.popleft().nbytes
        original = ws.original
    return binary({**frame_info(frame), 'contentBox': dict(zip(('x','y','width','height'), frame.content_box)),
                   'paintedAt': time.time_ns() // 1_000_000, 'original': original, 'revision': revision},
                  frame.pixels if original else enhanced)


@app.get('/api/stream/live')
async def mjpeg(request: Request, raw: bool = False):
    async def stream():
        last = None
        while not await request.is_disconnected():
            with ws.lock:
                sample = ws.preview
                original = ws.original
                generation, _, _, error, _ = ws.capture.status()
            if sample and not error and sample[0].generation == generation:
                frame, enhanced, revision = sample
                current = frame.generation, frame.number, revision, original
                if current != last:
                    last = current
                    pixels = frame.pixels if raw or original else enhanced
                    ok, buf = await asyncio.to_thread(cv2.imencode, '.jpg', cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 82])
                    if ok:
                        payload = buf.tobytes()
                        yield b'--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + str(len(payload)).encode() + b'\r\n\r\n' + payload + b'\r\n'
            await asyncio.sleep(.025)
    return StreamingResponse(stream(), media_type='multipart/x-mixed-replace; boundary=frame')


def filter_view():
    f = ws.filters
    return dict(denoise_strength=f['denoise'], gamma=f['brightness'], clahe_clip=f['contrast'], sharpen=f['sharpen'],
                auto_white_balance=f['autoWB'], bypass_all=ws.original, filters=f, original=ws.original)


@app.get('/api/filters')
def get_filters():
    with ws.lock:
        return filter_view()


@app.patch('/api/filters')
async def set_filters(request: Request):
    value = await data(request)
    renames = dict(denoise_strength='denoise', gamma='brightness', clahe_clip='contrast', sharpen='sharpen', auto_white_balance='autoWB')
    ui = 'filters' in value
    new = value.get('filters') if ui else {target: value[key] for key, target in renames.items() if key in value}
    if not isinstance(new, dict):
        bad(400, 'Invalid filters.')
    intervals = {**GRADE_RANGES, 'denoise': (0, 1), 'brightness': (.5, 2.2), 'contrast': (0, 4), 'sharpen': (0, 1)}
    for key, val in new.items():
        if key == 'autoWB' and type(val) is bool:
            continue
        if key not in intervals or type(val) not in (int, float) or not intervals[key][0] <= val <= intervals[key][1]:
            bad(400, 'Invalid filter settings.')
    with ws.lock:
        original = value.get('original' if ui else 'bypass_all', ws.original)
        if type(original) is not bool:
            bad(400, 'Invalid preview mode.')
        preset = value.get('preset')
        if 'preset' in value and (not isinstance(preset, str) or preset not in PRESETS):
            bad(400, 'Unknown enhancement preset.')
        ws.filters = PRESETS[preset].copy() if preset else {**ws.filters, **new}
        ws.original = original
        ws.revision += 1
        return {**filter_view(), 'filters': ws.filters, 'original': original, 'revision': ws.revision}


@app.get('/api/sources/devices')
def get_devices():
    return dict(mediaAvailable=True, cameras=devices(), uploaded_files=[v[1] for v in ws.uploads.values()], onnx_model_available=model_ready())


@app.post('/api/sources/upload', status_code=201)
async def upload(request: Request):
    content = request.headers.get('content-type', '')
    async with ws.upload_lock:
        data_file = None
        if content.startswith('multipart/form-data'):
            form = await request.form(max_files=1, max_fields=2)
            data_file = form.get('file')
            if not hasattr(data_file, 'filename'):
                bad(400, 'Choose a video file.')
            name = data_file.filename
        elif content == 'application/octet-stream':
            name = unquote(request.headers.get('x-filename', ''))
        else:
            bad(415, 'Choose a video file.')
        if not name or len(name) > 255 or re.search(r'[\x00-\x1f/\\]', name) or Path(name).suffix.lower() not in {'.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi'}:
            bad(400, 'Choose an MP4, MOV, M4V, MKV, WebM, or AVI file.')
        if len(ws.uploads) >= 8:
            bad(409, 'This session already has eight imports.')
        identifier = str(uuid4())
        path = Path(ws.upload_dir.name) / (identifier + Path(name).suffix.lower())
        size = 0
        async def chunks():
            if data_file:
                while block := await data_file.read(1024 * 1024):
                    yield block
            else:
                async for block in request.stream():
                    yield block
        try:
            with path.open('xb') as out:
                async for block in chunks():
                    size += len(block)
                    if size > LIMIT:
                        bad(413, 'Choose a file up to 512 MiB.')
                    await asyncio.to_thread(out.write, block)
            if not size:
                bad(400, 'Choose a non-empty file.')
            ws.uploads[identifier] = path, name
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        finally:
            if data_file:
                await data_file.close()
        return dict(id=identifier, label=name, filename=name, size_bytes=size)


@app.post('/api/sources/connect')
async def connect(request: Request):
    value = await data(request)
    kind = value.get('kind', value.get('source_type'))
    target = value.get('target')
    spec = {'kind': kind, 'target': target}
    if kind == 'file' and isinstance(target, str):
        source = ws.uploads.get(target) or next((v for v in reversed(list(ws.uploads.values())) if v[1] == target), None)
        if not source:
            bad(404, 'Choose an imported video first.')
        spec.update(target=str(source[0]), label=source[1], loop=value.get('loop', value.get('loop_file', True)) is True)
    elif kind == 'usb':
        camera = next((d for d in await asyncio.to_thread(devices) if d['id'] == target), None)
        if not camera:
            bad(404, 'Choose an available camera.')
        spec['label'] = camera['label']
    elif kind in ('ip', 'network'):
        try:
            if not isinstance(target, str) or len(target) >= 2048:
                raise ValueError()
            url = urlsplit(target)
            if url.scheme not in ('http', 'https', 'rtsp') or not url.hostname or url.fragment or re.search(r'[\x00-\x20]', target):
                raise ValueError()
            port = f':{url.port}' if url.port else ''
        except ValueError:
            bad(400, 'Enter an RTSP, HTTP, or HTTPS stream URL.')
        spec.update(kind='network', target=target, label=f'{url.scheme.upper()} · {url.hostname}{port}')
    else:
        bad(400, 'Choose a supported source type.')
    result = await asyncio.to_thread(ws.switch, spec)
    frame = ws.capture.latest()
    return {**result, 'status': 'connected', 'target': spec.get('target', '') if kind == 'usb' else spec['label'],
            'resolution': list(reversed(frame.pixels.shape[:2])) if frame else None, 'fps': result['input_fps']}


def browser_pixels(payload):
    try:
        image = cv2.imdecode(np.frombuffer(payload, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    except cv2.error:
        bad(400, 'Could not read a frame from this camera.')
    if image is None or not (1 <= max(image.shape[:2]) <= 1920 and 1 <= min(image.shape[:2]) <= 1080):
        bad(400, 'Could not read a frame from this camera.')
    return prepare(image)


@app.post('/api/sources/browser')
async def browser_frame(request: Request):
    generation = request.query_params.get('generation')
    async with ws.camera_lock:
        with ws.lock:
            if generation is not None and (ws.spec['kind'] != 'browser' or generation != ws.capture.generation):
                bad(409, 'This camera is no longer active. Connect it to use it again.')
        mime = request.headers.get('content-type')
        signatures = {'image/jpeg': b'\xff\xd8\xff', 'image/png': b'\x89PNG\r\n\x1a\n'}
        if mime not in signatures:
            bad(415, 'Expected a camera image.')
        limit = 512 * 1024 if mime == 'image/jpeg' else 7 * 1024 ** 2
        payload = bytearray()
        async for block in request.stream():
            if len(payload) + len(block) > limit:
                bad(413, 'The camera image is too large.')
            payload.extend(block)
        if not payload.startswith(signatures[mime]):
            bad(400, 'Could not read a frame from this camera.')
        pixels = await asyncio.to_thread(browser_pixels, payload)
        if generation is None:
            return await asyncio.to_thread(ws.switch, {'kind': 'browser', 'label': 'This device’s camera'}, pixels)
        with ws.lock:
            if ws.spec['kind'] != 'browser' or generation != ws.capture.generation:
                bad(409, 'This camera is no longer active. Connect it to use it again.')
            ws.capture.receive(pixels)
        return Response(status_code=204)


@app.post('/api/sources/disconnect')
async def disconnect(request: Request):
    generation = (await data(request)).get('generation')
    if not uuid_ok(generation):
        bad(400, 'Select a current source.')
    async with ws.camera_lock:
        return await asyncio.to_thread(ws.switch, EMPTY, generation=generation)


@app.post('/api/sources/playback')
async def playback(request: Request):
    value = await data(request)
    action, seconds = value.get('action'), value.get('seconds', value.get('timestamp_sec'))
    with ws.lock:
        if ws.spec['kind'] != 'file' or ws.swapping or ws.active():
            bad(409, 'Playback controls require a video file and an idle recorder.')
        if action == 'pause':
            ws.capture.pause()
        elif action == 'resume':
            ws.capture.resume()
        elif action == 'seek' and type(seconds) in (int, float) and 0 <= seconds <= 86400:
            spec = {**ws.spec, 'seek': seconds}
        else:
            bad(400, 'Invalid playback action.')
    return await asyncio.to_thread(ws.switch, spec) if action == 'seek' else ws.state()


def remember(entries, key, value, lifetime):
    now = time.monotonic()
    for expired in [k for k, v in entries.items() if v[0] < now]:
        del entries[expired]
    entries[key] = now + lifetime, value
    while len(entries) > 3:
        del entries[next(iter(entries))]


def frame_bytes(frames):
    images = {id(image): image for frame in frames for image in (frame.pixels, frame.inspection)}
    return sum(image.nbytes for image in images.values())


@app.post('/api/pin')
async def pin(request: Request):
    value = await data(request)
    with ws.lock:
        cap = ws.capture
        if value.get('generation') != cap.generation or type(value.get('frame')) is not int:
            bad(409, 'Select a current frame.')
        number = value['frame']
        frame = cap.find(number)
        if frame is None:
            frame = next((f for f in reversed(ws.delivered) if f.generation == value['generation'] and f.number == number), None)
        if frame is None or frame.generation != value['generation']:
            bad(409, 'That frame expired. Select a fresh frame.')
        token = str(uuid4())
        neighbors = [other for other in cap.through(number) if other.number < number]
        while neighbors and frame_bytes([frame, *neighbors]) > PIN_BYTES:
            neighbors.pop(0)
        remember(ws.pins, token, (frame, neighbors, ws.spec['label']), 120)
        while len(ws.pins) > 1 and frame_bytes(
                item for _, (ref, past, _) in ws.pins.values() for item in (ref, *past)) > PIN_BYTES:
            del ws.pins[next(iter(ws.pins))]
        return {'token': token}


def roi(value, frame, exact):
    source = value.get('box') if exact else value
    keys = ('x', 'y', 'width', 'height') if exact else ('x', 'y', 'w', 'h')
    window = [source.get(key) for key in keys] if isinstance(source, dict) else []
    if len(window) != 4 or any(type(v) not in (float, int) or not -1_000_000 <= v <= 1_000_000 for v in window):
        bad(400, 'Invalid crop.')
    h, w = frame.inspection.shape[:2]
    x, y, rw, rh = window if exact else [n * extent for n, extent in zip(window, (w, h, w, h))]
    if exact:
        left, top, pw, ph = frame.content_box
        # The UI selects on the letterboxed preview. Round outwards in native
        # coordinates so no covered source pixel is silently excluded.
        right = min(left + pw, max(left, x + max(1, rw)))
        bottom = min(top + ph, max(top, y + max(1, rh)))
        x = math.floor((max(left, min(left + pw - 1, x)) - left) * w / pw)
        y = math.floor((max(top, min(top + ph - 1, y)) - top) * h / ph)
        rw = math.ceil((right - left) * w / pw) - x
        rh = math.ceil((bottom - top) * h / ph) - y
        # Keep the centre of large native selections rather than unexpectedly
        # inspecting only their top-left corner.
        x += max(0, (rw - 320) // 2)
        y += max(0, (rh - 320) // 2)
    x, y = max(0, min(w-1, int(x))), max(0, min(h-1, int(y)))
    minimum = 1 if exact else 32
    return dict(x=x, y=y, width=min(w-x, 320, max(minimum, int(rw))), height=min(h-y, 320, max(minimum, int(rh))))


def zoom(value, retain=True):
    started = time.monotonic()
    exact = 'token' in value
    if 'studio' in value and (not exact or type(value['studio']) is not bool):
        bad(400, 'Invalid detail settings.')
    with ws.lock:
        if exact:
            token = value.get('token')
            pinned = ws.pins.get(token) if uuid_ok(token) else None
            if not pinned or pinned[0] < started:
                bad(409, 'That frame expired. Select a fresh frame.')
            frame, neighbors, source = pinned[1]
            key = value.get('key')
            if not isinstance(key, dict) or key.get('generation') != frame.generation or key.get('frame') != frame.number:
                bad(409, 'The frame identity did not match.')
        else:
            frame = ws.capture.latest()
            if frame is None:
                bad(503, 'The source is not ready.')
            neighbors, source = ws.capture.through(frame.number), ws.spec['label']
        filters = ws.filters.copy()
        revision = ws.revision
    box = roi(value, frame, exact)
    mode = value.get('mode', 'single' if exact else 'mfsr')
    scale = value.get('scale', 4)
    count = value.get('frames_to_fuse', 8)
    if mode not in ('single', 'multi', 'mfsr', 'mfsr_ai') or type(scale) is not int or scale not in (1, 2, 3, 4) or type(count) is not int or not 1 <= count <= 8:
        bad(400, 'Invalid detail settings.')
    if not ws.zoom_lock.acquire(blocking=False):
        bad(503, 'Detail processing is busy. Try again.')
    ai, info, ai_error = None, {}, None
    try:
        past = [other for other in neighbors if other.number < frame.number]
        detail = compare_detail(frame, past[-(count-1):] if count > 1 else [], box, filters,
                                'single' if mode == 'single' else 'multi', scale)
        if mode == 'mfsr_ai':
            if model_ready():
                from .upscaler_onnx import upscale_with_info
                try:
                    ai, info = upscale_with_info(detail.ai_input, MODEL, scale)
                    ai = finish_grade(ai, filters, scale)
                except (ValueError, RuntimeError, OSError, cv2.error):
                    ai, info = None, {}
                    ai_error = 'The optional AI model could not process this crop.'
            else:
                ai_error = 'AI Zoom is not installed.'
    finally:
        ws.zoom_lock.release()
    identifier = str(uuid4())
    source_frame = frame_info(frame, inspection=True)
    outcome = dict(method=detail.method, coverage=round(detail.coverage, 4), pipelineVersion=PIPELINE_VERSION,
                   **({'modelSha256': info['sha256'], 'modelName': info['name']} if info else {}),
                   **({'aiError': ai_error} if ai_error else {}))
    with ws.lock:
        if ws.capture.generation != frame.generation:
            bad(409, 'The source changed. Select a fresh frame.')
        if retain:
            remember(ws.results, identifier, (source_frame, source, box, filters, detail.frames_used, detail.raw,
                     detail.baseline, detail.enhanced, ai, outcome), 600)
            ws.last_result = identifier
    elapsed = round((time.monotonic()-started)*1000,1)
    if exact:
        return binary({**frame_info(frame), **outcome, 'sourceFrame': source_frame, 'box': box, 'scale': scale,
                       'framesUsed': detail.frames_used, 'resultId': identifier, 'aiUsed': ai is not None,
                       'processingMs': elapsed, 'adjustmentRevision': revision}, detail.baseline, detail.enhanced,
                      *((ai,) if ai is not None else ()))
    return dict(raw_crop_b64=png(detail.baseline), enhanced_crop_b64=png(detail.enhanced),
                 source_box_px=list(box.values()), **({'result_id': identifier} if retain else {}),
                 output_size_px=[box['width']*scale, box['height']*scale], frames_aligned=detail.frames_used,
                 mode_used=mode if ai_error is None else 'mfsr', ai_hallucination_warning=ai is not None, processing_ms=elapsed,
                 **({'ai_crop_b64': png(ai)} if ai is not None else {}), **outcome)


@app.post('/api/zoom/enhance')
async def inspect(request: Request):
    return await asyncio.to_thread(zoom, await data(request))


@app.post('/api/snapshots/save', status_code=201)
async def save(request: Request):
    value = await data(request)
    if 'resultId' not in value and all(k in value for k in ('x', 'y', 'w', 'h')):
        result = await asyncio.to_thread(zoom, value)
        value['resultId'] = result['result_id']
    with ws.lock:
        identifier = value.get('resultId', ws.last_result)
        result = ws.results.get(identifier) if uuid_ok(identifier) else None
    if not result or result[0] < time.monotonic():
        bad(409, 'This comparison expired. Inspect it again before saving.')
    note = value.get('note')
    if note is not None and (not isinstance(note, str) or len(note) > 1000):
        bad(400, 'A note can contain up to 1000 characters.')
    try:
        *pair, ai, outcome = result[1]
        return await asyncio.to_thread(ws.vault.save_pair, *pair, note=note, ai_used=ai is not None, ai=ai, outcome=outcome)
    except (OSError, ValueError) as exc:
        bad(507, str(exc))


@app.post('/api/recording/start', status_code=202)
async def record_start(request: Request):
    value = await data(request)
    mode = value.get('mode', 'enhanced')
    if mode not in ('original', 'enhanced'):
        bad(400, 'Invalid recording mode.')
    return await asyncio.to_thread(start_recording, mode)


def start_recording(mode):
    with ws.lock:
        if os.getenv('FRAMESHIFT_FFMPEG') and not ffmpeg_executable():
            bad(503, 'The configured FFmpeg executable could not be found.')
        generation, _, _, error, reconnecting = ws.capture.status()
        if ws.active() or not ws.preview or ws.preview[0].generation != generation or ws.swapping or error or reconnecting or ws.capture.paused:
            bad(409, 'A ready source and idle recorder are required.')
        frame, enhanced, preview_revision = ws.preview
        if mode == 'enhanced' and (ws.original or preview_revision != ws.revision):
            # The last preview skipped filters; force the first enhanced sample
            # and cause the process thread to refresh even if the source paused.
            try:
                enhanced = enhance(frame.pixels, ws.filters, content_rect=frame.content_box,
                                   accelerated=ws.live_backend == 'opencl' and cv2.ocl.useOpenCL())
            except cv2.error:
                enhanced = enhance(frame.pixels, ws.filters, content_rect=frame.content_box)
            ws.revision += 1
        ws.recorder.start(frame.inspection if mode == 'original' else enhanced, ws.spec['label'],
                          mode=mode, frame_key=(frame.generation, frame.number))
        return ws.recorder.state


@app.post('/api/recording/stop')
def record_stop():
    ws.recorder.stop()
    return ws.recorder.state


@app.get('/api/vault')
def vault_list():
    return ws.vault.list()


@app.get('/api/vault/{kind}')
def vault_kind(kind: str):
    if kind not in ('snapshots', 'recordings'):
        bad(404, 'Unknown media type.')
    items = ws.vault.list()[kind]
    return [{**item, 'url': f'/storage/{kind}/{item["id"]}/' + ('recording.mp4' if kind == 'recordings' else 'enhanced.png')} for item in items]


@app.delete('/api/vault/{kind}/{identifier}', status_code=204)
def delete(kind: str, identifier: str):
    if kind not in ('snapshots', 'recordings') or not uuid_ok(identifier) or not ws.vault.remove(kind, identifier):
        bad(404, 'This item is no longer in the Vault.')
    return Response(status_code=204)


@app.api_route('/api/vault/{kind}/{identifier}/{name}', methods=['GET', 'HEAD'])
@app.api_route('/storage/{kind}/{identifier}/{name}', methods=['GET', 'HEAD'])
def asset(kind: str, identifier: str, name: str, download: str | None = None):
    path = ws.vault.asset(kind, identifier, name) if uuid_ok(identifier) else None
    if not path:
        bad(404, 'Saved media is not available.')
    return FileResponse(path, filename=name if download is not None else None)


@app.websocket('/ws/telemetry')
async def telemetry(socket: WebSocket):
    if not local_request(socket.headers):
        await socket.close(code=1008)
        return
    await socket.accept()
    try:
        while True:
            await socket.send_json(ws.state())
            try:
                message = await asyncio.wait_for(socket.receive(), 1)
                if message['type'] == 'websocket.disconnect':
                    return
            except TimeoutError:
                pass
    except (OSError, RuntimeError):
        return


@app.websocket('/ws/zoom')
async def zoom_stream(socket: WebSocket):
    if not local_request(socket.headers):
        await socket.close(code=1008)
        return
    await socket.accept()
    settings = None
    try:
        while True:
            try:
                message = await asyncio.wait_for(socket.receive(), .18 if settings else 60)
                if message['type'] == 'websocket.disconnect':
                    return
                raw = message.get('text') or ''
                value = json.loads(raw) if len(raw) <= 8192 else None
                settings = value if isinstance(value, dict) and value.get('action') != 'clear' and 'token' not in value else None
            except ValueError:
                settings = None
                await socket.send_json({'error': 'Send a zoom settings object or a clear action.'})
            except TimeoutError:
                pass
            if settings:
                try:
                    await socket.send_json(await asyncio.to_thread(zoom, settings, False))
                except HTTPException as error:
                    await socket.send_json({'error': error.detail})
                    settings = None
    except (OSError, RuntimeError):
        return


@app.get('/')
@app.get('/assets/{name}')
def ui(name: str = ''):
    path = STATIC / 'index.html' if not name else STATIC / 'assets' / name
    if (name and not re.fullmatch(r'[A-Za-z0-9_.-]+\.(?:js|css)', name)) or not path.is_file():
        bad(404, 'FrameShift’s browser files are missing. See the setup instructions in README.md.')
    return FileResponse(path, headers={'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'"})