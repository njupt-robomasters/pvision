"""小电脑维护：服务状态、重启服务、重启小电脑。

服务由 pvision.sh install 注册为 systemd 的 pvision（自瞄 + 调试台）。
重启命令经 sudo -n 执行，install 会写入只放行这几条命令的 /etc/sudoers.d/pvision。
"""
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
PREF_FILE = ROOT / 'configs' / 'system.yaml'
LOG_DIR = ROOT / 'logs'

# 服务名同时也是 /api/system 里 services 的键，网页按这个名字取状态
SERVICE = 'pvision'

# 系统设置：画面推流与日志。数值范围见 validate_prefs，越界直接拒绝并给出可用区间
STREAM_DEFAULTS = {'fps': 30, 'scale': 0.5, 'bitrate': 2000}
LOG_DEFAULTS = {'level': 'info', 'max_mb': 100}
EXPORT_DEFAULTS = {'seconds': 60, 'max_mb': 100, 'images': True}
LOG_LEVELS = ('trace', 'debug', 'info', 'warn', 'error')
PREF_TEMPLATE = """\
# 系统设置（网页「系统设置」页读写）。点「应用」后画面参数立即生效，日志级别立即下发车端。
# 本文件由网页生成，手改后同样生效。
stream:
  # 调试台从车端取图：帧率越高画面越跟手，链路带宽和车端 CPU 占用也越高
  fps: {fps}
  # 缩放比例，画面宽度 = 相机宽度 × scale；带宽紧张时调小
  scale: {scale}
  # 目标码率 kbps：车端按每帧字节预算自适应 JPEG 质量，网页只设想要的带宽
  bitrate: {bitrate}
log:
  # 车端日志级别 trace | debug | info | warn | error
  level: {level}
  # logs/*.log 总量上限 MB，超出后从最旧的日志删起；0 表示不删
  max_mb: {log_max_mb}
export:
  # 「保存诊断」默认导出的秒数，页面上的选择会覆盖它
  seconds: {seconds}
  # logs/diag-*.zip 总量上限 MB，超出后从最旧的删起；0 表示不删
  max_mb: {export_max_mb}
  # 是否把最近的画面帧一起打进诊断包
  images: {images}
{registry}"""
ACTIONS = {
    'restart': ['systemctl', 'restart', 'pvision'],
    'reboot':  ['systemctl', 'reboot'],
}


def service_state(name):
    if not shutil.which('systemctl'):
        return 'no-systemd'
    result = subprocess.run(['systemctl', 'is-active', name], capture_output=True, text=True, timeout=3)
    return result.stdout.strip() or 'unknown'


def cpu_model():
    try:
        for line in Path('/proc/cpuinfo').read_text().splitlines():
            if line.startswith('model name'):
                return line.split(':', 1)[1].strip()
    except OSError:
        pass
    return '—'


def gpu_model():
    """显卡型号：取 lspci 的控制器行，去掉厂商前缀、PCI ID 与版本号。"""
    try:
        out = subprocess.run(['lspci'], capture_output=True, text=True, timeout=3)
        for line in out.stdout.splitlines():
            if not any(tag in line for tag in ('VGA compatible controller', '3D controller', 'Display controller')):
                continue
            name = line.split(': ', 1)[1] if ': ' in line else line
            name = re.sub(r'\s*\[[0-9a-fA-F]{4}:[0-9a-fA-F]{4}\].*$', '', name)
            name = re.sub(r'\s*\(rev [0-9a-fA-F]+\)$', '', name)
            for prefix in ('Intel Corporation ', 'Advanced Micro Devices, Inc. [AMD/ATI] ',
                           'NVIDIA Corporation '):
                if name.startswith(prefix):
                    name = name[len(prefix):]
            return name.strip() or None
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def gpu_info():
    return {'name': gpu_model()}


