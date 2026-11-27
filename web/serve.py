import argparse
import errno
import glob
import json
import mimetypes
import os
import select
import struct
import sys
import time
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from websocket import CLOSE, TEXT, Reader, ProtocolError, accept_key, binary, close, text

mimetypes.add_type('text/javascript', '.js')
mimetypes.add_type('text/css', '.css')

try:
    from calibration import Calibration, validate_values
except ImportError as error:  # 缺 cv2 / numpy 时给出可执行的修法，而不是整页 traceback
    raise SystemExit(
        f'网页服务缺少 Python 依赖（{error.name}）：执行 `bash pvision.sh install-deps`，'
        f'或手动安装 `sudo apt-get install -y python3-numpy python3-opencv`') from None
from configs import Profile, list_configs, load_map, model_choices, read_default, relative, resolve
import diagnostics
from live import LiveLink
from sim.aim import AimBackend
from sim.session import Simulation, needs_tracker_rebuild
from sim.settings import FIELDS, FLAGS, drive_command, read_settings
from sim.world import FlatWorld
from system import (describe as sys_describe, run as sys_run, read_prefs, validate_prefs,
                    write_prefs, sweep_logs, clear_logs)

BUILD = Path(__file__).resolve().parents[1] / 'build'
ROOT = Path(__file__).resolve().parents[1]


