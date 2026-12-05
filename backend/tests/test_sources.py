from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from time import monotonic, sleep

import cv2
import numpy as np

from backend.app import capture


def test_native_inspection_is_lossless_and_byte_bounded(monkeypatch):
    bgr = np.random.default_rng(7).integers(0, 256, (1080, 1920, 3), dtype=np.uint8)
    preview, native, rect, source = capture.prepare(bgr)
    assert preview.shape == (720, 1280, 3)
    assert rect == (0, 0, 1280, 720) and source == (1920, 1080)
    np.testing.assert_array_equal(native, bgr[..., ::-1])
    assert not native.flags.writeable and not preview.flags.writeable
    monkeypatch.setattr(capture, 'CAPTURE_BYTES', 2 * (preview.nbytes + native.nbytes))
    cap = capture.Capture({'kind': 'browser'})
    for _ in range(5):
        cap.receive(capture.prepare(bgr))
    assert [frame.number for frame in cap.through(5)] == [4, 5]
    assert cap.latest().inspection.shape == bgr.shape
    cap.pause()
    cap.resume()
    cap.receive(capture.prepare(bgr))
    assert cap.latest().number == 6 and cap.latest().temporal_epoch == 1
    assert cap.through(6) == [cap.latest()]


def wait_for(predicate, timeout=7):
    until = monotonic() + timeout
    while monotonic() < until:
        value = predicate()
        if value:
            return value
        sleep(.025)
    raise AssertionError('Timed out waiting for capture state')


def test_rtsp_allows_long_keyframe_intervals_without_extending_http_timeout(monkeypatch):
    opened = []
    monkeypatch.setattr(cv2, 'VideoCapture', lambda *args: opened.append(args))
    capture.Capture({'kind': 'network', 'target': 'rtsp://127.0.0.1/stream'})._open()
    capture.Capture({'kind': 'network', 'target': 'http://127.0.0.1/stream'})._open()
    for (_, backend, options), open_ms, read_ms in zip(
        opened, (capture.RTSP_TIMEOUT_MS, capture.OPEN_TIMEOUT_MS), (capture.RTSP_TIMEOUT_MS, capture.READ_TIMEOUT_MS), strict=True
    ):
        assert backend == cv2.CAP_FFMPEG
        assert options == [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, open_ms, cv2.CAP_PROP_READ_TIMEOUT_MSEC, read_ms]
    assert 5120 < capture.RTSP_TIMEOUT_MS < 8000


def test_synthetic_capture_budget_and_shutdown():
    producer = capture.Capture({'kind': 'synthetic'})
    producer.start()
    try:
        first = wait_for(producer.latest)
        started = monotonic()
        def after_thirty_frames():
            frame = producer.latest()
            return frame if frame and frame.number-first.number >= 30 else None

        last = wait_for(after_thirty_frames, 1.3)
        assert (last.number-first.number)/(monotonic()-started) >= 25
        assert last.pixels.shape == (720, 1280, 3)
        assert len(producer.through(last.number)) == 8
    finally:
        producer.stop()
    assert not producer._thread.is_alive()


def test_http_dropout_reconnects_in_new_generation(monkeypatch):
    monkeypatch.setattr(capture, 'RECONNECT_SECONDS', .15)
    sending = Event()
    sending.set()
    encoded = cv2.imencode('.jpg', np.full((180, 320, 3), 60, np.uint8))[1].tobytes()

    class Stream(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if not sending.is_set():
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'multipart/x-mixed-replace; boundary=frame')
            self.end_headers()
            try:
                while sending.is_set():
                    self.wfile.write(b'--frame\r\nContent-Type: image/jpeg\r\nContent-Length: '
                                     + str(len(encoded)).encode() + b'\r\n\r\n' + encoded + b'\r\n')
                    sleep(.02)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Stream)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    source = capture.Capture({'kind': 'network', 'target': f'http://127.0.0.1:{server.server_port}/video'})
    source.start()
    try:
        first = wait_for(source.latest)
        sending.clear()
        wait_for(lambda: source.status()[-1])
        generation, latest, count, error, _ = source.status()
        assert generation != first.generation and latest is None and count == 0 and error is None
        sending.set()
        restored = wait_for(source.latest)
        assert restored.generation == generation
        assert all(frame.generation == generation for frame in source.through(restored.number))
    finally:
        sending.clear()
        source.stop(timeout=6)
        server.shutdown()
        server.server_close()
        thread.join()
    assert not source._thread.is_alive()