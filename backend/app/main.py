"""FrameShift's OpenCV service and compatibility API."""
import asyncio
import base64
from collections import deque
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import re
from threading import Event, Lock, Thread
import tempfile
import time
from urllib.parse import unquote, urlsplit
from uuid import UUID, uuid4

import cv2
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from .capture import Capture, devices
from .enhance import enhance
from .recorder import Recorder, ffmpeg_executable, recording_codec
from .upscaler import compare
from .vault import Vault

DEFAULTS = {'denoise': .35, 'brightness': 1.15, 'contrast': 2.0, 'sharpen': .25, 'autoWB': False}
SYNTHETIC = {'kind': 'synthetic', 'label': 'Synthetic Night Demo'}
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


def frame_info(frame):
    h, w = frame.pixels.shape[:2]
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
        self.spec = SYNTHETIC.copy()
        self.capture = Capture(self.spec)
        self.preview = None
        self.delivered = deque(maxlen=8)
        self.swapping = False
        self.pins = {}
        self.results = {}
        self.last_result = None
        self.uploads = {}
        self.upload_dir = tempfile.TemporaryDirectory(prefix='frameshift-import-')
        self.zoom_lock = Lock()
        self.upload_lock = asyncio.Lock()
        self.frames = 0
        self.tier_ms = 0.
        self.rate = 0.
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
            frame = capture.latest()
            if frame is None or (frame.generation, frame.number, revision) == key:
                continue
            key = frame.generation, frame.number, revision
            now = time.monotonic()
            history = previous.pixels if previous and previous.generation == frame.generation and 0 < frame.number - previous.number <= 3 else None
            try:
                pixels = enhance(frame.pixels, filters, history)
            except (cv2.error, ValueError):
                continue
            previous = frame
            with self.lock:
                if capture is not self.capture or capture.generation != frame.generation:
                    continue
                self.preview = frame, pixels, revision
                self.frames += 1
                self.tier_ms = (time.monotonic() - now) * 1000
                count += 1
                if now - interval >= 1:
                    self.rate = count / (now - interval)
                    interval, count = now, 0
                if not capture.paused and not capture.error:
                    self.recorder.push(pixels)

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
            state = 'reconnecting' if reconnecting else 'disconnected' if error else 'paused' if cap.paused else 'live' if ready else 'starting'
            return dict(connected=ready, source=spec['label'], generation=generation,
                        kind=spec['kind'], sourceState=state, buffer=count, recorder=recorder, filters=self.filters,
                        original=self.original, **({'sourceError': error[:512]} if error else {}),
                        source_type='ip' if spec['kind'] == 'network' else spec['kind'], source_label=spec['label'],
                        input_fps=round(cap.fps, 1), processed_fps=round(self.rate, 1) if ready else 0,
                        tier1_ms=round(self.tier_ms, 1) if ready else 0, recording=self.active(), active_segment=recorder.get('activeSegment'),
                        recordingCodec=recording_codec(),
                        buffer_frames=count, onnx_ready=model_ready())

    def switch(self, spec):
        with self.lock:
            if self.swapping or self.active():
                bad(409, 'Finish recording or the current source change first.')
            self.swapping = True
        candidate = None
        committed = False
        try:
            candidate = Capture(spec)
            candidate.start()
            end = time.monotonic() + 8
            while not candidate.latest() and not candidate.error and time.monotonic() < end:
                time.sleep(.025)
            if not candidate.latest():
                bad(503, 'Could not open the source. Check that it is available and readable.')
            with self.lock:
                old, self.capture = self.capture, candidate
                self.spec, self.preview = spec, None
                self.delivered.clear()
                self.pins.clear()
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


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware, allow_origins=['http://localhost:5173', 'http://127.0.0.1:5173'],
                   allow_methods=['GET', 'POST', 'PATCH', 'DELETE'], allow_headers=['Content-Type', 'X-FrameShift-Request', 'X-Filename'])


@app.exception_handler(HTTPException)
async def errors(_, exc):
    return JSONResponse({'error': str(exc.detail)}, status_code=exc.status_code)