class Handler(SimpleHTTPRequestHandler):
    # WebSocket 升级要求 HTTP/1.1；其余响应都带 Content-Length，可以保持长连接
    protocol_version = 'HTTP/1.1'
    # 长连接空闲多久回收线程；WebSocket 自己会改成 30 s
    timeout = 120

    def __init__(self, *args, simulation=None, live=None, sim_profile=None,
                 car_profile=None, calibration=None, **kwargs):
        self.simulation = simulation
        self.live = live
        self.sim_profile = sim_profile
        self.car_profile = car_profile
        self.calibration = calibration
        super().__init__(*args, directory=BUILD / 'web', **kwargs)

    def end_headers(self):
        # 静态资源也禁缓存：迭代快，浏览器拿着旧 JS 会让人对着旧页面调 bug
        buffered = b''.join(getattr(self, '_headers_buffer', ()) or ())
        if b'Cache-Control' not in buffered:
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, format, *args):
        # 与自瞄日志同一套前缀：[YYYY-MM-DD HH:MM:SS] [web] ...，两边可以直接对照时间
        stamp = time.strftime('%Y-%m-%d %H:%M:%S')
        sys.stderr.write('[%s] [web] %s\n' % (stamp, format % args))

    def log_request(self, code='-', size='-'):
        path = urlsplit(self.path).path
        quiet = {'/api/sim/session', '/api/live/telemetry', '/api/live/image'}
        if code in (HTTPStatus.OK, HTTPStatus.NO_CONTENT) and path in quiet:
            return
        super().log_request(code, size)

    def send_json(self, status, data, headers=None):
        if isinstance(data, (dict, list, type(None))):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.send_header('Content-Length', len(data))
        self.end_headers()
        self.wfile.write(data)

    def send_binary(self, content_type, data):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', len(data))
        self.end_headers()
        self.wfile.write(data)

    def send_download(self, data, name):
        # 浏览器另存为：文件名带导出时刻，同一天多份也不会互相覆盖
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-ndjson; charset=utf-8')
        self.send_header('Content-Disposition', f'attachment; filename="{name}"')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', len(data))
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, message):
        self.send_json(status, {'error': message})

    def read_body(self, max_size=65536):
        size = int(self.headers.get('Content-Length', '0'))
        if not 0 < size <= max_size:
            raise ValueError('请求体长度超出范围')
        if self.headers.get_content_type() != 'application/json':
            raise ValueError('请求须为 JSON')
        return json.loads(self.rfile.read(size))

    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        if path == '/ws':
            return self.serve_websocket()
        if path in ('/index.html', '/pvision.html', '/settings.html'):
            self.send_response(302)
            self.send_header('Location', '/')
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        try:
            if path == '/api/sources':
                return self.send_json(200, {'sim': self.simulation is not None, 'live': self.live is not None})
            if path.startswith('/api/sim/'):
                return self.handle_sim_get(path[9:], url)
            if path.startswith('/api/live/'):
                return self.handle_live_get(path[10:], url)
            if path.startswith('/api/params/'):
                return self.handle_params_get(path[12:])
            if path == '/api/link/ports':
                return self.send_json(200, {'ports': serial_ports()})
            if path == '/api/calibration/detect':
                # 实时画面找棋盘格：只在页面开预览时轮询，规格由页面按输入框传进来
                if self.live is None:
                    return self.error(503, '车端调试链路未启动')
                result = self.live.latest_image()
                if result is None:
                    return self.error(404, '暂无画面')
                query = parse_qs(url.query)
                cols = int(query.get('cols', ['0'])[0] or 0)
                rows = int(query.get('rows', ['0'])[0] or 0)
                return self.send_json(200, self.calibration.detect(result[1], cols, rows))
            if path == '/api/calibration':
                state = self.calibration.describe()
                state['current'] = calibration_current(self.car_profile)
                state['path'] = relative(self.car_profile.path)
                return self.send_json(200, state)
            if path == '/api/diagnostics':
                return self.send_json(200, {'files': diagnostics.files(), 'prefs': read_prefs()['export']})
            if path.startswith('/api/diagnostics/'):
                # 下载：只认 logs/ 下的 diag-*.jsonl，文件名不合法按 404 处理
                file = diagnostics.resolve(path[len('/api/diagnostics/'):])
                return self.send_download(file.read_bytes(), file.name)
            if path == '/api/system':
                return self.send_json(200, sys_describe())
            return super().do_GET()
        except Exception as error:
            self.error(500, str(error))

    def do_POST(self):
        url = urlsplit(self.path)
        path = url.path
        try:
            if path.startswith('/api/sim/'):
                return self.handle_sim_post(path[9:])
            if path.startswith('/api/live/'):
                return self.handle_live_post(path[10:])
            if path.startswith('/api/params/'):
                return self.handle_params_post(path[12:])
            if path == '/api/calibration/add':
                return self.handle_calibration_add()
            if path == '/api/calibration/pattern':
                payload = self.read_body()
                # 规格变了会清空抓拍：告诉页面清了几张，免得以为样本还在
                return self.send_json(200, {'cleared': self.calibration.set_pattern(payload)})
            if path == '/api/calibration/clear':
                self.read_body()
                self.calibration.clear()
                return self.send_json(200, {})
            if path == '/api/calibration/calibrate':
                result = self.calibration.calibrate()
                return self.send_json(200, result)
            if path == '/api/calibration/handeye':
                self.read_body()
                # 内参取当前配置：文件值叠加已应用到内存的改动，页面格子里改过还没应用的不算
                config = self.car_profile.merged()
                for key in ('camera_matrix', 'distort_coeffs', 'R_gimbal2imubody'):
                    if key not in config:
                        raise ValueError(f'当前配置缺少 {key}，先求解内参并应用')
                return self.send_json(200, self.calibration.solve_handeye(
                    config['camera_matrix'], config['distort_coeffs'], config['R_gimbal2imubody']))
            if path == '/api/calibration/apply':
                payload = self.read_body()
                self._profile_for('real').apply_keys('frontend', validate_values(payload['values']))
                return self.send_json(200, {})
            if path == '/api/calibration/write':
                payload = self.read_body()
                profile = self._profile_for(payload.get('source', 'real'))
                profile.write_keys(validate_values(payload['values']))
                return self.send_json(200, {})
            if path == '/api/diagnostics/save':
                payload = self.read_body()
                if self.live is None:
                    raise RuntimeError('车端调试链路未启动')
                prefs = read_prefs()
                seconds = payload.get('seconds', prefs['export']['seconds'])
                # 备注并进上下文：读包的人先看到「这次在看什么」
                context = dict(payload.get('context') or {})
                note = str(payload.get('note') or '').strip()
                if note:
                    context['note'] = note[:200]
                info = diagnostics.save(self.live, self.car_profile, seconds, prefs, context=context)
                info['removed'] = diagnostics.sweep(prefs)
                return self.send_json(200, info)
            if path == '/api/diagnostics/remove':
                payload = self.read_body()
                return self.send_json(200, diagnostics.remove(payload['name']))
            if path == '/api/diagnostics/clear':
                return self.send_json(200, diagnostics.clear())
            if path == '/api/system/action':
                payload = self.read_body()
                sys_run(payload.get('action'))
                return self.send_json(200, {})
            if path == '/api/system/logs/clear':
                self.read_body()
                return self.send_json(200, clear_logs())
            if path == '/api/system/prefs':
                payload = self.read_body()
                prefs = validate_prefs(payload)
                write_prefs(prefs)
                self.apply_prefs(prefs)
                return self.send_json(200, {'prefs': prefs, 'removed': sweep_logs(prefs)})
            return self.error(404, '不存在的接口')
        except (ValueError, OverflowError) as error:
            self.error(400, str(error))
        except FileNotFoundError as error:
            self.error(404, f'文件不存在：{Path(error.filename).name}')
        except RuntimeError as error:
            self.error(503, str(error))
        except Exception as error:
            self.error(500, str(error))

    # ---- 实时通道 ----
    def serve_websocket(self):
        key = self.headers.get('Sec-WebSocket-Key')
        if 'websocket' not in self.headers.get('Upgrade', '').lower() or not key:
            return self.error(400, '需要 WebSocket 握手')
        self.send_response(101, 'Switching Protocols')
        self.send_header('Upgrade', 'websocket')
        self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', accept_key(key))
        self.end_headers()
        self.close_connection = True
        try:
            Stream(self).run()
        except (ConnectionError, OSError, ProtocolError):
            pass

    # ---- 仿真 ----
    def handle_sim_get(self, endpoint, url):
        if self.simulation is None:
            return self.error(503, '仿真服务未启动')
        if endpoint == 'session':
            query = parse_qs(url.query, max_num_fields=3)
            epoch = int(query.get('epoch', [-1])[0])
            since = parse_since(query)
            window = float(query.get('window', [30])[0])
            return self.send_json(200, self.simulation.snapshot(epoch, since, window))
        if endpoint == 'settings':
            # fields: 名称 → [下限, 上限]，None 表示不限；前端据此设置 input 的 min/max
            bounds = {name: list(limit) for name, limit in FIELDS.items()}
            bounds.update({name: [None, None] for name in FLAGS})
            return self.send_json(200, {'fields': bounds, 'current': self.simulation.settings,
                                        'path': relative(self.sim_profile.path), 'dirty': self.sim_profile.dirty()})
        return self.error(404, '不存在的仿真接口')

    def handle_sim_post(self, endpoint):
        if self.simulation is None:
            return self.error(503, '仿真服务未启动')
        if endpoint == 'session':
            payload = self.read_body()
            epoch = self.simulation.update(drive_command(payload))
            return self.send_json(200, {'epoch': epoch})
        return self.error(404, '不存在的仿真接口')

    # ---- 实车 ----
    def handle_live_get(self, endpoint, url):
        if self.live is None:
            return self.error(503, '车端调试链路未启动')
        if endpoint == 'rig-series':
            # 响应测试的原始曲线：网页带 since 拉增量，数据全部出自服务端
            query = parse_qs(url.query, max_num_fields=3)
            since = query.get('since', [None])[0]
            return self.send_json(200, self.live.rig_series(
                None if since in (None, '', 'null') else float(since)))
        if endpoint == 'telemetry':
            query = parse_qs(url.query, max_num_fields=3)
            epoch = int(query.get('epoch', [-1])[0])
            since = parse_since(query)
            window = float(query.get('window', [30])[0])
            return self.send_json(200, self.live.snapshot(epoch, since, window))
        if endpoint == 'capture':
            # 抓原图：车端 DebugLink 的 capture 命令回一帧 PNG 和同帧四元数
            result = self.live.capture()
            png, q = result['png'], result['q_wxyz']
            self.send_response(200)
            self.send_header('Content-Type', 'image/png')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Quaternion', ','.join(f'{value:.6f}' for value in q))
            self.send_header('Content-Length', str(len(png)))
            self.end_headers()
            self.wfile.write(png)
            return
        if endpoint == 'image':
            result = self.live.latest_image()
            if result is None:
                return self.error(404, '暂无画面')
            t, jpeg, scale = result
            self.send_response(200)
            self.send_header('Content-Type', 'image/jpeg')
            self.send_header('Cache-Control', 'no-store')
            # 图像帧时刻与缩放下发给前端，用来把画面和同一时刻的遥测对齐
            self.send_header('X-Frame-Time', str(t))
            self.send_header('X-Frame-Scale', str(scale))
            self.send_header('Content-Length', str(len(jpeg)))
            self.end_headers()
            self.wfile.write(jpeg)
            return
        return self.error(404, '不存在的实车接口')

    def handle_live_post(self, endpoint):
        if self.live is None:
            return self.error(503, '车端调试链路未启动')
        if endpoint in ('cmd', 'rig-fit', 'delay-fit', 'delay-flow', 'delay-begin', 'delay-write'):
            # 网页走 WebSocket，这几条同时开 HTTP 口，方便命令行复算与排查
            payload = self.read_body()
            return self.send_json(200, live_command(self, endpoint, payload))
        if endpoint == 'enemy-color':
            payload = self.read_body()
            return self.send_json(200, live_command(self, endpoint, payload))
        if endpoint == 'config':
            payload = self.read_body()
            return self.send_json(200, live_command(self, endpoint, payload))
        if endpoint == 'capture':
            result = self.live.capture()
            png = result['png']
            q = result.get('q_wxyz') or [1, 0, 0, 0]
            self.send_response(200)
            self.send_header('Content-Type', 'image/png')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Quaternion', ','.join(str(v) for v in q))
            self.send_header('Content-Length', len(png))
            self.end_headers()
            self.wfile.write(png)
            return
        if endpoint == 'enemy-color':
            payload = self.read_body()
            self.live.remember('enemy_color', {'cmd': 'enemy_color', **payload})
            return self.send_json(200, {})
        if endpoint == 'config':
            payload = self.read_body()
            before = self.car_profile.current('backend').copy()
            self.car_profile.select(payload['path'])
            after = self.car_profile.current('backend')
            rebuild = needs_tracker_rebuild(before, after)
            self.live.remember('config', {'cmd': 'config', 'path': str(resolve(payload['path'])), 'rebuild': rebuild})
            return self.send_json(200, {'rebuild': rebuild})
        return self.error(404, '不存在的实车接口')

    def apply_prefs(self, prefs):
        """系统设置应用：推流参数和日志级别立刻下发车端，车端没开就等下次连上重发。"""
        if self.live is None:
            return
        self.live.apply_stream_settings(prefs['stream'])
        try:
            self.live.set_log_level(prefs['log']['level'])
        except RuntimeError:
            pass

    # ---- 参数 ----
    def _profile_for(self, source):
        if source == 'sim':
            return self.sim_profile
        return self.car_profile

    def push_car_config(self, profile, rebuild, detector=False):
        """把内存里生效的参数推给运行中的车端；车端没开就跳过，文件里的改动下次启动自然生效。
        detector=True 时用同一份合并文件让车端重建识别网络，前端页的相机与识别参数应用即生效。"""
        if self.live is None:
            return
        try:
            path = str(profile.write_merged())
            self.live.remember('config', {'cmd': 'config', 'path': path, 'rebuild': rebuild})
            if detector:
                self.live.remember('detector', {'cmd': 'detector', 'path': path, 'camera': False})
        except RuntimeError:
            pass

    def handle_params_get(self, endpoint):
        parts = endpoint.split('/', 1)
        source, section = parts[0], (parts[1] if len(parts) > 1 else None)
        section = section or None  # 尾部斜杠不算分组
        profile = self._profile_for(source)
        if section is None:
            # path 与 configs 都用仓库相对路径，前端才能直接比对上选中项
            return self.send_json(200, {'configs': list_configs(),
                                        'default': read_default(profile.source), 'models': model_choices(),
                                        'path': relative(profile.path), 'dirty': profile.dirty(),
                                        'pending': profile.applied_count()})
        return self.send_json(200, profile.describe(section))

    def handle_params_post(self, endpoint):
        parts = endpoint.split('/', 1)
        source, section = parts[0], (parts[1] if len(parts) > 1 else None)
        section = section or None  # 尾部斜杠不算分组
        profile = self._profile_for(source)
        payload = self.read_body()
        action = payload.get('action')
        if section is None:
            if action == 'select':
                # 仿真源换文件时连仿真参数一起换，文件里没有仿真参数就直接拒绝
                settings = read_settings(resolve(payload['path'])) if source == 'sim' else None
                profile.select(payload['path'])
                if source == 'sim' and self.simulation:
                    self.simulation.profile = profile
                    self.simulation.set_settings(settings)
                return self.send_json(200, {})
            if action == 'set-default':
                profile.set_default()
                return self.send_json(200, {})
            if action in ('save', 'reload'):
                # 整文件操作：分区参数与仿真参数一起落盘 / 一起丢掉内存改动
                if action == 'save':
                    profile.save_all()
                else:
                    profile.reset()
                if source == 'sim' and self.simulation:
                    if action == 'reload':
                        self.simulation.set_settings(read_settings(profile.path))
                    else:
                        self.simulation.reconfigure(True)
                else:
                    self.push_car_config(profile, True, detector=True)
                return self.send_json(200, profile.describe('backend'))
            return self.error(400, '未知操作')
        if action == 'apply':
            before = profile.current(section)
            new_values, _ = profile.apply(section, payload['values'])
            after = new_values
            if source == 'sim' and self.simulation:
                rebuild = needs_tracker_rebuild(before, after)
                self.simulation.reconfigure(rebuild)
            else:
                self.push_car_config(profile, needs_tracker_rebuild(before, after),
                                     detector=section == 'frontend')
            return self.send_json(200, profile.describe(section))
        if action == 'save':
            profile.save(section)
            return self.send_json(200, profile.describe(section))
        if action == 'reload':
            profile.apply(section, profile.file_values(section))
            return self.send_json(200, profile.describe(section))
        return self.error(400, '未知操作')

    # ---- 标定 ----
    def handle_calibration_add(self):
        length = int(self.headers.get('Content-Length', '0'))
        if not 0 < length <= 50 * 1024 * 1024:
            raise ValueError('图像大小超出范围（最大 50 MB）')
        q_header = self.headers.get('X-Quaternion', '')
        try:
            q_wxyz = [float(value) for value in q_header.split(',')]
            if len(q_wxyz) != 4:
                raise ValueError
        except ValueError:
            raise ValueError('X-Quaternion 须为 w,x,y,z 四个浮点数') from None
        png = self.rfile.read(length)
        return self.send_json(200, self.calibration.add(png, q_wxyz))