def service_uptime(name):
    """服务从启动到现在的秒数：ActiveEnterTimestampMonotonic 是自开机起的微秒数。"""
    try:
        out = subprocess.run(['systemctl', 'show', '-p', 'ActiveEnterTimestampMonotonic', '--value', name],
                             capture_output=True, text=True, timeout=3)
        started = int(out.stdout.strip() or 0)
        if started <= 0:
            return None
        return max(0.0, float(Path('/proc/uptime').read_text().split()[0]) - started / 1e6)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def read_prefs():
    """系统设置：读 configs/system.yaml，缺项与非法值回落到默认值。"""
    prefs = {'stream': dict(STREAM_DEFAULTS), 'log': dict(LOG_DEFAULTS), 'export': dict(EXPORT_DEFAULTS)}
    try:
        loaded = yaml.safe_load(PREF_FILE.read_text(encoding='utf-8')) or {}
    except (OSError, yaml.YAMLError):
        loaded = {}
    for group in ('stream', 'log', 'export'):
        section = loaded.get(group)
        if not isinstance(section, dict):
            continue
        for key, default in prefs[group].items():
            value = section.get(key)
            if isinstance(default, str):
                if isinstance(value, str) and value in LOG_LEVELS:
                    prefs[group][key] = value
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                prefs[group][key] = value
    return prefs


def validate_prefs(payload):
    """把网页提交的设置规整到可用区间，越界直接报错并说明范围。"""
    prefs = read_prefs()
    stream = payload.get('stream') or {}
    log = payload.get('log') or {}
    fps = _number(stream, 'fps', prefs['stream']['fps'])
    scale = _number(stream, 'scale', prefs['stream']['scale'])
    bitrate = _number(stream, 'bitrate', prefs['stream']['bitrate'])
    max_mb = _number(log, 'max_mb', prefs['log']['max_mb'])
    level = log.get('level', prefs['log']['level'])
    export = payload.get('export') or {}
    seconds = _number(export, 'seconds', prefs['export']['seconds'])
    export_mb = _number(export, 'max_mb', prefs['export']['max_mb'])
    images = export.get('images', prefs['export']['images'])
    if not 1 <= fps <= 120:
        raise ValueError('推流帧率须在 1~120 fps')
    if not 0.1 <= scale <= 1:
        raise ValueError('缩放比例须在 0.1~1')
    if not 100 <= bitrate <= 20000:
        raise ValueError('目标码率须在 100~20000 kbps')
    if level not in LOG_LEVELS:
        raise ValueError('日志级别须为 ' + ' / '.join(LOG_LEVELS))
    if not 0 <= max_mb <= 20000:
        raise ValueError('日志总量上限须在 0~20000 MB，0 表示不按体积删除')
    if not 5 <= seconds <= 600:
        raise ValueError('诊断导出秒数须在 5~600')
    if not 0 <= export_mb <= 20000:
        raise ValueError('导出总量上限须在 0~20000 MB，0 表示不按体积删除')
    if not isinstance(images, bool):
        raise ValueError('画面开关须为布尔值')
    return {'stream': {'fps': fps, 'scale': round(scale, 2), 'bitrate': int(bitrate)},
            'log': {'level': level, 'max_mb': int(max_mb)},
            'export': {'seconds': int(seconds), 'max_mb': int(export_mb), 'images': images}}


def _number(section, key, default):
    value = section.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f'{key} 须为数字')
    return float(value)


def registry_block():
    """system.yaml 里还存着默认配置登记（default 段），重写设置时原样带回，别把它删掉。"""
    try:
        section = (yaml.safe_load(PREF_FILE.read_text(encoding='utf-8')) or {}).get('default') or {}
    except (OSError, yaml.YAMLError):
        section = {}
    real = section.get('real') or 'configs/real.yaml'
    sim = section.get('sim') or 'configs/sim.yaml'
    return ('\n# 默认配置登记表：`pvision.sh run` 与网页「设为默认」读写本段\n'
            f'default:\n  real: {real}\n  sim: {sim}\n')


