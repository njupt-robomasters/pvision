"""诊断导出：把最近一段实车遥测连同当前参数写成 JSONL，留在 logs/ 供下载与分析。

首行是 header（导出时刻、时间跨度、参数快照、系统设置），其后每行一帧遥测，字段与网页曲线一致。
文件按 export.keep_files 从最旧的删起，体积不再随调试次数无限增长。
"""
import json
import re
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOG_DIR = ROOT / 'logs'
PREFIX = 'diag-'
SUFFIX = '.jsonl'
NAME = re.compile(r'^diag-\d{8}-\d{6}(?:-\d+)?\.jsonl$')
MAX_FRAMES = 40000  # 帧率再高也不写超过这么多行：一份文件几十 MB 以内，分析工具读得动


def _window(live, seconds):
    """取最近 seconds 秒的帧；锁内复制，导出不阻塞车端接收。"""
    with live.lock:
        frames = list(live.history)
        meta = {'epoch': live.epoch, 'start': live.start, 'latest': dict(live.latest)}
    if not frames:
        raise ValueError('没有可导出的遥测：车端要在运行，页面正在看实车数据')
    seconds = max(1.0, min(600.0, float(seconds)))
    end = frames[-1]['time']
    picked = [frame for frame in frames if frame['time'] >= end - seconds]
    return picked[-MAX_FRAMES:], meta


def save(live, profile, seconds=60.0, prefs=None):
    """写一份诊断文件，返回 {name, mb, frames, span_s}。"""
    picked, meta = _window(live, seconds)
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    path = LOG_DIR / f'{PREFIX}{stamp}{SUFFIX}'
    serial = 1
    while path.exists():
        serial += 1
        path = LOG_DIR / f'{PREFIX}{stamp}-{serial}{SUFFIX}'
    header = {'kind': 'header', 'exported': time.strftime('%Y-%m-%d %H:%M:%S'),
              'seconds': round(float(seconds), 1), 'frames': len(picked),
              'span_s': round(picked[-1]['time'] - picked[0]['time'], 3),
              'time_from_s': round(picked[0]['time'], 3), 'time_to_s': round(picked[-1]['time'], 3),
              'epoch': meta['epoch'], 'start': meta['start'], 'latest': meta['latest'],
              'config': {'path': str(profile.path), 'values': profile.merged()},
              'prefs': prefs}
    with path.open('w', encoding='utf-8') as stream:
        stream.write(json.dumps(header, ensure_ascii=False, separators=(',', ':')) + '\n')
        for frame in picked:
            stream.write(json.dumps(frame, ensure_ascii=False, separators=(',', ':')) + '\n')
    return describe(path)


def describe(path):
    path = Path(path)
    stat = path.stat()
    return {'name': path.name, 'mb': round(stat.st_size / 1024 / 1024, 2),
            'time': time.strftime('%m-%d %H:%M:%S', time.localtime(stat.st_mtime))}


def files():
    """logs/ 下现存的诊断文件，新的在前。"""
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


def sweep(prefs=None):
    """按 export.keep_files 回收：只动诊断文件，日志回收仍归 system.sweep_logs。"""
    keep = 10 if not prefs else int(prefs.get('export', {}).get('keep_files', 10))
    if keep <= 0:
        return 0
    try:
        paths = sorted((p for p in LOG_DIR.glob(f'{PREFIX}*{SUFFIX}')
                        if p.is_file() and NAME.match(p.name)), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return 0
    removed = 0
    for path in paths[keep:]:
        try:
            path.unlink()
            removed += 1
        except OSError:
            pass
    return removed
