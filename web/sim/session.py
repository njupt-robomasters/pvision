import math
import threading
import time
from collections import deque

from frames import backend_fields
from params import TRACKER_FIELDS
from sim.aim import Shots
from sim.rig import VirtualRig
from sim.settings import CAMERA_FIELDS, validate
from sim.world import CAMERA_HEIGHT, PLATE_HALF_HEIGHT, camera_model, plate_frames

WINDOW_SECONDS = 30.0
HISTORY_SAMPLES = 8192
LEASE = 0.35


class Simulation:
    """仿真会话：合成相机 → 车端火控（子进程）→ 虚拟云台 → 弹丸。状态在服务端，所有浏览器共享。"""

    def __init__(self, world, settings, profile, backend):
        self.world = world
        self.backend = backend
        self.profile = profile
        self.settings = settings
        backend.configure(profile.merged(), camera_model(settings), settings, True)
        self.rig = VirtualRig()
        self.shots = Shots()
        self.history = deque(maxlen=HISTORY_SAMPLES)
        self.window_s = WINDOW_SECONDS
        self.condition = threading.Condition()
        self.running = False
        self.closed = False
        self.epoch = time.time_ns() // 1_000_000
        self.frame = 0
        self.elapsed = 0.0
        self.axes = [0, 0, 0]
        self.expires = 0.0
        self.rig_follow = False
        self.fire_approved = False
        self.test = None
        self.rig_axes = [0, 0]
        self.rig_expires = 0.0
        self.mode = 'manual'
        self.translate = True
        self.rotate = True
        self.error = None
        self.next_step = time.monotonic()
        self.capture()
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def set_settings(self, settings):
        """整体替换仿真参数（换配置文件或从文件重新加载）；相机、云台、弹道都按新值现取。"""
        with self.condition:
            self.settings = settings
            self.reconfigure(True)

    def reconfigure(self, rebuild_tracker):
        """所选配置文件或网页改动变化后重建火控；失败时抛 ValueError，旧参数继续生效。"""
        with self.condition:
            self.backend.configure(self.profile.merged(), camera_model(self.settings), self.settings, rebuild_tracker)
            self.capture_paused()

    def capture(self, drive=None, dt=None):
        rig = self.rig.sample(self.elapsed, self.settings)
        camera = camera_model(self.settings, rig['pose_rad'])
        sample = (self.world.advance(drive, self.settings, dt, camera) if drive is not None
                  else self.world.observe(self.settings, camera=camera))
        self.record(sample, dt, rig, camera)

    def test_reference(self):
        test = self.test
        t = self.elapsed - test['start']
        if t > test['duration_s']:
            self.test = None
            return None
        amplitude = math.radians(test['amplitude_deg'])
        if test['mode'] == 'step':
            signal = amplitude if t >= 0.5 else 0.0
        elif test['mode'] == 'sweep':
            # 与车端一致：一个十倍频程，相位为瞬时角频率的积分
            omega0 = math.tau * test['frequency_hz']
            k = math.log(10.0) / max(1e-6, test['duration_s'])
            signal = amplitude * math.sin(omega0 / k * (math.exp(k * t) - 1))
        else:
            signal = amplitude * math.sin(math.tau * test['frequency_hz'] * t)
        yaw, pitch = test['base']
        return [yaw + signal, pitch] if test['axis'] == 'yaw' else [yaw, pitch + signal]

    def record(self, sample, dt, rig, camera):
        truth, detections, speed, turn = sample
        lift = CAMERA_HEIGHT
        result = self.backend.frame(self.elapsed, rig['imu']['q_wxyz'], self.settings['muzzle_speed_m_s'],
                                    self.settings['team_color'], detections)
        fields = backend_fields(result, lift)
        aim, model = fields['aim'], fields['model']
        if model:
            model += [0, 0, truth[9], truth[10], model[2] - PLATE_HALF_HEIGHT]
        yaw, pitch = rig['pose_rad']
        command = None
        if aim['command_rad']:
            command = [yaw + math.remainder(aim['command_rad'][0] - yaw, math.tau), aim['command_rad'][1]]
        mode = 'test' if self.test else 'follow' if self.rig_follow else 'manual'
        reference = self.test_reference() if self.test else command if self.rig_follow else rig['reference_rad']
        if self.test is None and mode == 'test':
            mode = 'follow' if self.rig_follow else 'manual'
        if reference is not None and mode in ('test', 'follow') and (self.running or mode == 'test'):
            self.rig.command(*reference, self.settings['rig_delay_s'])
        rig.update(mode=mode, setpoint_rad=list(self.rig.reference), aim_rad=command, reference_rad=reference,
                   error_rad=[math.remainder(reference[0] - yaw, math.tau), reference[1] - pitch]
                   if reference is not None else None)
        shots = {'fired': 0, 'hits': [], 'misses': []}
        if dt is not None:
            shots['hits'], shots['misses'] = self.shots.advance(
                dt, plate_frames(self.world.pose, self.settings, self.world.model), self.settings, self.elapsed)
            if aim['shoot'] and self.fire_approved:
                muzzle = (0.0, 0.0, lift)
                shots['fired'] = self.shots.fire(self.elapsed, muzzle, rig['pose_rad'], self.settings)
        shots['bullets'] = self.shots.positions()
        self.history.append({
            'id': self.frame, 'time': self.elapsed, 'truth': truth, 'model': model,
            'rig': rig, 'camera': camera, 'aim': aim, 'shots': shots,
            'state': fields['state'], 'select_mode': fields['select_mode'],
            'team_color': self.settings['team_color'], 'source_hz': self.settings['source_hz'],
            'link_hz': self.settings['source_hz'],
            'bullet_speed': self.settings['muzzle_speed_m_s'],
            'detections': detections, 'armor_num': len(detections), 'prediction': fields['prediction'],
            'metrics': {'speed_m_s': speed, 'spin_rad_s': turn, 'detections': len(detections)},
        })
        self.trim()

    def trim(self):
        """只保留最近一个回放窗口，避免历史帧长期占用内存。"""
        while len(self.history) > 1 and self.history[-1]['time'] - self.history[0]['time'] > self.window_s + 1e-8:
            self.history.popleft()

    @property
    def dt(self):
        return 1.0 / self.settings['source_hz']

    def loop(self):
        while True:
            with self.condition:
                if self.closed:
                    return
                now = time.monotonic()
                rig_axes = self.rig_axes if now < self.rig_expires and not self.rig_follow and not self.test else [0, 0]
                if not self.running and not any(rig_axes) and not self.test:
                    self.condition.wait()
                    continue
                remaining = self.next_step - now
                if remaining > 0:
                    self.condition.wait(remaining)
                    continue
                axes = self.axes if now < self.expires else [0, 0, 0]
                drive = dict(mode=self.mode, translate=self.translate, rotate=self.rotate, axes=axes) if self.running else None
                self.frame += 1
                lateness = now - self.next_step
                dt = self.dt + (lateness if lateness >= self.dt else 0)
                self.next_step += dt
                self.elapsed += dt
                if any(rig_axes):
                    yaw, pitch = self.rig.state[:2]
                    delta = self.settings['rig_manual_rad_s'] * dt
                    self.rig.position(math.remainder(yaw + rig_axes[0] * delta, math.tau),
                                      max(-math.pi / 2, min(math.pi / 2, pitch + rig_axes[1] * delta)))
                try:
                    self.capture(drive, dt)
                except (OSError, ValueError) as error:
                    self.running = False
                    self.test = None
                    self.rig_axes = [0, 0]
                    self.error = f'仿真会话异常，需重启服务：{error}'

    def capture_paused(self):
        if not self.running and not self.test:
            self.frame += 1
            self.elapsed += self.dt
            self.capture()

    def update(self, command):
        with self.condition:
            if self.error:
                raise RuntimeError(self.error)
            action = command['action']
            if action == 'start' and not self.running:
                self.running = True
                self.next_step = time.monotonic() + self.dt
            elif action == 'pause':
                self.running = False
                self.axes = [0, 0, 0]
                self.rig_axes = [0, 0]
            elif action == 'reset':
                self.running = False
                self.rig = VirtualRig()
                self.shots = Shots()
                self.test = None
                self.axes = [0, 0, 0]
                self.rig_axes = [0, 0]
                self.backend.reset()
                self.world.reset()
                self.frame = 0
                self.elapsed = 0.0
                self.epoch += 1
                self.history.clear()
                self.capture()
                self.next_step = time.monotonic() + self.dt
            elif action == 'clear-shots':
                self.shots.clear()
            elif action == 'mode':
                self.mode = command['mode']
                self.translate = command['translate']
                self.rotate = command['rotate']
                self.axes = [0, 0, 0]
            elif action == 'drive' and self.running and self.mode == 'manual':
                self.axes = command['axes']
                self.expires = time.monotonic() + LEASE
            elif action == 'rig' and not self.rig_follow and not self.test:
                self.rig_axes = [0, 0]
                self.rig.position(command.get('yaw_rad', self.rig.state[0]), command.get('pitch_rad', self.rig.state[1]))
                self.capture_paused()
            elif action == 'rig-mode' and self.rig_follow != command['enabled']:
                self.rig_follow = command['enabled']
                self.rig_axes = [0, 0]
                yaw, pitch = self.rig.state[:2]
                self.rig.position(math.remainder(yaw, math.tau), pitch)
                self.capture_paused()
            elif action == 'approve-fire':
                self.fire_approved = command['enabled']
            elif action == 'rig-drive' and not self.rig_follow and not self.test:
                if not self.running and (not any(self.rig_axes) or time.monotonic() >= self.rig_expires):
                    self.next_step = time.monotonic() + self.dt
                self.rig_axes = command['axes']
                self.rig_expires = time.monotonic() + LEASE
            elif action == 'gimbal-test':
                if command['mode'] == 'off':
                    self.test = None
                else:
                    self.rig_axes = [0, 0]
                    self.test = {**command, 'start': self.elapsed, 'base': list(self.rig.state[:2])}
                    if not self.running:
                        self.next_step = time.monotonic() + self.dt
            elif action == 'patch-settings':
                values = validate({**self.settings, **command['values']})
                frequency_changed = self.settings['source_hz'] != values['source_hz']
                if any(values[key] != self.settings[key] for key in CAMERA_FIELDS):
                    self.backend.configure(self.profile.merged(), camera_model(values), values, False)
                self.settings = values
                # 记进参数栏的「已应用未保存」：页头保存一次把仿真参数和车端参数一起写盘
                self.profile.apply_settings(values)
                if frequency_changed and self.running:
                    self.next_step = time.monotonic() + self.dt
                self.capture_paused()
            self.condition.notify()
            return self.epoch

    def snapshot(self, epoch, since, window=WINDOW_SECONDS):
        window = max(5.0, min(120.0, float(window)))
        with self.condition:
            if abs(window - self.window_s) > 1e-9:
                self.window_s = window
                self.trim()
            # since 为 None 时不回历史，只给最新一帧：网页打开、回到实时从这里往后记，
            # 但相机预览与 3D 场地要先有画面，不用等点开始
            frames = ([self.history[-1]] if self.history else []) if since is None else \
                [frame for frame in self.history if epoch != self.epoch or frame['id'] > since]
            return {'epoch': self.epoch, 'running': self.running, 'mode': self.mode,
                    'latest_id': self.history[-1]['id'] if self.history else -1,
                    'translate': self.translate, 'rotate': self.rotate, 'frames': frames,
                    'camera': self.history[-1]['camera'], 'arena': self.world.arena, 'fps': self.settings['source_hz'],
                    'rig_follow': self.rig_follow, 'fire_approved': self.fire_approved,
                    'test': self.test and {key: self.test[key] for key in ('mode', 'axis')},
                    'shots': {'totals': dict(self.shots.totals), 'impacts': list(self.shots.impacts)},
                    'history_s': self.window_s, 'history_samples': HISTORY_SAMPLES,
                    'settings': self.settings, 'error': self.error}

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.thread.join()
        self.backend.close()


def needs_tracker_rebuild(before, after):
    return any(before.get(key) != after.get(key) for key in TRACKER_FIELDS)