def write_prefs(prefs):
    # log 与 export 都有 max_mb，模板占位符按用途分开取名，避免 format 关键字冲突
    text = PREF_TEMPLATE.format(**prefs['stream'], level=prefs['log']['level'],
                                log_max_mb=prefs['log']['max_mb'], seconds=prefs['export']['seconds'],
                                export_max_mb=prefs['export']['max_mb'], images=prefs['export']['images'],
                                registry=registry_block())
    PREF_FILE.parent.mkdir(parents=True, exist_ok=True)
    PREF_FILE.write_text(text, encoding='utf-8')


def clear_logs():
    """把 logs/*.log 清空（不删文件）：spdlog 以追加方式打开，截断后从 0 继续写。"""
    removed = 0
    freed = 0
    try:
        files = [p for p in LOG_DIR.glob('*.log') if p.is_file()]
    except OSError:
        return {'removed': 0, 'mb': 0.0}
    for path in files:
        try:
            freed += path.stat().st_size
            path.write_bytes(b'')
            removed += 1
        except OSError:
            pass
    return {'removed': removed, 'mb': round(freed / 1024 / 1024, 1)}


def sweep_logs(prefs=None):
    """logs/*.log 超过总量上限时从最旧的删起。返回删除个数。"""
    prefs = prefs or read_prefs()
    max_mb = prefs['log']['max_mb']
    try:
        files = sorted((p for p in LOG_DIR.glob('*.log') if p.is_file()), key=lambda p: p.stat().st_mtime)
    except OSError:
        return 0
    removed = 0
    if max_mb > 0:
        limit = max_mb * 1024 * 1024
        total = sum(p.stat().st_size for p in files if p.exists())
        for path in files:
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


def describe():
    load = os.getloadavg() if hasattr(os, 'getloadavg') else None
    memory = {}
    try:
        for line in Path('/proc/meminfo').read_text().splitlines():
            key, value = line.split(':', 1)
            if key in ('MemTotal', 'MemAvailable'):
                memory[key] = int(value.split()[0]) // 1024
    except OSError:
        pass
    try:
        uptime = float(Path('/proc/uptime').read_text().split()[0])
    except OSError:
        uptime = None
    disk = {}
    try:
        usage = shutil.disk_usage(ROOT)
        disk = {'total_gb': round(usage.total / 2**30, 1), 'free_gb': round(usage.free / 2**30, 1)}
    except OSError:
        pass
    return {'hostname': os.uname().nodename, 'services': {SERVICE: service_state(SERVICE)},
            'load': load, 'cores': os.cpu_count(), 'cpu': cpu_model(), 'gpu': gpu_info(), 'disk': disk,
            'memory_mb': memory, 'uptime_s': uptime, 'service_uptime_s': service_uptime(SERVICE),
            'time': time.strftime('%Y-%m-%d %H:%M:%S'), 'prefs': read_prefs(), 'log_files': _log_summary()}


def _log_summary():
    """logs/ 现有份数与总体积，网页据此显示回收效果。"""
    try:
        files = [p for p in LOG_DIR.glob('*.log') if p.is_file()]
        total = sum(p.stat().st_size for p in files)
    except OSError:
        return {'count': 0, 'mb': 0.0}
    return {'count': len(files), 'mb': round(total / 1024 / 1024, 1)}


def run(action):
    if action not in ACTIONS:
        raise ValueError('未知的维护操作')
    if service_state(SERVICE) == 'no-systemd':
        raise RuntimeError('本机没有 systemd，无法通过网页重启')
    command = ['sudo', '-n', *ACTIONS[action]]
    # 重启本服务或整机时进程会被结束，先返回响应再执行
    if action in ('restart', 'reboot'):
        subprocess.Popen(['sh', '-c', 'sleep 1; exec "$@"', 'sh', *command], start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    result = subprocess.run(command, capture_output=True, text=True, timeout=20)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or '执行失败；确认已运行 pvision.sh install')