class Stream:
    """一条网页 WebSocket。

    遥测由服务端定时推送，网页不再轮询：仿真帧、实车遥测与实车画面走这条连接，
    仿真 / 实车实时命令也从这里上行。参数文件、标定、系统操作仍是 HTTP 接口。
    """

    PUSH_S = 0.012  # 约 80 Hz：推流上限 60 fps 时不能被服务端节流卡住
    MAX_FRAMES_PER_PUSH = 40  # 一次推送最多带的帧数，网页慢时丢弃积压而不是无限排队

    def __init__(self, handler):
        self.handler = handler
        self.connection = handler.connection
        self.reader = Reader(self.connection)
        self.watches = {'sim': False, 'live': False, 'image': False}
        # 每个数据源各自的游标：网页只收 since 之后的新帧，视野窗口由网页指定
        self.cursors = {name: {'epoch': -1, 'since': None, 'window': 30.0} for name in ('sim', 'live')}
        self.image_time = None
        self.missing = set()
        self.next_push = 0.0
        self.closed = False

    def run(self):
        self.connection.settimeout(30.0)
        while not self.closed:
            timeout = max(0.0, self.next_push - time.monotonic())
            try:
                ready = self.reader.readable() or select.select([self.connection], [], [], timeout)[0]
                if ready:
                    opcode, payload = self.reader.message()
                    if opcode == CLOSE:
                        self.send_close()
                        return
                    if opcode == TEXT:
                        self.dispatch(payload)
            except (ConnectionError, OSError, ProtocolError):
                return
            self.push()

    # ---- 上行 ----
    def dispatch(self, payload):
        try:
            message = json.loads(payload)
        except ValueError:
            return
        ident = message.get('id')
        try:
            data = self.command(message.get('op'), message)
        except (KeyError, TypeError, ValueError, RuntimeError, OSError) as error:
            return self.send({'id': ident, 'ok': False, 'error': str(error)})
        if ident is not None:
            self.send({'id': ident, 'ok': True, 'data': data})

    def command(self, op, message):
        if op == 'ping':
            # 网页用它估算两端时钟偏差，把画面时刻换算成本机时间算延迟
            return {'t': time.time()}
        if op == 'watch':
            for name in ('sim', 'live', 'image'):
                if name in message:
                    self.watches[name] = bool(message[name])
            self.next_push = 0.0  # 新订阅立刻推一帧，页面不用等一个周期
            return None
        if op == 'window':
            self.cursors[message['source']]['window'] = float(message['value'])
            return None
        if op == 'reset':
            self.cursors[message['source']]['since'] = None
            return None
        if op == 'sim':
            if self.handler.simulation is None:
                raise RuntimeError('仿真服务未启动')
            return {'epoch': self.handler.simulation.update(drive_command(message['body']))}
        if op == 'live':
            return live_command(self.handler, message['path'], message['body'])
        raise ValueError(f'未知操作 {op}')

    # ---- 下行 ----
    def push(self):
        now = time.monotonic()
        if now < self.next_push:
            return
        self.next_push = now + self.PUSH_S
        for name in ('sim', 'live'):
            if not self.watches[name]:
                continue
            source = self.handler.simulation if name == 'sim' else self.handler.live
            if source is None:
                # 只报告一次：这一路服务没启动，网页照常显示另一路
                if name not in self.missing:
                    self.missing.add(name)
                    self.send({'type': name, 'error': '仿真服务未启动' if name == 'sim' else '车端调试链路未启动'})
                continue
            cursor = self.cursors[name]
            try:
                snapshot = source.snapshot(cursor['epoch'], cursor['since'], cursor['window'])
            except (RuntimeError, ValueError) as error:
                self.send({'type': name, 'error': str(error)})
                self.watches[name] = False
                continue
            cursor['epoch'] = snapshot['epoch']
            cursor['since'] = snapshot['latest_id']
            # 网页渲染慢时积压只会越滚越大：一次最多给 40 帧，超出就只发最近的，
            # 曲线略有断点也比发送缓冲无限堆积、整页越来越卡强
            frames = snapshot.get('frames') or []
            if len(frames) > self.MAX_FRAMES_PER_PUSH:
                snapshot['frames'] = frames[-self.MAX_FRAMES_PER_PUSH:]
                snapshot['dropped'] = len(frames) - self.MAX_FRAMES_PER_PUSH
            self.send({'type': name, 'data': snapshot})
        if self.watches['image'] and self.handler.live is not None:
            self.push_image()

    def push_image(self):
        result = self.handler.live.latest_image()
        if result is None:
            return
        moment, jpeg, scale = result
        if moment == self.image_time:
            return
        self.image_time = moment
        # 二进制帧：4 字节大端头长度 + JSON 头（时刻、缩放、发出时刻）+ JPEG
        # sent 是服务器墙上时钟，网页配上 ping 估的偏差就能算出端到端延迟
        header = json.dumps({'time': moment, 'scale': scale, 'sent': time.time()}).encode()
        try:
            self.connection.sendall(binary(struct.pack('>I', len(header)) + header + jpeg))
        except OSError:
            self.closed = True

    def send(self, message):
        try:
            self.connection.sendall(text(json.dumps(message, ensure_ascii=False)))
        except OSError:
            self.closed = True

    def send_close(self):
        try:
            self.connection.sendall(close())
        except OSError:
            pass


