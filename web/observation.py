import json
import math
import os
import socket
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
DEFAULTS = ROOT / "configs" / "observation_sim.yaml"
SIM_CONFIG = ROOT / 'configs' / 'observation_workbench.local.yaml'
FIELDS = {
    "manual_m_s": (0, None),
    "manual_rad_s": (0, None),
    "travel_m_s": (0, None),
    "travel_m": (0, 2.2),
    "spin_rad_s": (None, None),
    "source_hz": (1, None),
    "body_length_m": (0, .8), "body_width_m": (0, .8),
    "radius_x_m": (0, .4), "radius_y_m": (0, .4),
    "offset_y_m": (-.05, .05), "offset_x_m": (-.05, .05),
    "edge_x_m": (0, .4), "edge_y_m": (0, .4),
    "corner_noise_px": (0, 20),
    "camera_width_px": (160, 3840), "camera_height_px": (120, 2160),
    "camera_hfov_deg": (15, 150), "rig_manual_deg_s": (1, 180),
    "rig_accel_rad_s2": (0.01, 1000), "rig_delay_s": (0, 5), "imu_sigma_rad": (0, 0.5),
}


def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate(parameters):
    if not isinstance(parameters, dict) or parameters.keys() != FIELDS.keys() | {"team_color", "imu_noise_enabled"}:
        raise ValueError("仿真参数字段有误")
    if type(parameters['imu_noise_enabled']) is not bool:
        raise ValueError('姿态噪声开关须为布尔值')
    for name, (minimum, maximum) in FIELDS.items():
        value = parameters[name]
        if not finite_number(value) or (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
            raise ValueError(f"{name} 超出允许范围")
    if parameters['team_color'] not in ('red', 'blue'):
        raise ValueError('仿真车颜色须为红或蓝')
    integer_fields = ('source_hz', 'camera_width_px', 'camera_height_px')
    for name in integer_fields:
        if int(parameters[name]) != parameters[name]:
            raise ValueError(f'{name} 须为整数')
    for radius, offset, size in [('radius_x_m', 'offset_x_m', 'body_length_m'), ('radius_y_m', 'offset_y_m', 'body_width_m')]:
        if not 0 < parameters[radius] < parameters[size] / 2 or abs(parameters[offset]) >= parameters[size] / 2:
            raise ValueError('模块中心须在车体轮廓内，半径须大于零')
    if min(parameters['edge_x_m'], parameters['edge_y_m']) <= 0:
        raise ValueError('装甲下边缘须高于地面（S125）')
    if abs(parameters['edge_x_m'] - parameters['edge_y_m']) > .1 + 1e-12:
        raise ValueError('两组装甲下边缘高度差不能超过 0.10 m（S124）')
    return {**parameters, **{name: int(parameters[name]) for name in integer_fields}}


def load_defaults():
    return validate(yaml.safe_load(DEFAULTS.read_text(encoding='utf-8')))


def load_sim_config(defaults, path=SIM_CONFIG):
    if not path.exists():
        return defaults.copy()
    try:
        saved = yaml.safe_load(path.read_text(encoding='utf-8'))
    except yaml.YAMLError as error:
        raise ValueError(f'本地仿真配置无法解析：{path}') from error
    if not isinstance(saved, dict):
        raise ValueError('本地仿真配置须为 YAML 映射')
    return validate({**defaults, **saved})


def save_sim_config(values, path=SIM_CONFIG):
    content = yaml.safe_dump(validate(values), sort_keys=False, allow_unicode=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.name + '.', suffix='.tmp',
                                     mode='w', encoding='utf-8', delete=False) as output:
        tmp = Path(output.name)
        try:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        except OSError:
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def drive_command(command):
    if not isinstance(command, dict) or not isinstance(command.get("action"), str):
        raise ValueError("操作格式有误")
    action = command["action"]
    if action in ("start", "pause", "reset") and command.keys() == {"action"}:
        return command
    if action == "drive" and command.keys() == {"action", "axes"}:
        axes = command["axes"]
        if (isinstance(axes, list) and len(axes) == 3
                and all(finite_number(value) and -1 <= value <= 1 for value in axes)):
            return command
    if action == "mode" and command.keys() == {"action", "mode", "translate", "rotate"}:
        if (command["mode"] in ("manual", "auto")
                and all(type(command[name]) is bool for name in ("translate", "rotate"))):
            return command
    if action == "settings" and command.keys() == {"action", "values"}:
        return {"action": action, "values": validate(command["values"])}
    if action == 'rig' and command.keys() == {'action', 'yaw_rad', 'pitch_rad'}:
        if all(finite_number(command[key]) and abs(command[key]) <= limit for key, limit in
               [('yaw_rad', math.pi), ('pitch_rad', math.pi / 2)]):
            return command
    if action == 'rig-mode' and command.keys() == {'action', 'follow'} and type(command['follow']) is bool:
        return command
    if action == 'rig-drive' and command.keys() == {'action', 'axes'}:
        axes = command['axes']
        if isinstance(axes, list) and len(axes) == 2 and all(type(value) is int and abs(value) <= 1 for value in axes):
            return command
    if action == 'reload-settings' and command.keys() == {'action'}:
        return command
    raise ValueError("操作或参数超出范围")


class Telemetry:
    def __init__(self, address):
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.socket.bind(address)
        except OSError:
            self.socket.close()
            raise
        self.socket.settimeout(0.5)
        self.lock = threading.Lock()
        self.history = deque(maxlen=4096)
        self.epoch = time.time_ns() // 1_000_000
        self.received = None
        self.frame_id = 0
        threading.Thread(target=self.receive, daemon=True).start()

    def receive(self):
        while True:
            try:
                packet, _ = self.socket.recvfrom(65535)
            except TimeoutError:
                continue
            except OSError:
                return
            try:
                data = json.loads(packet)
                if not isinstance(data, dict):
                    continue
                frame = self.observation(data)
                if frame['armor_num'] is None and not frame['rig']:
                    continue
                now = time.monotonic()
                with self.lock:
                    if self.received is None or now - self.received > 1:
                        self.history.clear()
                        self.epoch += 1
                        self.start = now
                    self.received = now
                    self.frame_id += 1
                    frame.update(id=self.frame_id, time=now - self.start)
                    self.history.append(frame)
                    while frame["time"] - self.history[0]["time"] > 30:
                        self.history.popleft()
            except (ValueError, OverflowError):
                continue

    @staticmethod
    def observation(data):
        def values(keys):
            entries = [data.get(key) for key in keys]
            return entries if all(finite_number(value) for value in entries) else None

        model = values(("x", "y", "z", "a", "r", "l", "h"))
        if model and (model[4] <= 0 or model[4] + model[5] <= 0):
            model = None
        if model:
            model[3] = math.radians(model[3])
        predicted = data.get("prediction")
        prediction = {key: predicted[key] for key in ("x_m", "y_m", "z_m", "vx_m_s", "vy_m_s", "spin_rad_s")
                      if isinstance(predicted, dict) and finite_number(predicted.get(key))}
        spin_rpm = data.get("spin_rpm")
        spin_rad_s = data.get("w")
        if not finite_number(spin_rad_s):
            spin_rad_s = spin_rpm * (math.tau / 60) if finite_number(spin_rpm) else None
        count = data.get('armor_num') if finite_number(data.get('armor_num')) else None
        imu = data.get('imu')
        rig = {}
        if isinstance(imu, dict) and finite_number(imu.get('timestamp_s')):
            quat = imu.get('q_wxyz')
            if (isinstance(quat, list) and len(quat) == 4 and all(map(finite_number, quat))
                    and abs(math.hypot(*quat) - 1) < 1e-4):
                rig['imu'] = {'timestamp_s': imu['timestamp_s'], 'q_wxyz': quat}
        measured = [math.radians(data[key]) if finite_number(data.get(key)) else None
                    for key in ('imu_yaw', 'imu_pitch')]
        if any(angle is not None for angle in measured):
            rig['imu_angles_rad'] = measured
        return {
            "rig": rig or None, "armor_num": count,
            "state": data.get("state") if isinstance(data.get("state"), str) else None,
            "armor": values(("armor_x", "armor_y", "armor_z")) if count and count > 0 else None,
            "spin_estimate_rad_s": spin_rad_s,
            "model": model,
            "team_color": data.get("team_color") if data.get("team_color") in ("red", "blue") else None,
            "prediction": prediction or None,
        }

    def snapshot(self, epoch, since):
        with self.lock:
            age = None if self.received is None else time.monotonic() - self.received
            status = "waiting" if age is None else "stale" if age > 1 else "live"
            frames = [frame for frame in self.history if epoch != self.epoch or frame["id"] > since]
            latest = self.history[-1] if self.history else {}
            return {**latest, "status": status, "age": age, "epoch": self.epoch, "frames": frames, "history_s": 30}