@app.middleware('http')
async def loopback(request, call_next):
    host = request.headers.get('host', '')
    origin = request.headers.get('origin')
    local = re.fullmatch(r'(?:127\.0\.0\.1|localhost)(?::\d+)?', host)
    if not local or (origin and origin not in {f'http://{host}', 'http://localhost:5173', 'http://127.0.0.1:5173'}) or request.headers.get('sec-fetch-site') == 'cross-site':
        return JSONResponse({'error': 'Use a localhost connection.'}, status_code=403)
    if request.method not in ('GET', 'HEAD', 'OPTIONS') and (origin or request.headers.get('sec-fetch-mode')) and request.headers.get('x-frameshift-request') != '1':
        return JSONResponse({'error': 'FrameShift request header required.'}, status_code=403)
    response = await call_next(request)
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'no-referrer'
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
        original = ws.original
    return binary({**frame_info(frame), 'paintedAt': time.time_ns() // 1_000_000, 'original': original, 'revision': revision},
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
    return dict(denoise_strength=f['denoise'], gamma=f['brightness'], clahe_clip=f['contrast'], sharpen=f['sharpen'], auto_white_balance=f['autoWB'], bypass_all=ws.original)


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
    if not isinstance(new, dict) or (ui and not {'denoise', 'brightness', 'contrast'} <= new.keys()):
        bad(400, 'Invalid filters.')
    intervals = {'denoise': (0, 1), 'brightness': (.5, 2.2), 'contrast': (0, 4), 'sharpen': (0, 1)}
    for key, val in new.items():
        if key == 'autoWB' and type(val) is bool:
            continue
        if key not in intervals or type(val) not in (int, float) or not intervals[key][0] <= val <= intervals[key][1]:
            bad(400, 'Invalid filter settings.')
    with ws.lock:
        original = value.get('original' if ui else 'bypass_all', ws.original)
        if type(original) is not bool:
            bad(400, 'Invalid preview mode.')
        ws.filters = {**ws.filters, **new}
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
    if kind == 'synthetic':
        spec = SYNTHETIC.copy()
    elif kind == 'file' and isinstance(target, str):
        source = ws.uploads.get(target) or next((v for v in reversed(list(ws.uploads.values())) if v[1] == target), None)
        if not source:
            bad(404, 'Choose an imported video first.')
        spec.update(target=str(source[0]), label=source[1], loop=value.get('loop', value.get('loop_file', True)) is True)
    elif kind == 'usb':
        camera = next((d for d in await asyncio.to_thread(devices) if d['id'] == target), None)
        if not camera:
            bad(404, 'Choose an available camera.')
        spec['label'] = camera['label']
    elif kind in ('ip', 'network') and isinstance(target, str) and len(target) < 2048:
        try:
            url = urlsplit(target)
            if url.scheme not in ('http', 'https', 'rtsp') or not url.hostname or url.fragment or re.search(r'[\x00-\x20]', target):
                raise ValueError()
            port = f':{url.port}' if url.port else ''
        except ValueError:
            bad(400, 'Enter an RTSP, HTTP, or HTTPS stream URL.')
        spec.update(kind='network', label=f'{url.scheme.upper()} · {url.hostname}{port}')
    else:
        bad(400, 'Choose a supported source type.')
    result = await asyncio.to_thread(ws.switch, spec)
    frame = ws.capture.latest()
    return {**result, 'status': 'connected', 'target': spec.get('target', '') if kind == 'usb' else spec['label'],
            'resolution': list(reversed(frame.pixels.shape[:2])) if frame else None, 'fps': result['input_fps']}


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
        remember(ws.pins, token, (frame, cap.through(number), ws.spec['label']), 120)
        return {'token': token}


def roi(value, frame, exact):
    source = value.get('box') if exact else value
    keys = ('x', 'y', 'width', 'height') if exact else ('x', 'y', 'w', 'h')
    window = [source.get(key) for key in keys] if isinstance(source, dict) else []
    if len(window) != 4 or any(type(v) not in (float, int) or not -1_000_000 <= v <= 1_000_000 for v in window):
        bad(400, 'Invalid crop.')
    h, w = frame.pixels.shape[:2]
    x, y, rw, rh = window if exact else [n * extent for n, extent in zip(window, (w, h, w, h))]
    x, y = max(0, min(w-1, int(x))), max(0, min(h-1, int(y)))
    minimum = 1 if exact else 32
    return dict(x=x, y=y, width=min(w-x, 320, max(minimum, int(rw))), height=min(h-y, 320, max(minimum, int(rh))))


def zoom(value, retain=True):
    started = time.monotonic()
    exact = 'token' in value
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
    box = roi(value, frame, exact)
    mode = value.get('mode', 'single' if exact else 'mfsr')
    scale = value.get('scale', 4)
    count = value.get('frames_to_fuse', 8)
    if mode not in ('single', 'multi', 'mfsr', 'mfsr_ai') or type(scale) is not int or scale not in (2, 3, 4) or type(count) is not int or not 1 <= count <= 8:
        bad(400, 'Invalid detail settings.')
    if mode == 'mfsr_ai' and not model_ready():
        bad(409, 'Install the optional ONNX model and CPU runtime to enable AI zoom.')
    if not ws.zoom_lock.acquire(blocking=False):
        bad(503, 'Detail processing is busy. Try again.')
    try:
        raw, baseline, enhanced, used = compare(frame, neighbors[-count:], box, filters, 'single' if mode == 'single' else 'multi', scale)
        if mode == 'mfsr_ai':
            from .upscaler_onnx import upscale as ai_upscale
            try:
                enhanced = ai_upscale(cv2.resize(enhanced, (box['width'], box['height']), interpolation=cv2.INTER_AREA), MODEL, scale)
            except (ValueError, RuntimeError, OSError):
                bad(503, 'The optional AI model could not process this crop. Check model compatibility or turn off AI Zoom.')
    finally:
        ws.zoom_lock.release()
    identifier = str(uuid4())
    meta = frame_info(frame)
    with ws.lock:
        if ws.capture.generation != frame.generation:
            bad(409, 'The source changed. Select a fresh frame.')
        if retain:
            remember(ws.results, identifier, (meta, source, box, filters, used, raw, baseline, enhanced, mode == 'mfsr_ai'), 600)
            ws.last_result = identifier
    elapsed = round((time.monotonic()-started)*1000,1)
    if exact:
        return binary({**meta, 'box': box, 'scale': scale, 'framesUsed': used, 'resultId': identifier, 'aiUsed': mode == 'mfsr_ai', 'processingMs': elapsed}, baseline, enhanced)
    return dict(raw_crop_b64=png(baseline), enhanced_crop_b64=png(enhanced), source_box_px=list(box.values()), **({'result_id': identifier} if retain else {}),
                output_size_px=[box['width']*scale, box['height']*scale], frames_aligned=used, mode_used=mode,
                ai_hallucination_warning=mode == 'mfsr_ai', processing_ms=elapsed)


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
        return await asyncio.to_thread(ws.vault.save_pair, *result[1][:-1], note, result[1][-1])
    except (OSError, ValueError) as exc:
        bad(507, str(exc))


@app.post('/api/recording/start', status_code=202)
def record_start():
    with ws.lock:
        if os.getenv('FRAMESHIFT_FFMPEG') and not ffmpeg_executable():
            bad(503, 'The configured FFmpeg executable could not be found.')
        generation, _, _, error, reconnecting = ws.capture.status()
        if ws.active() or not ws.preview or ws.preview[0].generation != generation or ws.swapping or error or reconnecting or ws.capture.paused:
            bad(409, 'A ready source and idle recorder are required.')
        ws.recorder.start(ws.preview[1], ws.spec['label'])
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
    allowed = {'snapshots': {'raw_crop.png', 'original_preview.png', 'enhanced.png', 'meta.json'}, 'recordings': {'recording.mp4', 'meta.json'}}
    path = ws.vault.asset(kind, identifier, name) if uuid_ok(identifier) and name in allowed.get(kind, ()) else None
    if not path:
        bad(404, 'Saved media is not available.')
    return FileResponse(path, filename=name if download is not None else None)


@app.websocket('/ws/telemetry')
async def telemetry(socket: WebSocket):
    host = socket.headers.get('host', '')
    if not re.fullmatch(r'(?:127\.0\.0\.1|localhost)(?::\d+)?', host) or socket.headers.get('origin') not in (None, f'http://{host}', 'http://localhost:5173', 'http://127.0.0.1:5173'):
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
    host = socket.headers.get('host', '')
    if not re.fullmatch(r'(?:127\.0\.0\.1|localhost)(?::\d+)?', host) or socket.headers.get('origin') not in (None, f'http://{host}', 'http://localhost:5173', 'http://127.0.0.1:5173'):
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
        bad(404, 'UI build missing. Run pnpm build.')
    return FileResponse(path, headers={'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'"})