def calibration_current(profile):
    """当前配置里的内外参：标定页据此把新结果与旧值并排显示，写入前先看差多少。"""
    if profile is None:
        return {}
    try:
        values = load_map(profile.path)
    except (ValueError, OSError):
        return {}
    keys = ('camera_matrix', 'distort_coeffs', 'image_width', 'image_height',
            'R_camera2gimbal', 't_camera2gimbal')
    return {key: values[key] for key in keys if key in values}


def live_command(handler, path, payload):
    """实车命令：cmd 直接下发并等应答；enemy_color / config 记入会话，车端重连后重发。"""
    live = handler.live
    if live is None:
        raise RuntimeError('车端调试链路未启动')
    if path == 'cmd':
        return live.send(payload) or {}
    if path == 'enemy-color':
        live.remember('enemy_color', {'cmd': 'enemy_color', **payload})
        return {}
    if path == 'delay-begin':
        live.start_delay(payload['seconds'])
        return {}
    if path == 'delay-flow':
        live.set_flow(bool(payload.get('on')))
        return {'flow': bool(payload.get('on'))}
    if path == 'delay-fit':
        return live.delay_fit(payload.get('seconds', 6.0), payload.get('limit', 0.2))
    if path == 'rig-fit':
        # 云台响应的延迟、幅值比、角加速度都在服务端拟合，网页只显示
        return live.rig_fit(payload.get('seconds', 6.0), payload.get('limit', 0.3),
                            payload.get('axis', 'yaw'), payload.get('mode', 'sine'))
    if path == 'delay-write':
        value = round(float(payload['value']), 4)
        handler.car_profile.write_keys({'image_delay_s': value})
        # 写盘后让车端按新文件重建 Aimer，新值立刻参与外推；车端不在线就等下次重载
        try:
            live.remember('config', {'cmd': 'config', 'path': str(handler.car_profile.path),
                                     'rebuild': False})
            applied = True
        except RuntimeError:
            applied = False
        return {'value': value, 'path': relative(handler.car_profile.path), 'applied': applied}
    if path == 'config':
        before = handler.car_profile.current('backend').copy()
        handler.car_profile.select(payload['path'])
        rebuild = needs_tracker_rebuild(before, handler.car_profile.current('backend'))
        live.remember('config', {'cmd': 'config', 'path': str(resolve(payload['path'])), 'rebuild': rebuild})
        return {'rebuild': rebuild}
    raise KeyError(path)


