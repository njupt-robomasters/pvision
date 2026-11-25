import os
import tempfile
import threading
from ipaddress import IPv4Address
from pathlib import Path

import yaml


def validate_live(values):
    if not isinstance(values, dict) or values.keys() != {'window_s', 'plotter_host', 'plotter_port'}:
        raise ValueError('实车观测配置字段有误')
    if type(values['window_s']) is not int or values['window_s'] not in (5, 15, 30):
        raise ValueError('实车回看窗口须为 5、15 或 30 s')
    if type(values['plotter_port']) is not int or not 1 <= values['plotter_port'] <= 65535:
        raise ValueError('UDP 目的端口须为 1 至 65535 的整数')
    try:
        if not isinstance(values['plotter_host'], str):
            raise ValueError
        address = IPv4Address(values['plotter_host'])
    except ValueError:
        raise ValueError('UDP 目的地址须为 IPv4，例如 127.0.0.1') from None
    return {**values, 'plotter_host': str(address)}


class LiveProfile:
    def __init__(self, directory):
        self.lock = threading.Lock()
        source = Path(__file__).resolve().parents[1] / 'configs' / 'sentry.yaml'
        vehicle = yaml.safe_load(source.read_text(encoding='utf-8'))
        self.defaults = validate_live({'window_s': 30, 'plotter_host': vehicle.get('plotter_host', '127.0.0.1'),
                                       'plotter_port': vehicle.get('plotter_port', 9870)})
        self.path = directory / 'observation_live.local.yaml'
        self.origin = f'遥测地址取自 {source}；回看默认 30 s'
        self.saved = self.defaults.copy()
        if self.path.exists():
            values = yaml.safe_load(self.path.read_text(encoding='utf-8'))
            if not isinstance(values, dict):
                raise ValueError(f'{self.path} 须为 YAML 映射')
            self.saved = validate_live({**self.defaults, **values})
            self.origin = str(self.path) if 'plotter_host' in values else f'回看：{self.path}；遥测：{source}'

    def describe(self):
        with self.lock:
            return dict(defaults=self.defaults, saved=self.saved, origin=self.origin, path=str(self.path))

    def save(self, values):
        with self.lock:
            if isinstance(values, dict) and values.keys() == {'window_s'}:
                values = {**self.saved, **values}
            checked = validate_live(values)
            with tempfile.NamedTemporaryFile(dir=self.path.parent, prefix=self.path.name + '.', suffix='.tmp',
                                             mode='w', encoding='utf-8', delete=False) as stream:
                temporary = Path(stream.name)
                try:
                    yaml.safe_dump(checked, stream, allow_unicode=True, sort_keys=False)
                    stream.flush()
                    os.fsync(stream.fileno())
                except BaseException:
                    temporary.unlink(missing_ok=True)
                    raise
            try:
                os.replace(temporary, self.path)
            finally:
                temporary.unlink(missing_ok=True)
            self.saved = checked
            self.origin = str(self.path)
