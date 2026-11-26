"""小电脑维护：服务状态、重启服务、重启小电脑。

服务由 pvision.sh install 注册为 systemd 的 aim（自瞄 + 调试台）。
重启命令经 sudo -n 执行，install 会写入只放行这几条命令的 /etc/sudoers.d/aim。
"""
import os
import shutil
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SERVICES = {'vision': 'aim'}
ACTIONS = {
    'restart': ['systemctl', 'restart', 'aim'],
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


def gpu_info():
    """显卡型号与占用：NVIDIA 走 nvidia-smi，Intel / AMD 读 DRM 设备名，占用不可读时留空。"""
    result = {'name': None, 'utilization': None, 'memory': None}
    if shutil.which('nvidia-smi'):
        try:
            out = subprocess.run(['nvidia-smi', '--query-gpu=name,utilization.gpu,memory.used,memory.total',
                                  '--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=4)
            line = out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else ''
            if line:
                name, used, mem_used, mem_total = [part.strip() for part in line.split(',', 3)]
                result.update(name=name, utilization=float(used), memory=f'{int(float(mem_used))} / {int(float(mem_total))} MB')
                return result
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            pass
    try:
        for card in sorted(Path('/sys/class/drm').glob('card[0-9]*')):
            uevent = (card / 'device/uevent')
            if not uevent.exists():
                continue
            fields = dict(line.split('=', 1) for line in uevent.read_text().splitlines() if '=' in line)
            driver = fields.get('DRIVER', '').strip()
            result['name'] = {'i915': 'Intel 集成显卡', 'xe': 'Intel 集成显卡', 'amdgpu': 'AMD 显卡'}.get(driver) or driver or None
            if result['name']:
                break
    except OSError:
        pass
    return result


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
    return {'hostname': os.uname().nodename, 'services': {key: service_state(name) for key, name in SERVICES.items()},
            'load': load, 'cores': os.cpu_count(), 'cpu': cpu_model(), 'gpu': gpu_info(), 'disk': disk,
            'memory_mb': memory, 'uptime_s': uptime, 'service_uptime_s': service_uptime(SERVICES['vision']),
            'time': time.strftime('%Y-%m-%d %H:%M:%S')}


def run(action):
    if action not in ACTIONS:
        raise ValueError('未知的维护操作')
    if service_state(SERVICES['vision']) == 'no-systemd':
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