def parse_since(query):
    """since=now 表示不要历史只取当前状态，网页靠它从打开时刻开始记录。"""
    raw = query.get('since', ['-1'])[0]
    return None if raw == 'now' else int(raw)


# 串口驱动：USB CDC、常见 USB 转串口芯片，以及主板原生 UART
SERIAL_DRIVERS = {'cdc_acm', 'usbserial', 'usb_serial', 'ch341-uart', 'ch34x', 'cp210x', 'ftdi_sio',
                  'pl2303', 'option', 'serial8250'}


def serial_ports(sysfs='/sys', devices='/dev'):
    """本机真实串口：sysfs 里带 device、驱动属于串口芯片的 tty 节点。

    虚拟终端和 pty 没有 device 链接，WSL 的 ttyS* 驱动是 serial-base 的 port 占位，一并排除。
    不打开设备探测：打开会拉 DTR，可能复位下位机。探测为空时选择框留空，仍可手输。
    """
    ports = []
    for entry in sorted(glob.glob(os.path.join(sysfs, 'class/tty/*'))):
        name = os.path.basename(entry)
        device = os.path.realpath(os.path.join(entry, 'device'))
        driver = os.path.basename(os.path.realpath(os.path.join(device, 'driver')))
        path = os.path.join(devices, name)
        if driver in SERIAL_DRIVERS and os.path.isdir(device) and os.path.exists(path):
            ports.append(path)
    return ports


