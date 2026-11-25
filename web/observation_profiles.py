import json
import os
import re
import tempfile
import threading
from ipaddress import IPv4Address
from pathlib import Path

import yaml

from aim_params import AIM_FIELDS, ROOT, SENTRY, YAML_KEYS, aim_from_yaml, aim_to_yaml, validate_aim
from observation import RIG_FIELDS, validate_numeric

TOP_KEY = re.compile(r'^(?P<key>[A-Za-z_][A-Za-z0-9_]*):(?:[^#]*?)(?P<comment>\s+#.*)?$')


def load_yaml_map(path):
    try:
        values = yaml.safe_load(path.read_text(encoding='utf-8'))
    except yaml.YAMLError as error:
        raise ValueError(f'{path.name} 的 YAML 格式有误：{error}') from error
    if not isinstance(values, dict):
        raise ValueError(f'{path.name} 须为 YAML 映射')
    return values


def write_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.name + '.', suffix='.tmp',
                                     mode='w', encoding='utf-8', delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def write_yaml(path, values):
    write_text(path, yaml.safe_dump(values, allow_unicode=True, sort_keys=False))


def split_profile(values):
    """网页提交的展开字段 → (虚拟云台参数, 车端自瞄参数)。"""
    if not isinstance(values, dict) or values.keys() != RIG_FIELDS.keys() | AIM_FIELDS.keys():
        raise ValueError('后端参数字段有误')
    rig = {name: values[name] for name in RIG_FIELDS}
    validate_numeric(rig, RIG_FIELDS)
    return rig, validate_aim({name: values[name] for name in AIM_FIELDS})


def display_path(path):
    """仓库内的文件显示为相对路径。"""
    return path.relative_to(ROOT).as_posix() if path.is_relative_to(ROOT) else str(path)


def dump_with_comments(path, values):
    """按原文件逐行替换顶层键的值，保留注释和顺序；原文件没有的键追加在末尾。"""
    lines = path.read_text(encoding='utf-8').splitlines() if path.exists() else []
    output, written, skipping = [], set(), False
    for line in lines:
        if skipping and (line.startswith((' ', '\t')) or not line.strip()):
            if line.strip():
                continue
        skipping = False
        match = TOP_KEY.match(line)
        if match and match['key'] in values:
            key = match['key']
            output.append(f'{key}: {json.dumps(values[key], ensure_ascii=False)}{match["comment"] or ""}')
            written.add(key)
            skipping = True
        else:
            output.append(line)
    output += [f'{key}: {json.dumps(value, ensure_ascii=False)}' for key, value in values.items() if key not in written]
    write_text(path, '\n'.join(output) + '\n')


class SimAimProfile:
    """仿真火控参数文件（默认 configs/sim_aim.yaml）：车端自瞄参数沿用 sentry.yaml 的键名和单位，另加虚拟云台参数。"""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.initial = self.read()

    def read(self):
        values = load_yaml_map(self.path)
        expected = RIG_FIELDS.keys() | set(YAML_KEYS)
        if values.keys() != expected:
            missing, extra = sorted(expected - values.keys()), sorted(values.keys() - expected)
            raise ValueError(f'{self.path.name} 字段有误：缺少 {", ".join(missing) or "无"}；多余 {", ".join(extra) or "无"}')
        rig = {key: values[key] for key in RIG_FIELDS}
        try:
            validate_numeric(rig, RIG_FIELDS)
        except ValueError as error:
            raise ValueError(f'{self.path.name}：{error}') from None
        return {**rig, **aim_from_yaml(values, self.path.name)}

    def describe(self, simulation):
        with self.lock:
            fields = {name: [minimum, maximum, 'float'] for name, (minimum, maximum) in RIG_FIELDS.items()}
            fields.update({name: list(spec) for name, spec in AIM_FIELDS.items()})
            return {'path': display_path(self.path), 'sentry': display_path(SENTRY), 'current': simulation.profile_values(), 'fields': fields}

    def update(self, payload, simulation):
        if not isinstance(payload, dict):
            raise ValueError('后端参数操作格式有误')
        action = payload.get('action')
        with self.lock:
            if action == 'apply' and payload.keys() == {'action', 'values'}:
                split_profile(payload['values'])
                simulation.update({'action': 'profile', 'values': payload['values']})
                return {'current': simulation.profile_values()}
            if payload.keys() != {'action'}:
                raise ValueError('后端参数操作格式有误')
            if action == 'reload':
                return {'draft': self.read()}
            if action == 'import':
                # 只取车端自瞄参数，虚拟云台参数沿用当前值
                current = simulation.profile_values()
                return {'draft': {**{key: current[key] for key in RIG_FIELDS},
                                  **aim_from_yaml(load_yaml_map(SENTRY), SENTRY.name)}}
            if action == 'save':
                current = simulation.profile_values()
                dump_with_comments(self.path, {**{key: current[key] for key in RIG_FIELDS}, **aim_to_yaml(current)})
                return {}
            raise ValueError('后端参数操作格式有误')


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
        self.source = SENTRY
        self.path = directory / 'observation_live.local.yaml'
        self.current = None

    def _initialize(self):
        if self.current is not None:
            return
        vehicle = load_yaml_map(self.source)
        self.defaults = validate_live({'window_s': 30, 'plotter_host': vehicle.get('plotter_host', '127.0.0.1'),
                                       'plotter_port': vehicle.get('plotter_port', 9870)})
        try:
            self.saved, self.origin = self._read()
        except FileNotFoundError:
            self.saved = self.defaults.copy()
            self.origin = f'默认值 · {self.source}'
        self.current = self.saved.copy()

    def _read(self):
        values = load_yaml_map(self.path)
        checked = validate_live({**self.defaults, **values})
        origin = str(self.path) if values.keys() == checked.keys() else f'{self.path} · 缺项采用默认值'
        return checked, origin

    def _describe(self):
        return dict(defaults=self.defaults, current=self.current, saved=self.saved, origin=self.origin, path=str(self.path))

    def describe(self):
        with self.lock:
            self._initialize()
            return self._describe()

    def update(self, payload):
        if not isinstance(payload, dict):
            raise ValueError('观测配置操作格式有误')
        action = payload.get('action')
        with self.lock:
            self._initialize()
            if action == 'apply' and payload.keys() == {'action', 'values'}:
                self.current = validate_live(payload['values'])
            elif action == 'save' and payload.keys() == {'action'}:
                write_yaml(self.path, self.current)
                self.saved = self.current.copy()
                self.origin = str(self.path)
            elif action == 'reload' and payload.keys() == {'action'}:
                self.saved, self.origin = self._read()
            else:
                raise ValueError('观测配置操作格式有误')
            return self._describe()
