"""车端配置文件的选择、默认指针、已应用改动和带注释写回。

每个数据源（实车、仿真）各有一个 Profile：选用的 configs/*.yaml 和网页已应用但未保存的改动。
状态保存在服务进程内存，所有浏览器看到同一份；服务重启后回到文件内容。
"""
import json
import os
import re
import tempfile
import threading
from pathlib import Path

import yaml

import params

ROOT = Path(__file__).resolve().parents[1]
CONFIGS = ROOT / 'configs'
SYSTEM = CONFIGS / 'system.yaml'  # 默认配置登记表：real / sim 各指向一个配置文件
DIRECTORIES = {'real': CONFIGS / 'real', 'sim': CONFIGS / 'sim'}  # 数据源目录，各自放若干配置文件
ASSETS = ROOT / 'assets'
TOP_KEY = re.compile(r'^(?P<key>[A-Za-z_][A-Za-z0-9_]*):(?:[^#]*?)(?P<comment>\s+#.*)?$')
SECTIONS = {'backend': params.BACKEND_GROUPS, 'frontend': params.FRONTEND_GROUPS,
            'system': params.SYSTEM_GROUPS, 'link': params.LINK_GROUPS}


def relative(path):
    path = Path(path).resolve()
    return path.relative_to(ROOT).as_posix() if path.is_relative_to(ROOT) else str(path)


def load_map(path):
    try:
        values = yaml.safe_load(Path(path).read_text(encoding='utf-8'))
    except yaml.YAMLError as error:
        raise ValueError(f'{Path(path).name} 的 YAML 格式有误：{error}') from error
    if not isinstance(values, dict):
        raise ValueError(f'{Path(path).name} 须为 YAML 映射')
    return values


def write_text(path, text):
    path = Path(path)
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


def dump_with_comments(path, values):
    """按原文件逐行替换顶层键的值，保留注释和顺序；原文件没有的键追加在末尾。"""
    path = Path(path)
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


def list_configs(source):
    """某个数据源目录下可作为车端参数的配置（含识别模型与相机内参）。"""
    directory = DIRECTORIES[source]
    result = []
    for path in sorted(directory.glob('*.yaml')):
        try:
            values = load_map(path)
        except (ValueError, OSError):
            continue
        if 'model_path' in values and 'camera_matrix' in values:
            result.append(relative(path))
    return result


def model_choices():
    return {'model_path': sorted(relative(path) for path in ASSETS.glob('*.xml') if 'buff' not in path.name)}


def read_registry():
    try:
        values = load_map(SYSTEM)
    except (FileNotFoundError, ValueError):
        values = {}
    return {source: str(values.get(source) or f'configs/{source}/{source}.yaml') for source in DIRECTORIES}


def read_default(source):
    return read_registry()[source]


def write_default(source, path):
    values = read_registry()
    values[source] = relative(path)
    order = ['real', 'sim']
    lines = ['# 默认配置登记表：`pvision.sh run`、网页「设为默认」读写本文件',
             '# 实车默认取 real，仿真默认取 sim；两行都相对仓库根目录']
    lines += [f'{key}: {values[key]}' for key in order]
    write_text(SYSTEM, '\n'.join(lines) + '\n')


def resolve(name):
    """只允许 real/ 与 sim/ 下的 yaml。"""
    path = (ROOT / name).resolve()
    allowed = {directory.resolve() for directory in DIRECTORIES.values()}
    if path.parent not in allowed or path.suffix != '.yaml' or not path.exists():
        raise ValueError(f'配置文件须为 configs/real 或 configs/sim 下已有的 yaml：{name}')
    return path


class Profile:
    def __init__(self, source, name=None):
        """source 决定可选的目录（real / sim）；name 为空时取该目录登记的默认配置。"""
        if source not in DIRECTORIES:
            raise ValueError(f'未知数据源：{source}')
        self.lock = threading.RLock()
        self.source = source
        self.path = resolve(name or read_default(source))
        self.applied = {}  # 分组 → 已应用的字段值（覆盖文件）
        self.directory = tempfile.TemporaryDirectory(prefix='sp_web.')
        self.version = 0

    def file_values(self, section):
        return params.from_yaml(load_map(self.path), SECTIONS[section], self.path.name)

    def current(self, section):
        with self.lock:
            return {**self.file_values(section), **self.applied.get(section, {})}

    def describe(self, section):
        with self.lock:
            file_values = self.file_values(section)
            return {'path': relative(self.path), 'absolute': str(self.path), 'files': list_configs(self.source),
                    'default': read_default(self.source), 'fields': params.schema(SECTIONS[section], model_choices()),
                    'file': file_values, 'current': {**file_values, **self.applied.get(section, {})},
                    'dirty': bool(self.applied.get(section))}

    def merged(self):
        """文件内容叠加全部已应用改动，供车端或仿真后端加载。"""
        with self.lock:
            config = load_map(self.path)
            for values in self.applied.values():
                config.update(params.to_yaml(values))
            return config

    def write_merged(self, extra=None):
        with self.lock:
            self.version += 1
            target = Path(self.directory.name) / f'applied_{self.version}.yaml'
            target.write_text(yaml.safe_dump({**self.merged(), **(extra or {})}, allow_unicode=True, sort_keys=False),
                              encoding='utf-8')
            for old in Path(self.directory.name).glob('applied_*.yaml'):
                if old != target:
                    old.unlink(missing_ok=True)
            return target

    def validate(self, section, values):
        return params.validate(values, SECTIONS[section], model_choices())

    def apply(self, section, values):
        with self.lock:
            checked = self.validate(section, values)
            file_values = self.file_values(section)
            changes = {key: value for key, value in checked.items() if file_values.get(key) != value}
            previous = self.applied.get(section, {})
            if changes:
                self.applied[section] = changes
            else:
                self.applied.pop(section, None)
            return checked, previous

    def save(self, section):
        with self.lock:
            dump_with_comments(self.path, params.to_yaml(self.current(section)))
            self.applied.pop(section, None)

    def write_keys(self, values):
        """标定结果等直接写文件的键（不经过已应用状态）。"""
        with self.lock:
            dump_with_comments(self.path, values)

    def select(self, name):
        with self.lock:
            path = resolve(name)
            if path.parent != DIRECTORIES[self.source].resolve():
                raise ValueError(f'{self.source} 只能选用 configs/{self.source}/ 下的配置：{name}')
            self.path = path
            self.applied.clear()

    def set_default(self):
        with self.lock:
            write_default(self.source, self.path)
