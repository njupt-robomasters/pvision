import math
import threading
import time
from collections import deque

from aim_params import TRACKER_FIELDS
from observation import RIG_FIELDS, validate
from sim.aim import Shots
from sim.rig import VirtualRig
from sim.world import PLATE_HALF_HEIGHT, camera_model, plate_frames

HISTORY_SECONDS = 30
HISTORY_SAMPLES = 16384
LEASE = 0.35
CAMERA_FIELDS = ('camera_width_px', 'camera_height_px', 'camera_hfov_deg')


def field_point(point, lift):
    """车端世界系（原点在云台中心）→ 场地系。"""
    return [point[0], point[1], point[2] + lift, *point[3:]]


class Simulation:
    def __init__(self, world, settings, aim, backend=None):
        self.world = world
        self.backend = backend
        self.settings = settings
        self.aim = aim
        if backend:
            backend.configure(aim, camera_model(settings), True)
        self.rig = VirtualRig()
        self.shots = Shots()
        self.last_command = None
        self.history = deque(maxlen=HISTORY_SAMPLES)
        self.condition = threading.Condition()
        self.running = False
        self.closed = False
        self.epoch = time.time_ns() // 1_000_000
        self.frame = 0
        self.elapsed = 0.0
        self.axes = [0, 0, 0]
        self.expires = 0.0
        self.rig_follow = False
        self.rig_axes = [0, 0]
        self.rig_expires = 0.0
        self.mode = "manual"
        self.translate = True
        self.rotate = True
        self.error = None
        self.capture()
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def capture(self, drive=None, dt=None):
        rig = self.rig.sample(self.elapsed, self.settings)
        camera = camera_model(self.settings, rig['pose_rad'])
        sample = (self.world.advance(drive, self.settings, dt, camera) if drive is not None
                  else self.world.observe(self.settings, camera=camera))
        self.record(sample, dt, rig, camera)

    def fire_control(self, detections, rig, lift):
        """车端 Solver → Tracker → Aimer → Shooter 的一帧输出，换算到场地系并附开火判定的中间量。"""
        result = self.backend.frame(self.elapsed, rig['imu']['q_wxyz'], self.settings['bullet_speed_m_s'],
                                    self.settings['team_color'], detections)
        command, target = result['command'], result['target']
        aim = {'state': result['state'], 'select_mode': result['select_mode'], 'control': command['control'],
               'shoot': command['shoot'], 'command_rad': [command['yaw'], command['pitch']] if command['control'] else None,
               'bullet_speed_m_s': result['bullet_speed'],
               'aim_point': field_point(result['aim_point'], lift) if result['aim_point'] else None,
               'observed': [field_point([*item['xyz'], item['yaw']], lift) for item in result['observed']]}
        if target:
            x = target['x']
            # Shooter 按目标中心水平距离选容差（shooter.cpp:27），并比较当前云台偏航与上一帧指令
            distance = math.hypot(x[0], x[2])
            tolerance = self.aim['second_tolerance'] if distance > self.aim['judge_distance'] else self.aim['first_tolerance']
            aim.update(target=target['name'], converged=target['converged'], jumped=target['jumped'],
                       armors=[field_point(item, lift) for item in target['armors']],
                       omega_apparent_rad_s=target['omega_apparent'], delay_s=target['delay_s'],
                       threshold_rad_s=self.aim['apparent_speed_threshold'],
                       distance_m=distance, tolerance_deg=tolerance)
            if self.last_command is not None:
                aim['yaw_error_deg'] = abs(math.degrees(math.remainder(result['gimbal'][0] - self.last_command[0], math.tau)))
                if command['control']:
                    aim['command_jump_deg'] = abs(math.degrees(math.remainder(command['yaw'] - self.last_command[0], math.tau)))
        self.last_command = (command['yaw'], command['pitch']) if target else None
        prediction = result['prediction']
        return result, aim, target and [target['x'][index] for index in (0, 2, 4, 6, 8, 9, 10)], prediction and {
            'x_m': prediction[0], 'y_m': prediction[2], 'z_m': prediction[4] + lift,
            'vx_m_s': prediction[1], 'vy_m_s': prediction[3], 'spin_rad_s': prediction[7]}

    def record(self, sample, dt, rig, camera):
        truth, detections, speed, turn = sample
        lift = camera['z']
        aim, model, prediction = {}, None, None
        if self.backend:
            result, aim, state, prediction = self.fire_control(detections, rig, lift)
            if state:
                x, y, z, heading, radius, delta, height = state
                model = [x, y, z + lift, heading, radius, delta, height, 0, 0, *truth[9:11], z + lift - PLATE_HALF_HEIGHT]
        yaw, pitch = rig['pose_rad']
        command = None
        if aim.get('command_rad'):
            command = [yaw + math.remainder(aim['command_rad'][0] - yaw, math.tau), aim['command_rad'][1]]
        if self.running and self.rig_follow and command is not None:
            self.rig.command(*command, self.settings['rig_delay_s'])
        reference = command if self.rig_follow else rig['reference_rad']
        rig.update(mode='follow' if self.rig_follow else 'manual', setpoint_rad=self.rig.reference,
                   aim_rad=command, reference_rad=reference,
                   error_rad=[math.remainder(reference[0] - yaw, math.tau), reference[1] - pitch]
                   if reference is not None else None)
        shots = {'fired': 0, 'hits': [], 'misses': []}
        if dt is not None:
            shots['hits'], shots['misses'] = self.shots.advance(dt, plate_frames(self.world.pose, self.settings))
            if aim.get('shoot'):
                shots['fired'] = self.shots.fire(self.elapsed, (0.0, 0.0, lift), rig['pose_rad'], self.settings)
        shots.update(totals=dict(self.shots.totals), bullets=self.shots.positions())
        metrics = {"speed_m_s": speed, "spin_rad_s": turn, "detections": len(detections)}
        self.history.append({
            "id": self.frame, "time": self.elapsed, "truth": truth, "model": model,
            "rig": rig, "camera": camera, "aim": aim or None, "shots": shots,
            "state": aim.get('state'), "select_mode": aim.get('select_mode'),
            "team_color": self.settings["team_color"],
            "source_hz": self.settings["source_hz"],
            "detections": detections, "armor_num": len(detections), "prediction": prediction,
            "metrics": metrics,
        })
        while self.history[-1]['time'] - self.history[0]['time'] > HISTORY_SECONDS + 1e-8:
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
                rig_axes = self.rig_axes if now < self.rig_expires and not self.rig_follow else [0, 0]
                if not self.running and not any(rig_axes):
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
                except (OSError, ValueError):
                    self.running = False
                    self.rig_axes = [0, 0]
                    self.error = "仿真会话异常，需重启服务"

    def capture_paused(self):
        if not self.running:
            self.frame += 1
            self.elapsed += self.dt
            self.capture()

    def update(self, command):
        with self.condition:
            if self.error:
                raise RuntimeError(self.error)
            action = command["action"]
            if action == "start" and not self.running:
                self.running = True
                self.next_step = time.monotonic() + self.dt
            elif action == "pause":
                self.running = False
                self.axes = [0, 0, 0]
                self.rig_axes = [0, 0]
            elif action == "reset":
                self.rig = VirtualRig()
                self.shots = Shots()
                self.last_command = None
                self.axes = [0, 0, 0]
                self.rig_axes = [0, 0]
                if self.backend:
                    self.backend.reset()
                self.world.reset()
                self.frame = 0
                self.elapsed = 0.0
                self.epoch += 1
                self.history.clear()
                self.capture()
                self.next_step = time.monotonic() + self.dt
            elif action == "mode":
                self.mode = command["mode"]
                self.translate = command["translate"]
                self.rotate = command["rotate"]
                self.axes = [0, 0, 0]
            elif action == "drive" and self.running and self.mode == "manual":
                self.axes = command["axes"]
                self.expires = time.monotonic() + LEASE
            elif action == 'rig' and not self.rig_follow:
                self.rig_axes = [0, 0]
                self.rig.position(command.get('yaw_rad', self.rig.state[0]), command.get('pitch_rad', self.rig.state[1]))
                self.capture_paused()
            elif action == 'rig-mode' and self.rig_follow != command['follow']:
                self.rig_follow = command['follow']
                self.rig_axes = [0, 0]
                yaw, pitch = self.rig.state[:2]
                self.rig.position(math.remainder(yaw, math.tau), pitch)
                self.capture_paused()
            elif action == 'rig-drive' and not self.rig_follow:
                if not self.running and (not any(self.rig_axes) or time.monotonic() >= self.rig_expires):
                    self.next_step = time.monotonic() + self.dt
                self.rig_axes = command['axes']
                self.rig_expires = time.monotonic() + LEASE
            elif action == 'profile':
                aim = {key: value for key, value in command['values'].items() if key not in RIG_FIELDS}
                values = validate({**self.settings, **{key: command['values'][key] for key in RIG_FIELDS}})
                if self.backend:
                    # 车端构造函数做最终校验；失败时抛 ValueError，旧参数继续生效
                    self.backend.configure(aim, camera_model(values),
                                           any(aim[key] != self.aim[key] for key in TRACKER_FIELDS))
                self.aim = aim
                self.settings = values
                self.capture_paused()
            elif action in ('settings', 'patch-settings'):
                values = command['values'] if action == 'settings' else validate({**self.settings, **command['values']})
                frequency_changed = self.settings['source_hz'] != values['source_hz']
                if self.backend and any(values[key] != self.settings[key] for key in CAMERA_FIELDS):
                    self.backend.configure(self.aim, camera_model(values), False)
                self.settings = values
                if frequency_changed and self.running:
                    self.next_step = time.monotonic() + self.dt
                self.capture_paused()
            self.condition.notify()
            return self.epoch

    def snapshot(self, epoch, since):
        with self.condition:
            frames = [frame for frame in self.history if epoch != self.epoch or frame["id"] > since]
            return {"epoch": self.epoch, "running": self.running, "mode": self.mode,
                    "translate": self.translate, "rotate": self.rotate, "frames": frames,
                    "camera": self.history[-1]['camera'], "arena": self.world.arena, "fps": self.settings['source_hz'],
                    "rig_follow": self.rig_follow,
                    "history_s": HISTORY_SECONDS, "history_samples": HISTORY_SAMPLES,
                    "aim_backend": self.backend is not None,
                    "settings": self.settings, "error": self.error}

    def profile_values(self):
        with self.condition:
            return {**{key: self.settings[key] for key in RIG_FIELDS}, **self.aim}

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.thread.join()
        if self.backend:
            self.backend.close()
