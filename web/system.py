"""小电脑维护：服务状态、重启服务、重启小电脑。

服务由 scripts/sp.sh install 注册为 systemd 的 sp-aim（自瞄）和 sp-web（本调试台）。
重启命令经 sudo -n 执行，install 会写入只放行这几条命令的 /etc/sudoers.d/sp-vision。
"""
import os
import shutil
import subprocess
import time
from pathlib import Path

SERVICES = {'aim': 'sp-aim', 'web': 'sp-web'}
ACTIONS = {
    'restart-aim': ['systemctl', 'restart', 'sp-aim'],
    'restart-web': ['systemctl', 'restart', 'sp-web'],
    'reboot': ['systemctl', 'reboot'],
}


def service_state(name):
    if not shutil.which('systemctl'):
        return 'no-systemd'
    result = subprocess.run(['systemctl', 'is-active', name], capture_output=True, text=True, timeout=3)
    return result.stdout.strip() or 'unknown'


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
    return {'hostname': os.uname().nodename, 'services': {key: service_state(name) for key, name in SERVICES.items()},
            'load': load, 'memory_mb': memory, 'uptime_s': uptime, 'time': time.strftime('%Y-%m-%d %H:%M:%S')}


def run(action):
    if action not in ACTIONS:
        raise ValueError('未知的维护操作')
    if service_state(SERVICES['aim']) == 'no-systemd':
        raise RuntimeError('本机没有 systemd，无法通过网页重启')
    command = ['sudo', '-n', *ACTIONS[action]]
    # 重启本服务或整机时进程会被结束，先返回响应再执行
    if action in ('restart-web', 'reboot'):
        subprocess.Popen(['sh', '-c', 'sleep 1; exec "$@"', 'sh', *command], start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    result = subprocess.run(command, capture_output=True, text=True, timeout=20)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or '执行失败；确认已运行 scripts/sp.sh install')