def main():
    parser = argparse.ArgumentParser(description='sp_cdc 网页调试台')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--sim-config', default=None, help='仿真初始配置（默认取 configs/system.yaml 的 default 段）')
    parser.add_argument('--car-config', default=None, help='实车初始配置（默认取 configs/system.yaml 的 default 段）')
    parser.add_argument('--car-socket', default='/tmp/pvision.sock', help='车端 DebugLink 的 Unix 域套接字路径')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--sim-only', action='store_true', help='只启仿真，不连车端')
    modes.add_argument('--car-only', action='store_true', help='只连车端，不启仿真')
    options = parser.parse_args()

    def local_addresses():
        """本机全部网卡的 IPv4：小电脑常有线无线各一块，逐个打印便于在手机或另一台电脑上选对地址。"""
        import socket as sock
        found = []
        try:
            import fcntl
            import struct
            for _, name in sock.if_nameindex():
                with sock.socket(sock.AF_INET, sock.SOCK_DGRAM) as probe:
                    try:
                        packed = fcntl.ioctl(probe.fileno(), 0x8915,  # SIOCGIFADDR
                                             struct.pack('256s', name[:15].encode()))
                    except OSError:
                        continue
                    found.append(sock.inet_ntoa(packed[20:24]))
        except (ImportError, OSError):
            # 非 Linux：主机名解析加一条默认路由探路
            try:
                found.extend(info[4][0] for info in sock.getaddrinfo(sock.gethostname(), None, sock.AF_INET))
            except OSError:
                pass
            with sock.socket(sock.AF_INET, sock.SOCK_DGRAM) as probe:
                try:
                    probe.connect(('8.8.8.8', 80))
                    found.append(probe.getsockname()[0])
                except OSError:
                    pass
        unique = [address for address in dict.fromkeys(found) if not address.startswith('127.')]
        return unique or ['0.0.0.0']

    simulation = live_link = backend = sim_profile = car_profile = None
    calibration = Calibration()

    try:
        car_profile = Profile('real', options.car_config)
        if not options.car_only:
            sim_profile = Profile('sim', options.sim_config)
            settings = read_settings(sim_profile.path)
            backend = AimBackend(BUILD / 'pvision_sim')
            simulation = Simulation(FlatWorld(backend.model()), settings, sim_profile, backend)
        if not options.sim_only:
            live_link = LiveLink(options.car_socket, stream=read_prefs()['stream'])
        # 启动时按系统设置回收一次日志，长时间的旧日志不留在磁盘上
        sweep_logs()
        handler = partial(Handler, simulation=simulation, live=live_link,
                          sim_profile=sim_profile, car_profile=car_profile, calibration=calibration)
        with ThreadingHTTPServer(('0.0.0.0', options.port), handler) as server:
            ts = __import__('time').strftime('%Y-%m-%d %H:%M:%S')
            # 每块网卡都打一行，手机或另一台电脑按同一局域网的地址访问
            for address in local_addresses():
                print(f'[{ts}] [web] 调试台 http://{address}:{server.server_port}/', flush=True)
            print(f'[{ts}] [web] 本机 http://127.0.0.1:{server.server_port}/', flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        raise SystemExit(f'端口 {options.port} 已被占用：用 `ss -ltnp | grep :{options.port}` 查看') from None
    finally:
        if simulation:
            simulation.close()
        elif backend:
            backend.close()


if __name__ == '__main__':
    main()
