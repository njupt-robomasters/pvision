"""诊断导出：把最近一段遥测、画面帧和当前参数打成 zip，留在 logs/ 供下载与分析。

一个包就是一次「我刚才在看的这段」：`meta.json`（导出范围、参数快照、页面上下文与备注）、
`frames.jsonl`（每行一帧遥测，字段与网页曲线一致）、`images/`（最近画面，约 10 fps）。
按 export.max_mb 从最旧的包删起，磁盘占用不会随调试次数无限增长。
"""
import json
import re
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOG_DIR = ROOT / 'logs'
PREFIX = 'diag-'
SUFFIX = '.zip'
NAME = re.compile(r'^diag-\d{8}-\d{6}(?:-\d+)?\.zip$')
MAX_FRAMES = 40000   # 帧率再高也不写超过这么多行
MAX_IMAGES = 200     # 画面最多带 200 张，够看清一段运动，又不会把包撑大
MIN_FRAMES = 2


def _window(live, seconds):
    """取最近 seconds 秒的帧与画面；锁内复制，导出不阻塞车端接收。"""
    with live.lock:
        frames = list(live.history)
        images = list(getattr(live, 'images', ()))
        meta = {'epoch': live.epoch, 'start': live.start, 'latest': dict(live.latest)}
    if len(frames) < MIN_FRAMES:
        raise ValueError('遥测太少，无法导出：车端要在运行，页面正在看实车数据')
    seconds = max(1.0, min(600.0, float(seconds)))
    end = frames[-1]['time']
    first = end - seconds
    picked = [frame for frame in frames if frame['time'] >= first][-MAX_FRAMES:]
    # 画面时刻是车端时钟，与遥测同一个 time 基准（live.start 已扣掉）
    start_abs = meta['start'] or 0
    window_from = picked[0]['time'] + start_abs
    window_to = picked[-1]['time'] + start_abs
    kept = [item for item in images if window_from - 0.05 <= item[0] <= window_to + 0.05]
    if len(kept) > MAX_IMAGES:
        step = len(kept) / MAX_IMAGES
        kept = [kept[int(index * step)] for index in range(MAX_IMAGES)]
    return picked, kept, meta


def save(live, profile, seconds=60.0, prefs=None, context=None):
    """写一个诊断包，返回 {name, mb, frames, images, span_s}。"""
    picked, images, meta = _window(live, seconds)
    image_on = True if not prefs else bool(prefs.get('export', {}).get('images', True))
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    path = LOG_DIR / f'{PREFIX}{stamp}{SUFFIX}'
    serial = 1
    while path.exists():
        serial += 1
        path = LOG_DIR / f'{PREFIX}{stamp}-{serial}{SUFFIX}'
    start_abs = meta['start'] or 0
    header = {
        'kind': 'header', 'exported': time.strftime('%Y-%m-%d %H:%M:%S'),
        'seconds': round(float(seconds), 1), 'frames': len(picked),
        'span_s': round(picked[-1]['time'] - picked[0]['time'], 3),
        'time_from_s': round(picked[0]['time'], 3), 'time_to_s': round(picked[-1]['time'], 3),
        'frames_file': 'frames.jsonl', 'images': 0,
        'config': {'path': str(profile.path), 'values': profile.merged()} if profile else None,
        'prefs': prefs,
    }
    with path.open('w', encoding='utf-8') as _:
        pass  # 先建空文件占住名字，下面按 zip 写
    written = 0
    with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        frames_text = [json.dumps(header, ensure_ascii=False, separators=(',', ':'))]
        frames_text += [json.dumps(frame, ensure_ascii=False, separators=(',', ':')) for frame in picked]
        archive.writestr('frames.jsonl', '\n'.join(frames_text) + '\n')
        if image_on:
            for index, (stamp_s, payload) in enumerate(images):
                archive.writestr(f'images/{index:04d}-{stamp_s - start_abs:09.3f}s.jpg', payload)
                written += 1
        # meta 放最后写：这时候知道画面实际打进去几张
        block = {'context': context or {}, 'images': written}
        header.update(block)
        archive.writestr('meta.json', json.dumps(header, ensure_ascii=False, indent=1))
    return describe(path) | {'frames': len(picked), 'images': written,
                             'span_s': header['span_s']}


def describe(path):
    path = Path(path)
    stat = path.stat()
    return {'name': path.name, 'mb': round(stat.st_size / 1024 / 1024, 2),
            'time': time.strftime('%m-%d %H:%M:%S', time.localtime(stat.st_mtime))}


def files():
    """logs/ 下现存的诊断包，新的在前。"""
    try:
        paths = sorted((p for p in LOG_DIR.glob(f'{PREFIX}*{SUFFIX}')
                        if p.is_file() and NAME.match(p.name)), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return []
    return [describe(path) for path in paths]


def resolve(name):
    """下载与删除只认 logs/ 下自己写的文件名，挡掉路径穿越。"""
    if not isinstance(name, str) or not NAME.match(name):
        raise ValueError('文件名不合法')
    path = LOG_DIR / name
    if not path.is_file():
        raise FileNotFoundError(name)
    return path


def remove(name):
    path = resolve(name)
    info = describe(path)  # 先取体积与时刻，删掉之后 stat 就没了
    path.unlink()
    return info | {'removed': True}


def clear():
    """删除全部诊断包，返回删除个数与总体积。"""
    removed, total = 0, 0
    for path in sorted(LOG_DIR.glob(f'{PREFIX}*{SUFFIX}')):
        if not path.is_file() or not NAME.match(path.name):
            continue
        try:
            total += path.stat().st_size
            path.unlink()
            removed += 1
        except OSError:
            pass
    return {'removed': removed, 'mb': round(total / 1024 / 1024, 2)}


def sweep(prefs=None):
    """按 export.max_mb 回收诊断包：总量超了从最旧的删。返回删除个数。"""
    limit_mb = 200 if not prefs else float(prefs.get('export', {}).get('max_mb', 200))
    try:
        paths = sorted((p for p in LOG_DIR.glob(f'{PREFIX}*{SUFFIX}')
                        if p.is_file() and NAME.match(p.name)), key=lambda p: p.stat().st_mtime)
    except OSError:
        return 0
    if limit_mb <= 0:
        return 0
    total = sum(p.stat().st_size for p in paths)
    limit = limit_mb * 1024 * 1024
    removed = 0
    for path in paths:
        if total <= limit:
            break
        try:
            size = path.stat().st_size
            path.unlink()
            total -= size
            removed += 1
        except OSError:
            pass
    return removed
