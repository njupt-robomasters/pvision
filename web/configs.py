"""车端配置文件的选择、默认指针、已应用改动和带注释写回。

每个数据源（实车、仿真）各有一个 Profile：选用的 configs/*.yaml 和网页已应用但未保存的改动。
可选的配置文件是 configs/ 下带全部三组参数的完整配置，默认项登记在 configs/system.yaml 的 default 段。
configs/ 不入库（每台机器自己标定、自己调参），仓库里只放 configs.default/ 模板，缺文件时由 pvision.sh 复制。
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
from sim.settings import SIM_KEYS, read_settings

ROOT = Path(__file__).resolve().parents[1]
CONFIGS = ROOT / 'configs'
SYSTEM = CONFIGS / 'system.yaml'  # 系统设置 + 默认配置登记
SOURCES = ('real', 'sim')
ASSETS = ROOT / 'assets'
TOP_KEY = re.compile(r'^(?P<key>[A-Za-z_][A-Za-z0-9_]*):(?:[^#]*?)(?P<comment>\s+#.*)?$')
SECTIONS = {'backend': params.BACKEND_GROUPS, 'frontend': params.FRONTEND_GROUPS,
            'link': params.LINK_GROUPS}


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


def list_configs():
    """configs/ 下完整的运行配置：识别模型、相机内外参与仿真环境参数都在。

    实车与仿真各一份，两份都能当仿真源用；camera_test 的局部配置和 system.yaml 登记表不列。
    """
    result = []
    for path in sorted(CONFIGS.glob('*.yaml')):
        try:
            values = load_map(path)
        except (ValueError, OSError):
            continue
        if 'model_path' in values and 'camera_matrix' in values and SIM_KEYS <= values.keys():
            result.append(relative(path))
    return result


def model_choices():
    return {'model_path': sorted(relative(path) for path in ASSETS.glob('*.xml') if 'buff' not in path.name)}


def read_registry():
    """默认配置登记：system.yaml 的 default 段，缺项回落到 configs/<源>.yaml。"""
    try:
        values = load_map(SYSTEM).get('default')
    except (FileNotFoundError, ValueError):
        values = None
    section = values if isinstance(values, dict) else {}
    return {source: str(section.get(source) or f'configs/{source}.yaml') for source in SOURCES}


def read_default(source):
    return read_registry()[source]


def write_default(source, path):
    """改 system.yaml 的 default 段：只动这两行，其余设置与注释原样留着。"""
    values = read_registry()
    values[source] = relative(path)
    try:
        lines = SYSTEM.read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        lines = ['# 系统设置', '']
    output, inside, written = [], False, set()
    for line in lines:
        if re.match(r'^default:\s*$', line):
            inside = True
            output.append(line)
            continue
        if inside and line[:1] in (' ', '\t'):
            key = line.strip().split(':', 1)[0]
            if key in values:
                output.append(f'  {key}: {values[key]}')
                written.add(key)
            else:
                output.append(line)
            continue
        inside = False
        output.append(line)
    missing = [key for key in SOURCES if key not in written]
    if missing:
        if not any(re.match(r'^default:\s*$', line) for line in output):
            output += ['', '# 默认配置登记表：`pvision.sh run` 与网页「设为默认」读写本段',
                       'default:']
        output += [f'  {key}: {values[key]}' for key in missing]
    write_text(SYSTEM, '\n'.join(output) + '\n')


def resolve(name):
    """只允许 configs/ 下的 yaml。"""
    path = (ROOT / name).resolve()
    if path.parent != CONFIGS.resolve() or path.suffix != '.yaml' or not path.exists():
        raise ValueError(f'配置文件须为 configs/ 下已有的 yaml：{name}')
    return path


class Profile:
    def __init__(self, source, name=None):
        """source 决定可选的目录（real / sim）；name 为空时取该目录登记的默认配置。"""
        if source not in SOURCES:
            raise ValueError(f'未知数据源：{source}')
        self.lock = threading.RLock()
        self.source = source
        self.path = resolve(name or read_default(source))
        self.applied = {}  # 分组 → 已应用的字段值（覆盖文件）
        self.settings = {}  # 仿真环境参数里已应用未写盘的改动（仅仿真源有）
        self.directory = tempfile.TemporaryDirectory(prefix='sp_web.')
        self.version = 0

    def file_values(self, section):
        return params.from_yaml(load_map(self.path), SECTIONS[section], self.path.name)

    def current(self, section):
        with self.lock:
            return {**self.file_values(section), **self.applied.get(section, {})}

    def dirty(self):
        """有已应用到内存但没写盘的内容（分区参数或仿真参数）。"""
        with self.lock:
            return any(self.applied.values()) or bool(self.settings)

    def applied_count(self):
        """已应用到内存、还没写盘的字段数：页头据此显示「N 项待保存」。"""
        with self.lock:
            return sum(len(values) for values in self.applied.values()) + len(self.settings)

    def apply_settings(self, values):
        """仿真参数应用到内存：只记与文件不同的键，全部改回文件值时视为没有改动。"""
        with self.lock:
            file_values = read_settings(self.path)
            self.settings = {key: value for key, value in values.items() if file_values.get(key) != value}

    def describe(self, section):
        with self.lock:
            file_values = self.file_values(section)
            return {'path': relative(self.path), 'absolute': str(self.path),
                    'files': list_configs(),
                    'default': read_default(self.source), 'fields': params.schema(SECTIONS[section], model_choices()),
                    'file': file_values, 'current': {**file_values, **self.applied.get(section, {})},
                    'dirty': bool(self.applied.get(section)), 'pending': self.applied_count()}

    def merged(self):
        """文件内容叠加全部已应用改动，供车端或仿真后端加载。"""
        with self.lock:
            config = load_map(self.path)
            for section, values in self.applied.items():
                # 已应用只存改动项，to_yaml 展开两点补偿时要同组四个键齐全，先用文件值补齐
                config.update(params.to_yaml({**self.file_values(section), **values}))
            config.update(self.settings)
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
            if self.applied.get(section):
                values = {**self.file_values(section), **self.applied[section]}
                dump_with_comments(self.path, params.to_yaml(values))
            self.applied.pop(section, None)

    def save_all(self):
        """整文件保存：所有分区参数与仿真参数一起落盘。

        只写真正改过的键，没改的行连同注释原样留着，不被重新排版。
        """
        with self.lock:
            values = {}
            for section in SECTIONS:
                applied = self.applied.get(section)
                if applied:
                    values.update(params.to_yaml({**self.file_values(section), **applied}))
            values.update(self.settings)
            if values:
                dump_with_comments(self.path, values)
            self.applied.clear()
            self.settings.clear()

    def reset(self):
        """丢掉内存里的已应用改动，回到文件内容。"""
        with self.lock:
            self.applied.clear()
            self.settings.clear()

    def apply_keys(self, section, values):
        """标定结果这类不在分组里的键：先写进内存的已应用改动，页头保存时才落盘。"""
        with self.lock:
            self.applied.setdefault(section, {}).update(values)

    def write_keys(self, values):
        """标定结果等直接写文件的键（不经过已应用状态）。"""
        with self.lock:
            dump_with_comments(self.path, values)

    def select(self, name):
        with self.lock:
            self.path = resolve(name)
            self.applied.clear()
            self.settings.clear()

    def set_default(self):
        with self.lock:
            write_default(self.source, self.path)
