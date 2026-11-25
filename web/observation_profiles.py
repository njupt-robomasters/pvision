import os
import tempfile
import threading
from pathlib import Path

import yaml


def validate_live(values):
    if not isinstance(values, dict) or values.keys() != {'window_s'}:
        raise ValueError('实车观测配置字段有误')
    if type(values['window_s']) is not int or values['window_s'] not in (5, 15, 30):
        raise ValueError('实车回看窗口须为 5、15 或 30 s')
    return dict(values)


class LiveProfile:
    def __init__(self, directory):
        self.lock = threading.Lock()
        self.defaults = {'window_s': 30}
        self.path = directory / 'observation_live.local.yaml'
        self.origin = '内置实车观测默认值'
        self.saved = self.defaults.copy()
        if self.path.exists():
            values = yaml.safe_load(self.path.read_text(encoding='utf-8'))
            if not isinstance(values, dict):
                raise ValueError(f'{self.path} 须为 YAML 映射')
            self.saved = validate_live({**self.defaults, **values})
            self.origin = str(self.path)

    def describe(self):
        with self.lock:
            return dict(defaults=self.defaults, saved=self.saved, origin=self.origin, path=str(self.path))

    def save(self, values):
        checked = validate_live(values)
        with self.lock:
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
