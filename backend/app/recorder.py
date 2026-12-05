"""Record the latest enhanced RGB frame at a fixed cadence, off the capture thread."""

from dataclasses import dataclass, field
import os
import selectors
import shutil
import signal
import subprocess
from threading import Event, Lock, Thread
import time

import cv2
import numpy as np

from .vault import Vault, VaultQuotaError


FPS = 25
SEGMENT_FRAMES = FPS * 5 * 60
STALE_TIMEOUT = 1.5
WRITE_TIMEOUT = 1.5
STARTUP_TIMEOUT = 3.0
PROGRESS_TIMEOUT = 3.0
FINALIZE_TIMEOUT = 8


def _now_ms():
    return time.time_ns() // 1_000_000


def _valid_rgb(pixels):
    return (isinstance(pixels, np.ndarray) and pixels.dtype == np.uint8 and pixels.ndim == 3
            and 1 <= max(pixels.shape[:2]) <= 4096 and 1 <= min(pixels.shape[:2]) <= 2160 and pixels.shape[2] == 3)


def _quota_limit(capacity):
    # FFmpeg checks -fs between packets and writes the trailer after that check.
    return max(1, capacity - min(1024 ** 2, max(512, capacity // 4)))


def _file_size(path):
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def ffmpeg_executable():
    return shutil.which(os.getenv('FRAMESHIFT_FFMPEG') or 'ffmpeg')


def recording_codec():
    return 'h264' if ffmpeg_executable() or os.getenv('FRAMESHIFT_FFMPEG') else 'mp4v'


@dataclass
class _Session:
    source: str
    shape: tuple[int, int, int]
    started_at: int
    latest: tuple[float, bytes, object]
    mode: str
    stopping: Event = field(default_factory=Event)
    error: str | None = None
    thread: Thread | None = None


class _Encoder:
    def __init__(self, path, shape, limit, mode='enhanced'):
        h, w, _ = shape
        pad = ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2'] if w % 2 or h % 2 else []
        self._args = [os.getenv('FRAMESHIFT_FFMPEG') or 'ffmpeg',
                      '-hide_banner', '-loglevel', 'error', '-xerror', '-nostats', '-nostdin',
                      '-stats_period', '0.25', '-progress', 'pipe:1', '-filter_threads', '1',
                      '-f', 'rawvideo', '-probesize', '32', '-analyzeduration', '0',
                      '-pixel_format', 'rgb24', '-video_size', f'{w}x{h}',
                      '-framerate', str(FPS), '-i', 'pipe:0', '-an', *pad,
                      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '2',
                      '-crf', '16' if mode == 'original' else '20',
                      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-flush_packets', '1',
                      '-fs', str(limit), '-f', 'mp4', str(path)]
        self.frames = 0
        self._line = b''
        self._details = b''

    def __enter__(self):
        environment = dict(os.environ)
        environment.pop('FFREPORT', None)
        self._proc = subprocess.Popen(self._args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.STDOUT, bufsize=0, shell=False, start_new_session=True, env=environment)
        self._input = self._proc.stdin
        self._output = self._proc.stdout
        try:
            os.set_blocking(self._input.fileno(), False)
            os.set_blocking(self._output.fileno(), False)
        except OSError:
            self.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *_):
        try:
            if self._proc.poll() is None:
                try:
                    os.killpg(self._proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self._proc.wait(timeout=2)
        finally:
            self._input.close()
            self._output.close()

    def poll(self):
        # Progress and diagnostics share a pipe. Drain in bounded chunks so
        # neither a noisy encoder nor a partial line can grow memory unboundedly.
        for _ in range(4):
            try:
                data = os.read(self._output.fileno(), 4096)
            except BlockingIOError:
                break
            if not data:
                break
            *lines, self._line = (self._line + data).split(b'\n')
            self._line = self._line[-256:]
            for line in lines:
                key, _, value = line.partition(b'=')
                if key == b'frame' and (v := value.strip()).isdigit() and len(v) <= 8:
                    self.frames = int(v)
                elif b'=' not in line:
                    self._details = (self._details + line + b'\n')[-1024:]
        return self._proc.poll()

    def write(self, pixels, timeout):
        deadline = time.monotonic() + timeout
        pending = memoryview(pixels)
        fd = self._input.fileno()
        with selectors.DefaultSelector() as selector:
            selector.register(fd, selectors.EVENT_WRITE)
            while pending:
                if self.poll() is not None:
                    raise BrokenPipeError('FFmpeg exited before accepting the frame.')
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('Recording stopped because the encoder could not keep up.')
                try:
                    pending = pending[os.write(fd, pending):]
                except BlockingIOError:
                    selector.select(min(remaining, .02))

    def finish(self):
        self._input.close()
        deadline = time.monotonic() + FINALIZE_TIMEOUT
        while (code := self.poll()) is None:
            if time.monotonic() >= deadline:
                raise TimeoutError('FFmpeg timed out finalizing the recording.')
            time.sleep(.01)
        self.poll()  # Drain final progress after process exit.
        return code

    def reason(self, code):
        detail = (self._details + self._line).decode(errors='replace').strip()
        return detail or f'FFmpeg exited ({code}, {self.frames} encoded frames).'


class _OpenCVEncoder:
    """Offline fallback when FFmpeg is not installed (not all browsers play mp4v)."""
    def __init__(self, path, shape, limit, mode='enhanced'):
        self.path, self.shape, self.limit = path, shape, limit
        self.frames = 0
        height, width, _ = shape
        self.size = (width + width % 2, height + height % 2)

    def __enter__(self):
        self.writer = cv2.VideoWriter(str(self.path), cv2.VideoWriter_fourcc(*'mp4v'), FPS, self.size)
        if not self.writer.isOpened():
            self.writer.release()
            raise OSError('OpenCV could not start MP4 recording. Install FFmpeg with libx264.')
        return self

    def __exit__(self, *_):
        self.writer.release()

    def poll(self):
        return 0 if self.frames and _file_size(self.path) >= self.limit else None

    def write(self, pixels, _timeout):
        rgb = np.frombuffer(pixels, dtype=np.uint8).reshape(self.shape)
        image = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        pad_w, pad_h = self.size[0]-image.shape[1], self.size[1]-image.shape[0]
        if pad_w or pad_h:
            image = cv2.copyMakeBorder(image, 0, pad_h, 0, pad_w, cv2.BORDER_CONSTANT)
        self.writer.write(image)
        self.frames += 1

    def finish(self):
        self.writer.release()
        video = cv2.VideoCapture(str(self.path), cv2.CAP_FFMPEG)
        try:
            if not video.read()[0] or round(video.get(cv2.CAP_PROP_FRAME_COUNT)) != self.frames:
                raise OSError('OpenCV did not finalize a playable MP4.')
        finally:
            video.release()
        return 0

    def reason(self, code):
        return f'OpenCV could not finish the MPEG-4 segment ({code}).'


class Recorder:
    def __init__(self, vault: Vault):
        self._vault = vault
        self._lock = Lock()
        self._session: _Session | None = None
        self._status = {'phase': 'idle'}

    @property
    def state(self) -> dict:
        with self._lock:
            return self._status.copy()

    @property
    def mode(self):
        with self._lock:
            return self._session.mode if self._session is not None else None

    def start(self, pixels: np.ndarray, source: str, *, mode='enhanced', frame_key=None) -> None:
        if not _valid_rgb(pixels) or not isinstance(source, str) or mode not in ('enhanced', 'original'):
            raise ValueError('Invalid recording frame or source.')
        with self._lock:
            if self._session is not None:
                raise RuntimeError(f"Recording cannot start while {self._status['phase']}.")
            first = time.monotonic(), pixels.tobytes(), frame_key if frame_key is not None else object()
            session = _Session(source, pixels.shape, _now_ms(), first, mode)
            session.thread = Thread(target=self._run, args=(session, first), daemon=True,
                                    name='frameshift-recorder')
            self._session = session
            self._status = {'phase': 'starting', 'startedAt': session.started_at, 'mode': mode}
            try:
                session.thread.start()
            except RuntimeError as exc:
                self._session = None
                self._status = {'phase': 'failed', 'startedAt': session.started_at, 'error': str(exc)}
                raise

    def push(self, pixels: np.ndarray, *, frame_key=None) -> None:
        with self._lock:
            session = self._session
            if session is None or session.stopping.is_set():
                return
            if not _valid_rgb(pixels) or pixels.shape != session.shape:
                self._request_stop(session, 'The recording source or frame dimensions changed.')
                return
        # Take ownership without holding the state lock. Replace the slot rather
        # than queueing up work when the source is faster than the encoder.
        sample = time.monotonic(), pixels.tobytes(), frame_key if frame_key is not None else object()
        with self._lock:
            if self._session is session and not session.stopping.is_set() and sample[0] >= session.latest[0]:
                session.latest = sample

    def stop(self) -> None:
        with self._lock:
            session = self._session
            if session is None:
                return
            self._request_stop(session)
        session.thread.join()

    def _request_stop(self, session, error=None):
        """Request stop while holding the state lock."""
        session.error = session.error or error
        self._status = {'phase': 'finalizing', 'startedAt': session.started_at, 'mode': session.mode}
        session.stopping.set()

    def _run(self, session, first):
        initial = True
        try:
            # A stop during startup still saves the initial frame.
            while initial or not session.stopping.is_set():
                with self._vault._recording_stage() as path:
                    with self._lock:
                        if not initial and session.stopping.is_set():
                            break
                        sample = first if initial else session.latest
                    created_at = session.started_at if initial else _now_ms()
                    frames, encoder_codec, repeats = self._segment(session, path, sample)
                    self._vault._commit_recording(path, session.source, created_at, frames * (1000 // FPS), encoder_codec,
                                                  mode=session.mode, framesWritten=frames, repeatedFrames=repeats)
                initial = False
                first = None
        except Exception as exc:
            with self._lock:
                message = str(exc) or 'The recording failed.'
                if session.error != message:
                    session.error = f'{session.error} {message}' if session.error else message
        finally:
            with self._lock:
                self._status = ({'phase': 'failed', 'startedAt': session.started_at, 'error': session.error[:512]}
                                if session.error else {'phase': 'idle'})
                self._session = None

    def _segment(self, session, path, first):
        capacity = self._vault._recording_capacity(path)
        if not capacity:
            raise VaultQuotaError()
        limit = _quota_limit(capacity)
        submitted = 0
        repeats = []
        last_key = None
        codec = recording_codec()
        encoder_cls = _Encoder if codec == 'h264' else _OpenCVEncoder
        with encoder_cls(path, session.shape, limit, session.mode) as encoder:
            epoch = last_progress = time.monotonic()
            next_check = epoch + .5
            encoded = 0
            while submitted < SEGMENT_FRAMES and encoder.poll() is None:
                due = epoch + submitted / FPS
                if submitted and session.stopping.wait(max(0, due - time.monotonic())):
                    break
                now = time.monotonic()
                if encoder.frames > encoded:
                    encoded, last_progress = encoder.frames, now
                failure = None
                with self._lock:
                    received, latest, sample_key = session.latest
                    if submitted and now - received > STALE_TIMEOUT:
                        failure = 'Recording stopped because the source stopped sending fresh frames.'
                if now - due > WRITE_TIMEOUT or now - last_progress > PROGRESS_TIMEOUT:
                    failure = 'Recording stopped because the encoder could not keep up.'
                if not failure and now >= next_check:
                    next_check = now + .5
                    capacity = self._vault._recording_capacity(path)
                    if not capacity or _file_size(path) >= min(limit, _quota_limit(capacity)):
                        failure = str(VaultQuotaError())
                if failure:
                    with self._lock:
                        self._request_stop(session, failure)
                    break
                try:
                    encoder.write(latest if submitted else first[1], WRITE_TIMEOUT if submitted else STARTUP_TIMEOUT)
                except BrokenPipeError:
                    break  # An FFmpeg -fs hit can close the pipe with a playable prefix.
                if not submitted:
                    # Starting FFmpeg is not part of the clip clock. Do not try
                    # to encode a catch-up burst before the pipe is even ready.
                    epoch = last_progress = time.monotonic()
                    sample_key = first[2]
                repeats.append(sample_key == last_key)
                last_key = sample_key
                submitted += 1
                with self._lock:
                    if submitted == 1 and self._status['phase'] != 'finalizing':
                        self._status = {'phase': 'recording', 'startedAt': session.started_at, 'mode': session.mode,
                                        'activeSegment': path.parent.name.removeprefix('.pending-')}
            code = encoder.finish()
            if code == 0 and 0 < encoder.frames <= submitted:
                if _file_size(path) >= limit:
                    with self._lock:
                        self._request_stop(session, str(VaultQuotaError()))
                    return encoder.frames, codec, sum(repeats[:encoder.frames])
                if encoder.frames == submitted:
                    return encoder.frames, codec, sum(repeats)
            raise OSError(f'Recording failed: {encoder.reason(code)}')