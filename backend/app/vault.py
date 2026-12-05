"""On-disk storage for paired comparisons and finalized recording segments."""

from contextlib import contextmanager
import json
from pathlib import Path
import re
import shutil
import stat
import tempfile
from threading import Lock
import time
from uuid import uuid4

import cv2
import numpy as np


ASSETS = {
    'snapshots': ('raw_crop.png', 'original_preview.png', 'enhanced.png', 'meta.json'),
    'recordings': ('recording.mp4', 'meta.json'),
}
OPTIONAL_ASSETS = {'snapshots': ('ai.png', 'studio.png')}
_ID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')


class VaultQuotaError(OSError):
    def __init__(self):
        super().__init__('Vault storage quota exceeded. Free space in the Vault before recording or saving more.')


def _valid_id(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _info(path):
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def _is_directory(path):
    info = _info(path)
    return info is not None and stat.S_ISDIR(info.st_mode)


def _file_size(path):
    info = _info(path)
    return info.st_size if info is not None and stat.S_ISREG(info.st_mode) else 0


def _png(pixels):
    try:
        ok, encoded = cv2.imencode('.png', cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR))
    except cv2.error as exc:
        raise OSError('Could not encode a snapshot PNG.') from exc
    if not ok:
        raise OSError('Could not encode a snapshot PNG.')
    return encoded.tobytes()


def _scale(frame, box, raw, baseline, enhanced):
    try:
        x, y, w, h = (box[key] for key in ('x', 'y', 'width', 'height'))
        fw, fh = frame['width'], frame['height']
    except (KeyError, TypeError) as exc:
        raise ValueError('Invalid snapshot crop.') from exc
    if (any(type(v) is not int for v in (x, y, w, h, fw, fh))
            or min(x, y) < 0 or not (1 <= w <= 320 and 1 <= h <= 320)
            or x + w > fw or y + h > fh):
        raise ValueError('Invalid snapshot crop.')
    if any(not isinstance(img, np.ndarray) or img.dtype != np.uint8
           for img in (raw, baseline, enhanced)):
        raise ValueError('Snapshots require uint8 RGB images.')
    if raw.shape != (h, w, 3):
        raise ValueError('The raw crop does not match its box.')
    for scale in (1, 2, 3, 4):
        if baseline.shape == enhanced.shape == (h * scale, w * scale, 3):
            return scale
    raise ValueError('The comparison must use the same scale on both axes and images.')


