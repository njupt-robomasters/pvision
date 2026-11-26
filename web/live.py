"""实车数据源：作为客户端连接车端 pvision 的 DebugLink（Unix 域套接字 debug_socket）。

按需连接：浏览器最近 IDLE_S 秒内轮询过实车数据才保持连接；没人看时断开，车端随即停止编码图像和组织遥测。
重连后自动重发网页会话状态（已应用的参数、颜色覆盖、画面订阅），车端重启后参数仍按网页最后一次应用的值运行。
"""
import json
import math
import socket
import threading
import time
from collections import deque

from frames import backend_fields

IDLE_S = 5.0
WINDOW_SECONDS = 30.0
HISTORY_SAMPLES = 8192
STALE_S = 1.0


class LiveLink:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Condition()
        self.socket = None
        self.wanted_until = 0.0
        self.history = deque(maxlen=HISTORY_SAMPLES)
        self.window_s = WINDOW_SECONDS
        self.epoch = time.time_ns() // 1_000_000
        self.frame_id = 0
        self.received = None
        self.start = None
        self.latest = {}
        self.image = None  # (帧时刻 s, JPEG bytes, 缩放)
        self.captures = {}
        self.acks = {}
        self.next_id = 1
        # 网页会话状态：重连时重发
        self.session = {'stream': {'cmd': 'stream', 'image': False, 'fps': 10, 'scale': 0.5, 'quality': 70, 'flow': False},
                        'enemy_color': None, 'config': None, 'detector': None}
        self.image_wanted_until = 0.0
        self.flow_wanted_until = 0.0
        self.error = None
        threading.Thread(target=self.run, daemon=True).start()

    # ---- 浏览器侧 ----
    def touch(self, image=False, flow=False):
        now = time.monotonic()
        with self.lock:
            self.wanted_until = now + IDLE_S
            changed = False
            if image:
                changed |= self.image_wanted_until < now
                self.image_wanted_until = now + IDLE_S
            if flow:
                changed |= self.flow_wanted_until < now
                self.flow_wanted_until = now + IDLE_S
            self.lock.notify_all()
        if changed:
            self.sync_stream()

    def sync_stream(self):
        now = time.monotonic()
        with self.lock:
            stream = {**self.session['stream'], 'image': self.image_wanted_until > now, 'flow': self.flow_wanted_until > now}
            if stream == self.session['stream']:
                return
            self.session['stream'] = stream
        self.send(stream, wait=False)

    def status(self):
        with self.lock:
            age = None if self.received is None else time.monotonic() - self.received
            if self.socket is None:
                return 'offline' if self.error else 'connecting'
            return 'waiting' if age is None else 'stale' if age > STALE_S else 'live'

    def snapshot(self, epoch, since, window=WINDOW_SECONDS):
        window = max(5.0, min(120.0, float(window)))
        self.touch()
        self.sync_stream()
        with self.lock:
            if abs(window - self.window_s) > 1e-9:
                self.window_s = window
                while len(self.history) > 1 and self.history[-1]['time'] - self.history[0]['time'] > self.window_s:
                    self.history.popleft()
            # since 为 None 时只回当前状态不回历史（网页打开、回到实时用它从零开始记录）
            frames = [] if since is None else [frame for frame in self.history if epoch != self.epoch or frame['id'] > since]
            return {'epoch': self.epoch, 'status': self.status(), 'error': self.error, 'frames': frames,
                    'latest': self.latest, 'latest_id': self.history[-1]['id'] if self.history else -1,
                    'history_s': self.window_s, 'history_samples': HISTORY_SAMPLES,
                    'enemy_override': self.session['enemy_color']}

    def latest_image(self):
        self.touch(image=True)
        with self.lock:
            return self.image

    def send(self, message, wait=True, timeout=3.0):
        """发命令；wait 时等待车端应答，失败抛 RuntimeError。"""
        with self.lock:
            if self.socket is None:
                if wait:
                    raise RuntimeError('车端未连接：确认 pvision 正在运行')
                return None
            ident = self.next_id
            self.next_id += 1
            data = (json.dumps({**message, 'id': ident}) + '\n').encode()
            connection = self.socket
        try:
            connection.sendall(data)
        except OSError as error:
            raise RuntimeError(f'发送失败：{error}') from error
        if not wait:
            return None
        deadline = time.monotonic() + timeout
        with self.lock:
            while ident not in self.acks:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError('车端应答超时')
                self.lock.wait(remaining)
            ack = self.acks.pop(ident)
        if not ack.get('ok'):
            raise RuntimeError(ack.get('error', '车端拒绝'))
        return ack

    def remember(self, key, message):
        """记录会话命令并发送；重连后按记录重发。"""
        ack = self.send(message)
        with self.lock:
            self.session[key] = message
        return ack

    def capture(self, timeout=3.0):
        """抓拍原图（PNG bytes）与同帧四元数。"""
        self.touch()
        with self.lock:
            before = set(self.captures)
        ack = self.send({'cmd': 'capture'})
        deadline = time.monotonic() + timeout
        with self.lock:
            while ack['id'] not in self.captures:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError('抓拍超时：车端没有新画面')
                self.lock.wait(remaining)
            result = self.captures.pop(ack['id'])
            for key in set(self.captures) - before:
                self.captures.pop(key, None)
            return result

    # ---- 连接线程 ----
    def run(self):
        while True:
            with self.lock:
                while time.monotonic() > self.wanted_until:
                    self.lock.wait()
            try:
                connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                connection.settimeout(1.0)
                connection.connect(self.path)
            except OSError as error:
                with self.lock:
                    self.error = f'无法连接车端 {self.path}（{error.strerror or error}）'
                time.sleep(1.0)
                continue
            connection.settimeout(0.5)
            with self.lock:
                self.socket = connection
                self.error = None
                self.received = None
            self.replay()
            try:
                self.read(connection)
            finally:
                with self.lock:
                    self.socket = None
                    self.received = None
                    self.lock.notify_all()
                connection.close()

    def replay(self):
        with self.lock:
            session = dict(self.session)
        try:
            self.send(session['stream'], wait=False)
            if session['enemy_color']:
                self.send(session['enemy_color'], wait=False)
            for key in ('config', 'detector'):
                if session[key]:
                    self.send(session[key], wait=False)
        except RuntimeError:
            pass

    def read(self, connection):
        stream = connection.makefile('rb')
        while True:
            if time.monotonic() > self.wanted_until:
                return  # 没人看：断开，车端停止发送
            try:
                line = stream.readline()
            except (TimeoutError, socket.timeout):
                continue
            except OSError:
                return
            if not line:
                return
            try:
                message = json.loads(line)
                payload = stream.read(message['bytes']) if 'bytes' in message else None
            except (ValueError, KeyError, OSError):
                return
            kind = message.get('type')
            if kind == 'frame':
                self.receive_frame(message)
            elif kind == 'image':
                with self.lock:
                    self.image = (message['t'], payload, message.get('scale', 1.0))
            elif kind == 'capture':
                with self.lock:
                    self.captures[message['id']] = {'png': payload, 'q_wxyz': message['q_wxyz']}
                    self.lock.notify_all()
            elif kind == 'ack':
                with self.lock:
                    self.acks[message['id']] = message
                    self.lock.notify_all()

    def receive_frame(self, message):
        now = time.monotonic()
        fields = backend_fields(message['backend'])
        sent = message['sent']
        yaw, pitch = message['backend']['gimbal']
        rig = {'mode': 'test' if message.get('test') else 'follow',
               'pose_rad': [yaw, pitch], 'imu': {'q_wxyz': message['q_wxyz']},
               'setpoint_rad': [sent['yaw'], sent['pitch']] if sent['control'] else None}
        frame = {**fields, 'rig': rig, 'armors': message['armors'], 'armor_num': len(message['armors']),
                 'image_size': message['image_size'], 'camera_t': message['t'],
                 'team_color': message['enemy_color'], 'color_source': message['color_source'],
                 'protocol_connected': message['protocol_connected'], 'link_hz': message.get('link_hz'),
                 'is_red': message['is_red'],
                 'bullet_speed_reported': message['bullet_speed_reported'], 'fps': message['fps'],
                 'infer_ms': message['infer_ms'], 'loop_ms': message['loop_ms'], 'device': message['device'],
                 'config_path': message['config_path'], 'gimbal_ypr_deg': message['gimbal_ypr_deg'],
                 'flow_rad': message.get('flow_rad'), 'test': message.get('test'),
                 'sent': sent}
        with self.lock:
            if self.received is None or now - self.received > STALE_S:
                self.history.clear()
                self.epoch += 1
                self.start = message['t']
            self.received = now
            self.frame_id += 1
            frame.update(id=self.frame_id, time=message['t'] - self.start)
            self.history.append(frame)
            self.latest = {key: frame[key] for key in ('fps', 'infer_ms', 'loop_ms', 'device', 'config_path',
                                                       'protocol_connected', 'link_hz', 'is_red', 'team_color', 'color_source',
                                                       'bullet_speed_reported', 'image_size')}
            while len(self.history) > 1 and frame['time'] - self.history[0]['time'] > self.window_s:
                self.history.popleft()


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)
