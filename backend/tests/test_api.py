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


@pytest.fixture
def fixture_feed(monkeypatch):
    # The deterministic image generator remains available to tests, not the source API.
    monkeypatch.setattr(main, 'EMPTY', {'kind': 'synthetic', 'label': 'Test frames'})


def test_blank_start_and_browser_lifecycle(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    with TestClient(main.app, base_url='http://localhost:8000') as client:
        health = client.get('/api/health').json()
        assert health['kind'] == 'none' and health['sourceState'] == 'idle'
        assert client.get('/api/preview').status_code == 204
        presets = health['presets']
        assert health['filters'] == presets['natural']
        assert client.patch('/api/filters', json={'preset': 'low-light'}).json()['filters'] == presets['low-light']
        assert client.patch('/api/filters', json={'preset': 'natural'}).json()['filters'] == health['filters']
        response = client.patch('/api/filters', json={'filters': {'exposure': .65, 'greenSaturation': 78}})
        assert response.json()['filters']['greenSaturation'] == 78
        assert client.get('/api/filters').json()['filters']['exposure'] == .65
        for invalid in ({'exposure': 3}, {'temperature': True}, {'blueHue': -101}, {'turquoiseHue': 0}):
            assert client.patch('/api/filters', json={'filters': invalid}).status_code == 400
        assert client.patch('/api/filters', json={'preset': 'natural'}).json()['filters'] == health['filters']
        assert client.post('/api/sources/connect', json={'kind': 'synthetic'}).status_code == 400
        payload = cv2.imencode('.jpg', np.full((180, 320, 3), 61, np.uint8))[1].tobytes()
        headers = {'content-type': 'image/jpeg'}
        assert client.post('/api/sources/browser', content=b'oops', headers=headers).status_code == 400
        assert client.post('/api/sources/browser', content=b'x' * (512 * 1024 + 1), headers=headers).status_code == 413
        result = client.post('/api/sources/browser', content=payload, headers=headers)
        assert result.status_code == 200
        generation = result.json()['generation']
        assert client.post(f'/api/sources/browser?generation={generation}', content=payload, headers=headers).status_code == 204
        deadline = monotonic() + 3
        while not client.get('/api/health').json()['connected'] and monotonic() < deadline:
            sleep(.02)
        view = client.get('/api/preview')
        assert view.status_code == 200 and view.headers['content-type'] == 'application/octet-stream'
        assert json.loads(view.headers['x-frameshift'])['generation'] == generation
        assert client.post('/api/sources/disconnect', json={'generation': str(uuid4())}).status_code == 409
        assert client.post('/api/sources/disconnect', json={'generation': generation}).json()['kind'] == 'none'
        assert client.post(f'/api/sources/browser?generation={generation}', content=payload, headers=headers).status_code == 409


def test_delivered_frame_remains_pinnable_after_capture_evicts_it(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    headers = {'content-type': 'image/png'}
    with TestClient(main.app, base_url='http://127.0.0.1:8000') as client:
        first = None
        for number in range(1, 11):
            original = np.full((18, 32, 3), number, dtype=np.uint8)
            encoded = cv2.imencode('.png', original)[1].tobytes()
            result = client.post('/api/sources/browser' + (f'?generation={first["generation"]}' if first else ''),
                                 content=encoded, headers=headers)
            assert result.status_code == (204 if first else 200)
            deadline = monotonic() + 3
            while monotonic() < deadline:
                view = client.get('/api/preview')
                if view.status_code == 200:
                    meta = json.loads(view.headers['x-frameshift'])
                    if meta['frame'] == number:
                        break
                sleep(.02)
            else:
                pytest.fail(f'Preview never delivered frame {number}')
            if first is None:
                first = {k: meta[k] for k in ('frame', 'generation')}
        assert main.ws.capture.find(first['frame']) is None
        pin = client.post('/api/pin', json=first)
        assert pin.status_code == 200
        comparison = client.post('/api/zoom/enhance', json={'token': pin.json()['token'], 'key': first,
                                 'box': {'x': 0, 'y': 0, 'width': 40, 'height': 40}, 'scale': 1})
        assert comparison.status_code == 200
        assert comparison.content[:4] == bytes((1, 1, 1, 255))


def test_native_roi_maps_letterboxing_and_falls_back_without_ai(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    monkeypatch.setattr(main, 'MODEL', tmp_path / 'unavailable.onnx')
    original = np.random.default_rng(12).integers(0, 256, (320, 192, 3), dtype=np.uint8)
    # Use PNG here to test source-pixel identity, independent of JPEG losses.
    ok, encoded = cv2.imencode('.png', original)
    assert ok
    with TestClient(main.app, base_url='http://127.0.0.1:8000') as client:
        result = client.post('/api/sources/browser', content=encoded.tobytes(), headers={'content-type': 'image/png'})
        assert result.status_code == 200
        deadline = monotonic() + 4
        while not client.get('/api/health').json()['connected'] and monotonic() < deadline:
            sleep(.02)
        view = client.get('/api/preview')
        assert view.status_code == 200
        meta = json.loads(view.headers['x-frameshift'])
        content = meta['contentBox']
        key = {k: meta[k] for k in ('generation', 'frame')}
        pin = client.post('/api/pin', json=key).json()['token']
        box = {'x': content['x'], 'y': content['y'], 'width': 80, 'height': 80}
        response = client.post('/api/zoom/enhance', json={'token': pin, 'key': key, 'box': box, 'scale': 1, 'mode': 'mfsr_ai'})
        assert response.status_code == 200
        zoom = json.loads(response.headers['x-frameshift'])
        assert zoom['sourceFrame']['width'] == 192 and zoom['sourceFrame']['height'] == 320
        assert not zoom['aiUsed'] and zoom['aiError'] and zoom['method'] == 'single-frame'
        native = zoom['box']
        assert native['x'] == native['y'] == 0
        assert native['width'] == int(np.ceil(80 * 192 / content['width']))
        assert native['height'] == int(np.ceil(80 * 320 / content['height']))
        expected = cv2.cvtColor(original[:native['height'], :native['width']], cv2.COLOR_BGR2RGBA)
        assert response.content[:expected.nbytes] == expected.tobytes()
        item = client.post('/api/snapshots/save', json={'resultId': zoom['resultId']}).json()
        assert item['scale'] == 1 and item['pipelineVersion'] == main.PIPELINE_VERSION and item['frame'] == zoom['sourceFrame']
        assert 'modelSha256' not in item and not item.get('aiAsset', False)
        assert client.get(f'/api/vault/snapshots/{item["id"]}/ai.png').status_code == 404
        assert client.get(f'/api/vault/snapshots/{item["id"]}/studio.png').status_code == 404


@pytest.mark.usefixtures('fixture_feed')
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
        settings = {'token': pin.json()['token'], 'key': key, 'box': box, 'mode': 'single'}
        assert client.post('/api/zoom/enhance', json={**settings, 'studio': 'true'}).status_code == 400
        adjustment = client.patch('/api/filters', json={'filters': {'exposure': 1.5, 'tint': -60}}).json()
        second = client.post('/api/zoom/enhance', json=settings)
        second_meta = json.loads(second.headers['x-frameshift'])
        assert second_meta['scale'] == 4 and second_meta['frame'] == key['frame'] and second_meta['processingMs'] >= 0
        assert second_meta['adjustmentRevision'] == adjustment['revision']
        assert second_meta['pipelineVersion'] == 'enhanced-v2'
        split = len(comparison.content) // 2
        assert len(second.content) == len(comparison.content) and second.content[:split] == comparison.content[:split]
        assert second.content[split:] != comparison.content[split:]
        updated = client.post('/api/snapshots/save', json={'resultId': second_meta['resultId']})
        assert updated.status_code == 201 and updated.json()['filters'] == adjustment['filters']
        updated_path = f'/api/vault/snapshots/{updated.json()["id"]}'
        download = client.get(f'{updated_path}/enhanced.png?download=1')
        assert download.headers['content-disposition'].startswith('attachment;')
        bgr = cv2.imdecode(np.frombuffer(download.content, np.uint8), cv2.IMREAD_COLOR)
        assert cv2.cvtColor(bgr, cv2.COLOR_BGR2RGBA).tobytes() == second.content[split:]
        assert client.get(f'{updated_path}/studio.png').status_code == 404
        raw_download = client.get(f'{path}/raw_crop.png?download=1')
        assert raw_download.headers['content-disposition'].startswith('attachment;')
        scaled = client.post('/api/zoom/enhance', json={'x':.1, 'y':.2, 'w':.15, 'h':.1, 'scale':2, 'mode':'mfsr', 'frames_to_fuse':3})
        assert scaled.status_code == 200 and scaled.json()['raw_crop_b64'].startswith('data:image/png;base64,')
        assert client.get('/api/filters').json()['gamma'] > 0
        with client.websocket_connect('ws://127.0.0.1:8000/ws/telemetry') as socket:
            assert socket.receive_json()['source_type'] == 'synthetic'
        assert client.post('/api/zoom/enhance', json={'token':str(uuid4()),'key':key,'box':box}).status_code == 409
    with TestClient(main.app, base_url=origin) as client:
        assert {row['id'] for row in client.get('/api/vault').json()['snapshots']} == {item['id'], updated.json()['id']}
        assert client.delete(path).status_code == 204
        assert client.get(f'{path}/enhanced.png').status_code == 404


@pytest.mark.usefixtures('fixture_feed')
def test_normalized_snapshot_and_zoom_socket(tmp_path, monkeypatch):
    monkeypatch.setattr(main, 'ROOT', tmp_path)
    with TestClient(main.app, base_url='http://127.0.0.1:8000') as client:
        deadline = monotonic() + 4
        while not client.get('/api/health').json()['connected'] and monotonic() < deadline:
            sleep(.025)
        roi = dict(x=.1, y=.2, w=.1, h=.1, scale=2, mode='single')
        assert client.post('/api/zoom/enhance', json={**roi, 'studio': True}).status_code == 400
        with client.websocket_connect('ws://127.0.0.1:8000/ws/zoom') as socket:
            socket.send_json(roi)
            result = socket.receive_json()
            assert result['output_size_px'] == [256, 144]
            assert result['enhanced_crop_b64'].startswith('data:image/png;base64,')
            socket.send_json({'action': 'clear'})
        snapshot = client.post('/api/snapshots/save', json={**roi, 'note': 'Camera test'})
        assert snapshot.status_code == 201 and snapshot.json()['note'] == 'Camera test' and snapshot.json()['scale'] == 2


@pytest.mark.skipif(not os.getenv('FRAMESHIFT_TEST_ONNX'), reason='Set FRAMESHIFT_TEST_ONNX to test real CPU inference')
@pytest.mark.usefixtures('fixture_feed')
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
        item = saved.json()
        assert item['aiAsset'] is True and len(item['modelSha256']) == 64
        assert result.json()['ai_crop_b64'] != result.json()['enhanced_crop_b64']
        for name in ('raw_crop.png', 'original_preview.png', 'enhanced.png', 'ai.png'):
            assert client.get(f'/api/vault/snapshots/{item["id"]}/{name}').status_code == 200