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
        self.source = Path(__file__).resolve().parents[1] / 'configs' / 'sentry.yaml'
        vehicle = yaml.safe_load(self.source.read_text(encoding='utf-8'))
        self.defaults = validate_live({'window_s': 30, 'plotter_host': vehicle.get('plotter_host', '127.0.0.1'),
                                       'plotter_port': vehicle.get('plotter_port', 9870)})
        self.path = directory / 'observation_live.local.yaml'
        try:
            self.saved, self.origin = self._read()
        except FileNotFoundError:
            self.saved = self.defaults.copy()
            self.origin = f'默认值 · {self.source}'
        self.current = self.saved.copy()

    def _read(self):
        try:
            values = yaml.safe_load(self.path.read_text(encoding='utf-8'))
        except yaml.YAMLError as error:
            raise ValueError('观测配置文件的 YAML 格式有误') from error
        if not isinstance(values, dict):
            raise ValueError('观测配置文件须为 YAML 映射')
        checked = validate_live({**self.defaults, **values})
        origin = str(self.path) if values.keys() == checked.keys() else f'{self.path} · 缺项采用默认值'
        return checked, origin

    def _describe(self):
        return dict(defaults=self.defaults, current=self.current, saved=self.saved, origin=self.origin, path=str(self.path))

    def describe(self):
        with self.lock:
            return self._describe()

    def update(self, payload):
        if not isinstance(payload, dict):
            raise ValueError('观测配置操作格式有误')
        action = payload.get('action')
        with self.lock:
            if action == 'apply' and payload.keys() == {'action', 'values'}:
                self.current = validate_live(payload['values'])
            elif action == 'save' and payload.keys() == {'action'}:
                self._write()
                self.saved = self.current.copy()
                self.origin = str(self.path)
            elif action == 'reload' and payload.keys() == {'action'}:
                self.saved, self.origin = self._read()
            else:
                raise ValueError('观测配置操作格式有误')
            return self._describe()

    def _write(self):
        with tempfile.NamedTemporaryFile(dir=self.path.parent, prefix=self.path.name + '.', suffix='.tmp',
                                         mode='w', encoding='utf-8', delete=False) as stream:
            temporary = Path(stream.name)
            try:
                yaml.safe_dump(self.current, stream, allow_unicode=True, sort_keys=False)
                stream.flush()
                os.fsync(stream.fileno())
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, self.path)
        finally:
            temporary.unlink(missing_ok=True)
