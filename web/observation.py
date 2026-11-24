import json
import math
import socket
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
DEFAULTS = ROOT / "configs" / "observation_sim.yaml"
LOCAL = ROOT / "configs" / "observation_sim.local.yaml"
BODY_LIMITS_M = {'folded': .6, 'extended': .8}
FIELDS = {
    "manual_m_s": (0, None),
    "manual_rad_s": (0, None),
    "travel_m_s": (0, None),
    "travel_m": (0, 2.2),
    "spin_rad_s": (None, None),
    "source_hz": (1, 120),
    "body_length_m": (0, .8), "body_width_m": (0, .8),
    "radius_x_m": (0, .4), "radius_y_m": (0, .4),
    "offset_y_m": (-.05, .05), "offset_x_m": (-.05, .05),
    "edge_x_m": (0, .4), "edge_y_m": (0, .4),
    "noise_m": (0, 0.25),
    "heading_noise_rad": (0, 0.5),
    "dropout_start_s": (0, 60),
    "dropout_s": (0, 3),
}


def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate(parameters):
    if not isinstance(parameters, dict) or parameters.keys() != FIELDS.keys() | {"team_color", "mount_state"}:
        raise ValueError("仿真参数字段有误")
    for name, (minimum, maximum) in FIELDS.items():
        value = parameters[name]
        if not finite_number(value) or (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
            raise ValueError(f"{name} 超出允许范围")
    if parameters['team_color'] not in ('red', 'blue'):
        raise ValueError('仿真车颜色须为红或蓝')
    if int(parameters['source_hz']) != parameters['source_hz']:
        raise ValueError('数据频率需要整数 Hz')
    state = parameters['mount_state']
    if not isinstance(state, str) or state not in BODY_LIMITS_M:
        raise ValueError('请选择收纳态或伸展态')
    if max(parameters['body_length_m'], parameters['body_width_m']) > BODY_LIMITS_M[state]:
        raise ValueError(f'所选形态长宽上限为 {BODY_LIMITS_M[state]:.2f} m（表 2-7、2-8）')
    for radius, offset, size in [('radius_x_m', 'offset_x_m', 'body_length_m'), ('radius_y_m', 'offset_y_m', 'body_width_m')]:
        if not 0 < parameters[radius] < parameters[size] / 2 or abs(parameters[offset]) >= parameters[size] / 2:
            raise ValueError('模块中心须在车体轮廓内，半径须大于零')
    if min(parameters['edge_x_m'], parameters['edge_y_m']) <= 0:
        raise ValueError('装甲下边缘须高于地面（S125）')
    if abs(parameters['edge_x_m'] - parameters['edge_y_m']) > .1 + 1e-12:
        raise ValueError('两组装甲下边缘高度差不能超过 0.10 m（S124）')
    return {**parameters, 'source_hz': int(parameters['source_hz'])}


def load_settings(local, defaults):
    if not isinstance(local, dict):
        raise ValueError("仿真配置需要键值对")
    legacy_auto = {"travel_m", "spin_deg_s", "noise_m", "dropout_s"}
    legacy_drive = {"manual_m_s", "manual_deg_s", "travel_m_s"}
    if set(local) in (legacy_auto, legacy_auto | legacy_drive):
        local = local.copy()
        for old, new in (("spin_deg_s", "spin_rad_s"), ("manual_deg_s", "manual_rad_s")):
            if old in local:
                if not finite_number(local[old]):
                    raise ValueError(f"{old} 需要有限数值")
                local[new] = math.radians(local.pop(old))
        local = {**defaults, **local}
    previous_si = {'manual_m_s', 'manual_rad_s', 'travel_m_s', 'spin_rad_s', 'travel_m',
                   'noise_m', 'heading_noise_rad', 'dropout_start_s', 'dropout_s'}
    if local.keys() == previous_si:
        local = {**defaults, **local}
    if local.keys() == defaults.keys() - {'mount_state'}:
        local = {**defaults, **local}
    return validate(local)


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
    raise ValueError("操作或参数超出范围")


class Observation:
    def __init__(self, config):
        self.config = config

    def settings(self):
        defaults = validate(yaml.safe_load(DEFAULTS.read_text(encoding="utf-8")))
        try:
            local = yaml.safe_load(self.config.read_text(encoding="utf-8"))
            values = load_settings(local, defaults)
            saved = True
        except FileNotFoundError:
            values, saved = defaults, False
        return dict(fields=FIELDS, body_limits_m=BODY_LIMITS_M, values=values, defaults=defaults, saved=saved)

    def save(self, parameters):
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=self.config.parent,
            prefix=self.config.name + ".", suffix=".tmp", delete=False,
        ) as output:
            temporary = Path(output.name)
            try:
                yaml.safe_dump(parameters, output, sort_keys=False)
                output.close()
                temporary.replace(self.config)
            finally:
                temporary.unlink(missing_ok=True)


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
                if not isinstance(data, dict) or not finite_number(data.get("armor_num")):
                    continue
                frame = self.observation(data)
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
        return {
            "armor_num": data["armor_num"],
            "state": data.get("state") if isinstance(data.get("state"), str) else None,
            "armor": values(("armor_x", "armor_y", "armor_z")) if data["armor_num"] > 0 else None,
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
