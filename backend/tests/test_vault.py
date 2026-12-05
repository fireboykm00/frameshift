import json
import shutil
import sys
import time
from uuid import uuid4

import cv2
import numpy as np
import pytest

from backend.app import recorder
from backend.app.vault import Vault, VaultQuotaError


def comparison():
    frame = dict(generation=str(uuid4()), frame=1, capturedAt=25, width=64, height=32)
    box = dict(x=2, y=3, width=5, height=4)
    filters = dict(denoise=.35, brightness=1.15, contrast=2)
    raw = np.full((4, 5, 3), (210, 50, 10), dtype=np.uint8)
    baseline = np.repeat(np.repeat(raw, 3, axis=0), 3, axis=1)
    enhanced = np.ascontiguousarray(baseline[:, :, ::-1])
    return frame, 'Synthetic', box, filters, 2, raw, baseline, enhanced


def test_save_pair_preserves_pixels_and_metadata(tmp_path):
    vault = Vault(tmp_path)
    inputs = comparison()
    saved = vault.save_pair(*inputs, note='Front door', ai_used=True)
    identifier = saved['id']
    assert saved['scale'] == 3
    assert saved['aiUsed'] is True
    assert saved['note'] == 'Front door'
    assert saved['framesUsed'] == 2
    names = ('raw_crop.png', 'original_preview.png', 'enhanced.png')
    paths = [vault.asset('snapshots', identifier, name) for name in names]
    for path, expected in zip(paths, inputs[-3:], strict=True):
        rgb = cv2.cvtColor(cv2.imread(str(path)), cv2.COLOR_BGR2RGB)
        np.testing.assert_array_equal(rgb, expected)
    meta = vault.asset('snapshots', identifier, 'meta.json')
    assert json.loads(meta.read_text()) == saved
    inventory = Vault(tmp_path).list()
    assert inventory['snapshots'] == [saved]
    assert inventory['usedBytes'] == saved['sizeBytes'] == sum(p.stat().st_size for p in [*paths, meta])
    assert vault.remove('snapshots', identifier)
    assert not vault.remove('snapshots', identifier)
    assert vault.asset('snapshots', identifier, 'raw_crop.png') is None
    assert vault.list()['usedBytes'] == 0


def test_legacy_studio_bundle_keeps_both_pngs_and_original_metadata(tmp_path):
    vault = Vault(tmp_path)
    item = vault.save_pair(*comparison())
    identifier = item['id']
    meta = vault.asset('snapshots', identifier, 'meta.json')
    enhanced = vault.asset('snapshots', identifier, 'enhanced.png').read_bytes()
    studio = meta.parent / 'studio.png'
    studio.write_bytes((meta.parent / 'original_preview.png').read_bytes())
    recorded = json.dumps({**item, 'studioPreset': 'studio-v1', 'pipelineVersion': 'reference-v1'}).encode()
    meta.write_bytes(recorded)

    reopened = Vault(tmp_path)
    listed = reopened.list()['snapshots'][0]
    assert listed['id'] == identifier and listed['studioPreset'] == 'studio-v1'
    assert reopened.asset('snapshots', identifier, 'studio.png').read_bytes() == studio.read_bytes()
    assert reopened.asset('snapshots', identifier, 'enhanced.png').read_bytes() == enhanced
    assert meta.read_bytes() == recorded


def test_quota_does_not_publish_partial_snapshot(tmp_path):
    inputs = comparison()
    saved = Vault(tmp_path / 'reference').save_pair(*inputs)
    quota = saved['sizeBytes'] - 1  # Enough to stage the PNGs, not enough to add metadata.
    vault = Vault(tmp_path / 'under-quota', quota_bytes=quota)
    with pytest.raises(VaultQuotaError):
        vault.save_pair(*inputs)
    assert not list((vault.root / 'snapshots').iterdir())
    assert vault.list() == {'snapshots': [], 'recordings': [], 'usedBytes': 0, 'quotaBytes': quota}


