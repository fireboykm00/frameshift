import json
import os
from pathlib import Path
from time import monotonic, sleep
from uuid import uuid4

import cv2
from fastapi.testclient import TestClient
import numpy as np
import pytest

from backend.app import main
from backend.app.capture import synthetic


def test_exact_browser_frames_and_documented_api(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    origin = 'http://127.0.0.1:8000'
    with TestClient(main.app, base_url=origin) as client:
        assert client.post('/api/recording/start', headers={'Origin': origin}).status_code == 403
        assert client.get('/api/health', headers={'Origin': 'https://unrelated.invalid'}).status_code == 403
        until = monotonic() + 3
        while not client.get('/api/health').json()['connected'] and monotonic() < until:
            sleep(.025)
        view = client.get('/api/preview')
        assert view.status_code == 200
        meta = json.loads(view.headers['x-frameshift'])
        key = {k: meta[k] for k in ('generation', 'frame')}
        pin = client.post('/api/pin', json=key)
        assert pin.status_code == 200
        box = {'x': 28, 'y': 33, 'width': 40, 'height': 24}
        comparison = client.post('/api/zoom/enhance', json={'token': pin.json()['token'], 'key': key, 'box': box, 'mode': 'single'})
        assert comparison.status_code == 200
        result = json.loads(comparison.headers['x-frameshift'])
        assert result['frame'] == key['frame']
        saved = client.post('/api/snapshots/save', json={'resultId':result['resultId']})
        assert saved.status_code == 201
        item = saved.json()
        path = f'/api/vault/snapshots/{item["id"]}'
        def decode(name):
            response = client.get(f'{path}/{name}.png')
            assert response.status_code == 200
            return cv2.cvtColor(cv2.imdecode(np.frombuffer(response.content, np.uint8), cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGBA)
        expected = synthetic(key['frame'])[33:57, 28:68]
        assert np.array_equal(decode('raw_crop')[..., :3], expected)
        assert comparison.content == decode('original_preview').tobytes() + decode('enhanced').tobytes()
        second = client.post('/api/zoom/enhance', json={'token': pin.json()['token'], 'key': key, 'box': box, 'mode': 'single', 'scale': 3})
        second_meta = json.loads(second.headers['x-frameshift'])
        assert second_meta['scale'] == 3 and second_meta['frame'] == key['frame'] and second_meta['processingMs'] >= 0
        assert len(second.content) == 2 * 40 * 24 * 3**2 * 4
        raw_download = client.get(f'{path}/raw_crop.png?download=1')
        assert raw_download.headers['content-disposition'].startswith('attachment;')
        scaled = client.post('/api/zoom/enhance', json={'x':.1, 'y':.2, 'w':.15, 'h':.1, 'scale':2, 'mode':'mfsr', 'frames_to_fuse':3})
        assert scaled.status_code == 200 and scaled.json()['raw_crop_b64'].startswith('data:image/png;base64,')
        assert client.get('/api/filters').json()['gamma'] > 0
        with client.websocket_connect('ws://127.0.0.1:8000/ws/telemetry') as socket:
            assert socket.receive_json()['source_type'] == 'synthetic'
        assert client.post('/api/zoom/enhance', json={'token':str(uuid4()),'key':key,'box':box}).status_code == 409
    with TestClient(main.app, base_url=origin) as client:
        assert client.get('/api/vault').json()['snapshots'][0]['id'] == item['id']
        assert client.delete(path).status_code == 204
        assert client.get(f'{path}/enhanced.png').status_code == 404


def test_normalized_snapshot_and_zoom_socket(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    with TestClient(main.app, base_url='http://127.0.0.1:8000') as client:
        deadline = monotonic() + 4
        while not client.get('/api/health').json()['connected'] and monotonic() < deadline:
            sleep(.025)
        roi = dict(x=.1, y=.2, w=.1, h=.1, scale=2, mode='single')
        with client.websocket_connect('ws://127.0.0.1:8000/ws/zoom') as socket:
            socket.send_json(roi)
            result = socket.receive_json()
            assert result['output_size_px'] == [256, 144]
            assert result['enhanced_crop_b64'].startswith('data:image/png;base64,')
            socket.send_json({'action': 'clear'})
        snapshot = client.post('/api/snapshots/save', json={**roi, 'note': 'Camera test'})
        assert snapshot.status_code == 201 and snapshot.json()['note'] == 'Camera test' and snapshot.json()['scale'] == 2


@pytest.mark.skipif(not os.getenv('FRAMESHIFT_TEST_ONNX'), reason='Set FRAMESHIFT_TEST_ONNX to test real CPU inference')
def test_real_optional_ai_zoom(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    monkeypatch.setattr(main, 'MODEL', Path(os.environ['FRAMESHIFT_TEST_ONNX']))
    with TestClient(main.app, base_url='http://127.0.0.1:8000') as client:
        deadline = monotonic() + 4
        while not client.get('/api/health').json()['connected'] and monotonic() < deadline:
            sleep(.025)
        assert client.get('/api/health').json()['onnx_ready']
        result = client.post('/api/zoom/enhance', json=dict(x=.35, y=.55, w=.06, h=.06, scale=3, mode='mfsr_ai'))
        assert result.status_code == 200 and result.json()['ai_hallucination_warning']
        saved = client.post('/api/snapshots/save', json={'resultId': result.json()['result_id']})
        assert saved.status_code == 201 and saved.json()['aiUsed'] is True and saved.json()['scale'] == 3