class Vault:
    def __init__(self, root: Path, quota_bytes: int = 10 * 1024 ** 3):
        if type(quota_bytes) is not int or quota_bytes < 0:
            raise ValueError('Invalid Vault quota.')
        self.root = Path(root).absolute()
        self.quota_bytes = quota_bytes
        self._lock = Lock()
        self._recording = None
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not _is_directory(self.root):
            raise OSError('Vault storage must be a real directory.')
        for kind in ASSETS:
            self._parent(kind).mkdir(mode=0o700, exist_ok=True)

    def _parent(self, kind):
        parent = self.root / kind
        info = _info(parent)
        if not _is_directory(self.root) or (info is not None and not stat.S_ISDIR(info.st_mode)):
            raise OSError('Vault storage must be a real directory.')
        return parent

    def _bundles(self):
        # Include hidden directories left by interrupted operations in the quota,
        # but never expose them as saved items.
        for kind, names in ASSETS.items():
            for folder in self._parent(kind).iterdir():
                if (folder.name.startswith('.') or _valid_id(folder.name)) and _is_directory(folder):
                    yield kind, folder, [_file_size(folder / name) for name in (*names, *OPTIONAL_ASSETS.get(kind, ()))]

    def _used(self, exclude=None):
        return sum(sum(sizes) for _, folder, sizes in self._bundles() if folder != exclude)

    def list(self) -> dict:
        result = {'snapshots': [], 'recordings': [], 'usedBytes': 0, 'quotaBytes': self.quota_bytes}
        with self._lock:
            for kind, folder, sizes in self._bundles():
                size = sum(sizes)
                result['usedBytes'] += size
                if not _valid_id(folder.name) or not all(sizes[:len(ASSETS[kind])]):
                    continue
                try:
                    item = json.loads((folder / 'meta.json').read_text(encoding='utf-8'))
                except (ValueError, FileNotFoundError):
                    continue
                if (not isinstance(item, dict) or item.get('id') != folder.name
                        or not isinstance(item.get('source'), str)
                        or type(item.get('createdAt')) is not int or item['createdAt'] < 0):
                    continue
                if kind == 'recordings':
                    if type(item.get('durationMs')) is not int or item['durationMs'] <= 0:
                        continue
                elif (any(not isinstance(item.get(key), dict) for key in ('frame', 'box', 'filters'))
                      or type(item.get('scale')) is not int or not 1 <= item['scale'] <= 4
                      or type(item.get('framesUsed')) is not int or not 1 <= item['framesUsed'] <= 8):
                    continue
                if kind == 'snapshots':
                    ai_size, studio_size = sizes[len(ASSETS[kind]):]
                    if (item.get('aiAsset') is True and not ai_size) or (item.get('studioPreset') and not studio_size):
                        continue
                result[kind].append({**item, 'sizeBytes': size})
        for kind in ASSETS:
            result[kind].sort(key=lambda item: (item['createdAt'], item['id']), reverse=True)
        return result

    def _publish(self, folder, item, asset_bytes, free_bytes):
        # The metadata counts toward quota, including the digits of sizeBytes.
        size = asset_bytes
        while True:
            item['sizeBytes'] = size
            data = (json.dumps(item, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')
            size = asset_bytes + len(data)
            if size == item['sizeBytes']:
                break
        if size > free_bytes:
            raise VaultQuotaError()
        (folder / 'meta.json').write_bytes(data)
        folder.rename(folder.parent / item['id'])
        return item

    def save_pair(self, frame: dict, source: str, box: dict, filters: dict, frames_used: int,
                  raw: np.ndarray, baseline: np.ndarray, enhanced: np.ndarray,
                  note=None, ai_used=False, *, ai=None, studio=None, outcome=None) -> dict:
        if (not isinstance(source, str) or not all(isinstance(v, dict) for v in (frame, box, filters))
                or type(frames_used) is not int or not 1 <= frames_used <= 8
                or type(ai_used) is not bool or (note is not None and not isinstance(note, str))):
            raise ValueError('Invalid snapshot metadata.')
        scale = _scale(frame, box, raw, baseline, enhanced)
        if ai is not None and (not ai_used or _scale(frame, box, raw, baseline, ai) != scale):
            raise ValueError('Invalid AI crop geometry.')
        if studio is not None:
            preset = (outcome or {}).get('studioPreset')
            if not isinstance(preset, str) or not preset or _scale(frame, box, raw, baseline, studio) != scale:
                raise ValueError('Invalid Studio Look output.')
        item = dict(id=str(uuid4()), createdAt=time.time_ns() // 1_000_000, source=source,
                    frame=dict(frame), box=dict(box), filters=dict(filters), scale=scale,
                    framesUsed=frames_used, aiUsed=ai_used)
        if note is not None:
            item['note'] = note
        if outcome:
            item.update({key: outcome[key] for key in ('method', 'coverage', 'pipelineVersion', 'modelSha256', 'modelName', 'aiError') if key in outcome})
        if ai is not None:
            item['aiAsset'] = True
        if studio is not None:
            item['studioPreset'] = preset

        images = {name: _png(image) for name, image in zip(ASSETS['snapshots'][:-1], (raw, baseline, enhanced), strict=True)}
        if ai is not None:
            images['ai.png'] = _png(ai)
        if studio is not None:
            images['studio.png'] = _png(studio)
        size = sum(map(len, images.values()))
        with self._lock:
            free = self.quota_bytes - self._used()
            if size >= free:
                raise VaultQuotaError()
            with tempfile.TemporaryDirectory(prefix='.pending-', dir=self._parent('snapshots')) as stage:
                folder = Path(stage)
                for name, image in images.items():
                    (folder / name).write_bytes(image)
                return self._publish(folder, item, size, free)

    @contextmanager
    def _recording_stage(self):
        with self._lock:
            if self._recording is not None:
                raise RuntimeError('A recording segment is already open in this Vault.')
            if self._used() >= self.quota_bytes:
                raise VaultQuotaError()
            folder = self._parent('recordings') / f'.pending-{uuid4()}'
            folder.mkdir(mode=0o700)
            self._recording = folder
        try:
            yield folder / 'recording.mp4'
        finally:
            with self._lock:
                try:
                    if folder.exists():
                        shutil.rmtree(folder)
                finally:
                    self._recording = None

    def _recording_capacity(self, path):
        with self._lock:
            return max(0, self.quota_bytes - self._used(exclude=path.parent))

    def _commit_recording(self, path, source, created_at, duration_ms, codec, **capture):
        with self._lock:
            if path.parent != self._recording:
                raise RuntimeError('Recording stage is no longer open.')
            size = _file_size(path)
            if not size:
                raise OSError('The recorder did not produce an MP4.')
            item = dict(id=path.parent.name.removeprefix('.pending-'), source=source, createdAt=created_at, durationMs=duration_ms, codec=codec, **capture)
            return self._publish(path.parent, item, size, self.quota_bytes - self._used(exclude=path.parent))

    def remove(self, kind: str, id: str) -> bool:
        if kind not in ASSETS or not _valid_id(id):
            return False
        with self._lock:
            parent = self._parent(kind)
            folder = parent / id
            if not _is_directory(folder):
                return False
            hidden = parent / f'.deleted-{uuid4()}'
            folder.rename(hidden)
            shutil.rmtree(hidden)
            return True

    def asset(self, kind: str, id: str, name: str) -> Path | None:
        if kind not in ASSETS or name not in (*ASSETS[kind], *OPTIONAL_ASSETS.get(kind, ())) or not _valid_id(id):
            return None
        with self._lock:
            folder = self._parent(kind) / id
            path = folder / name
            if _is_directory(folder) and _file_size(path):
                return path
        return None