def test_asset_does_not_follow_symlinks_or_traversal(tmp_path):
    vault = Vault(tmp_path / 'vault')
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / 'raw_crop.png').write_bytes(b'private')
    identifier = str(uuid4())
    folder = vault.root / 'snapshots' / identifier
    folder.symlink_to(outside, target_is_directory=True)
    assert vault.asset('snapshots', identifier, 'raw_crop.png') is None
    assert not vault.remove('snapshots', identifier)
    folder.unlink()
    folder.mkdir()
    (folder / 'raw_crop.png').symlink_to(outside / 'raw_crop.png')
    assert vault.asset('snapshots', identifier, 'raw_crop.png') is None
    assert vault.asset('snapshots', identifier, '../raw_crop.png') is None
    assert vault.asset('snapshots', '../outside', 'raw_crop.png') is None
    assert vault.list()['usedBytes'] == 0


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg is not installed')
def test_recording_rolls_and_finalizes_at_25_fps(tmp_path, monkeypatch):
    monkeypatch.setenv('FRAMESHIFT_FFMPEG', shutil.which('ffmpeg'))
    monkeypatch.setattr(recorder, 'SEGMENT_FRAMES', 6)
    vault = Vault(tmp_path)
    writer = recorder.Recorder(vault)
    pixels = np.full((47, 63, 3), (210, 50, 10), dtype=np.uint8)
    writer.start(pixels, 'Synthetic')
    try:
        deadline = time.monotonic() + 5
        while len(vault.list()['recordings']) < 2 and time.monotonic() < deadline:
            writer.push(pixels)
            time.sleep(.02)
    finally:
        writer.stop()
    assert writer.state == {'phase': 'idle'}
    segments = vault.list()['recordings']
    assert sum(item['durationMs'] == 240 for item in segments) >= 2
    assert not list((tmp_path / 'recordings').glob('.pending-*'))
    for item in segments:
        path = vault.asset('recordings', item['id'], 'recording.mp4')
        clip = cv2.VideoCapture(str(path))
        try:
            assert clip.get(cv2.CAP_PROP_FPS) == pytest.approx(25)
            assert clip.get(cv2.CAP_PROP_FRAME_COUNT) * 40 == item['durationMs']
            ok, image = clip.read()
            assert ok and image.shape == (48, 64, 3)
            np.testing.assert_allclose(image[20, 20], pixels[20, 20][::-1], atol=5)
        finally:
            clip.release()


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg is not installed')
def test_recording_counts_repeated_source_samples(tmp_path):
    vault = Vault(tmp_path)
    writer = recorder.Recorder(vault)
    image = np.full((48, 64, 3), 115, np.uint8)
    writer.start(image, 'Source', mode='original', frame_key=('same', 1))
    try:
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline and writer.state['phase'] == 'starting':
            time.sleep(.02)
        assert writer.state['phase'] == 'recording'
        time.sleep(.17)
    finally:
        writer.stop()
    item, = vault.list()['recordings']
    assert item['mode'] == 'original'
    assert item['framesWritten'] >= 3
    assert item['repeatedFrames'] == item['framesWritten'] - 1


def test_encoder_start_failure_cleans_up_stage(tmp_path, monkeypatch):
    monkeypatch.setenv('FRAMESHIFT_FFMPEG', str(tmp_path / 'not-installed'))
    vault = Vault(tmp_path)
    writer = recorder.Recorder(vault)
    writer.start(np.zeros((48, 64, 3), dtype=np.uint8), 'Synthetic')
    writer.stop()
    assert writer.state['phase'] == 'failed'
    assert writer.state['error']
    assert not list((tmp_path / 'recordings').iterdir())


def test_missing_ffmpeg_uses_playable_opencv_fallback(tmp_path, monkeypatch):
    monkeypatch.delenv('FRAMESHIFT_FFMPEG', raising=False)
    monkeypatch.setattr(recorder, 'ffmpeg_executable', lambda: None)
    vault = Vault(tmp_path)
    writer = recorder.Recorder(vault)
    image = np.full((47, 63, 3), (210, 50, 10), np.uint8)
    writer.start(image, 'Synthetic')
    writer.stop()
    assert writer.state == {'phase': 'idle'}
    item, = vault.list()['recordings']
    assert item['codec'] == 'mp4v'
    clip = cv2.VideoCapture(str(vault.asset('recordings', item['id'], 'recording.mp4')))
    try:
        ok, pixels = clip.read()
        assert ok and pixels.shape == (48,64,3)
        np.testing.assert_allclose(pixels[20,20], image[20,20][::-1], atol=8)
    finally:
        clip.release()


def test_stalled_encoder_cannot_block_stop(tmp_path, monkeypatch):
    encoder = tmp_path / 'stalled-ffmpeg'
    encoder.write_text(f'#!{sys.executable}\nimport time\ntime.sleep(60)\n')
    encoder.chmod(0o700)
    monkeypatch.setenv('FRAMESHIFT_FFMPEG', str(encoder))
    monkeypatch.setattr(recorder, 'WRITE_TIMEOUT', .1)
    vault = Vault(tmp_path / 'vault')
    writer = recorder.Recorder(vault)
    started = time.monotonic()
    writer.start(np.zeros((360, 640, 3), dtype=np.uint8), 'Synthetic')
    writer.stop()
    assert time.monotonic() - started < 5
    assert writer.state['phase'] == 'failed'
    assert 'could not keep up' in writer.state['error']
    assert not list((vault.root / 'recordings').iterdir())