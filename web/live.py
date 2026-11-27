"""实车数据源：作为客户端连接车端 pvision 的 DebugLink（Unix 域套接字 debug_socket）。

按需连接：浏览器最近 IDLE_S 秒内轮询过实车数据才保持连接；没人看时断开，车端随即停止编码图像和组织遥测。
重连后自动重发网页会话状态（已应用的参数、颜色覆盖、画面订阅），车端重启后参数仍按网页最后一次应用的值运行。
"""
import bisect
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
IMAGE_SAMPLES = 900      # 导出用画面缓冲：约 10 fps × 90 s
IMAGE_MIN_GAP_S = 0.1


class LiveLink:
    def __init__(self, path, stream=None):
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
        # 云台测试期间车端按 IMU 速率推的姿态：暂存到下一帧一起带给网页
        self.poses = deque(maxlen=4096)
        self.pose_last = None
        self.image = None  # (帧时刻 s, JPEG bytes, 缩放)
        # 最近画面：诊断导出时一起打包；只留 10 fps，再密对分析没有帮助
        self.images = deque(maxlen=IMAGE_SAMPLES)
        self.captures = {}
        self.acks = {}
        self.next_id = 1
        # 网页会话状态：重连时重发；画面推流参数来自系统设置（configs/system.yaml）
        self.session = {'stream': {'cmd': 'stream', 'image': False, **(stream or {'fps': 30, 'scale': 0.5, 'bitrate': 2000}), 'flow': False},
                        'enemy_color': None, 'config': None, 'detector': None, 'log': None}
        self.image_wanted_until = 0.0
        self.flow_wanted_until = 0.0
        self.flow_until = 0.0  # 延迟标定期间强制开画面运动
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
            stream = {**self.session['stream'], 'image': self.image_wanted_until > now,
                      'flow': self.flow_wanted_until > now or self.flow_until > now}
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
                    'start': self.start,
                    'enemy_override': self.session['enemy_color']}

    # ---- 延迟标定：画面运动与 IMU ----
    def start_delay(self, seconds):
        """采集期间保持画面运动：车端逐帧做相位相关，随帧发出画面角增量。"""
        with self.lock:
            if self.socket is None:
                raise RuntimeError('车端未连接：确认 pvision 正在运行')
            self.flow_until = time.monotonic() + max(1.0, min(30.0, float(seconds)))
        self.touch(flow=True)
        self.sync_stream()

    def set_flow(self, on):
        """云台测试期间持续算画面角增量：on 打开，off 关闭；车端未连接时只记状态。"""
        with self.lock:
            self.flow_until = time.monotonic() + 3600 if on else 0.0
        self.touch(flow=True)
        self.sync_stream()

    def delay_fit(self, seconds=6.0, limit=0.2, step=0.002):
        """画面运动对 IMU 偏航角速度做互相关，找图像相对 IMU 的滞后。

        正值表示图像比 IMU 滞后。返回 {delay_s, correlation, samples, seconds}。
        """
        seconds = max(1.0, min(30.0, float(seconds)))
        limit = max(0.02, min(0.5, float(limit)))
        with self.lock:
            frames = list(self.history)
        if len(frames) < 30:
            raise ValueError('实车遥测太少：确认车端在运行')
        end = frames[-1]['time']
        window = [frame for frame in frames if frame['time'] >= end - seconds]
        flows = [(frame['time'], frame['flow_rad'][0]) for frame in window if frame.get('flow_rad')]
        if len(flows) < 20:
            raise ValueError('画面运动样本不足：车端要开着，画面里要有纹理')
        # 画面角速度取相邻两帧角增量的平均，落在两帧中点
        image = []
        for (t0, _), (t1, flow) in zip(flows, flows[1:]):
            dt = t1 - t0
            if dt > 1e-4:
                image.append((t1 - dt / 2, flow / dt))
        # IMU 偏航角速度：四元数解出的偏航逐帧差分
        imu, previous = [], None
        for frame in window:
            q = frame['rig']['imu']['q_wxyz']
            yaw = math.atan2(2 * (q[0] * q[3] + q[1] * q[2]), 1 - 2 * (q[2] * q[2] + q[3] * q[3]))
            if previous is not None:
                dt = frame['time'] - previous[0]
                if dt > 1e-4:
                    imu.append((frame['time'] - dt / 2, math.remainder(yaw - previous[1], math.tau) / dt))
            previous = (frame['time'], yaw)
        if len(imu) < 20:
            raise ValueError('IMU 样本不足：确认车端上报姿态')
        times = [entry[0] for entry in imu]
        best = None
        for index in range(-round(limit / step), round(limit / step) + 1):
            lag = index * step
            pairs = []
            for t, value in image:
                other = sample_at(imu, times, t - lag)
                if other is not None:
                    pairs.append((value, other))
            if len(pairs) < 20:
                continue
            score = correlation(pairs)
            if best is None or score > best[0]:
                best = (score, lag, len(pairs))
        if best is None:
            raise ValueError('窗口内没有可对齐的样本，换个幅度再测')
        return {'delay_s': best[1], 'correlation': best[0], 'samples': best[2],
                'seconds': window[-1]['time'] - window[0]['time']}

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

    def apply_stream_settings(self, stream):
        """系统设置里的推流参数：写进会话并立刻下发车端，下一帧起按新参数编码。"""
        with self.lock:
            self.session['stream'] = {**self.session['stream'], 'cmd': 'stream',
                                      'fps': float(stream['fps']), 'scale': float(stream['scale']),
                                      'bitrate': int(stream['bitrate'])}
            message = {**self.session['stream'], 'image': self.image_wanted_until > time.monotonic()}
        try:
            self.send(message, wait=False)
        except RuntimeError:
            return False
        return True

    def set_log_level(self, level):
        """日志级别下发车端：pvision 收到后立刻改 spdlog 级别，重连也会重发。"""
        self.remember('log', {'cmd': 'log', 'level': level})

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
            for key in ('config', 'detector', 'log'):
                if session.get(key):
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
                    last = self.images[-1][0] if self.images else None
                    if last is None or message['t'] - last >= IMAGE_MIN_GAP_S:
                        self.images.append((message['t'], payload))
            elif kind == 'imu':
                self.receive_pose(message)
            elif kind == 'capture':
                with self.lock:
                    self.captures[message['id']] = {'png': payload, 'q_wxyz': message['q_wxyz']}
                    self.lock.notify_all()
            elif kind == 'ack':
                with self.lock:
                    self.acks[message['id']] = message
                    self.lock.notify_all()

    def receive_pose(self, message):
        """车端 200 Hz 姿态：时间戳与画面同一时钟，网页按时间对齐算图像滞后。"""
        pose = message.get('pose_rad')
        if not pose:
            return
        with self.lock:
            if self.start is None:
                return
            # 串口没来新样本时车端不重复发；这里再挡一次完全相同的点，防止差分为 0
            value = (pose[0], pose[1], message.get('setpoint_rad'))
            if value == self.pose_last:
                return
            self.pose_last = value
            self.poses.append((message['t'] - self.start, pose[0], pose[1],
                               message.get('setpoint_rad')))

    def receive_frame(self, message):
        now = time.monotonic()
        fields = backend_fields(message['backend'])
        sent = message['sent']
        yaw, pitch = message['backend']['gimbal']
        rig = {'mode': 'test' if message.get('test') else 'follow',
               'pose_rad': [yaw, pitch], 'imu': {'q_wxyz': message['q_wxyz']},
               'setpoint_rad': [sent['yaw'], sent['pitch']] if sent['control'] else None}
        frame = {**fields, 'rig': rig, 'armors': message['armors'], 'armor_num': len(message['armors']),
                 'predicted_armors': message.get('predicted_armors', []),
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
            # 上一帧之后积攒的高频姿态随这一帧下发：30 Hz 的帧、200 Hz 的点，一起算延迟
            frame['pose_history'] = list(self.poses)
            self.poses.clear()


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def sample_at(series, times, t):
    """在按时间排好的序列上线性插值；超出范围返回 None。"""
    index = bisect.bisect_left(times, t)
    if index <= 0 or index >= len(times):
        return None
    t0, v0 = series[index - 1]
    t1, v1 = series[index]
    return v0 + (v1 - v0) * (t - t0) / (t1 - t0)


def correlation(pairs):
    """皮尔逊相关系数：两条角速度序列的相似度，用来判可信度。"""
    n = len(pairs)
    mean_x = sum(a for a, _ in pairs) / n
    mean_y = sum(b for _, b in pairs) / n
    sxx = sum((a - mean_x) ** 2 for a, _ in pairs)
    syy = sum((b - mean_y) ** 2 for _, b in pairs)
    if sxx <= 1e-12 or syy <= 1e-12:
        return -1.0
    sxy = sum((a - mean_x) * (b - mean_y) for a, b in pairs)
    return sxy / math.sqrt(sxx * syy)
