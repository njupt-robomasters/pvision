import json
import math
import random
import select
import subprocess
import tempfile
from pathlib import Path

import yaml

from aim_params import aim_to_yaml
from sim.world import ROBOT_NUMBER, plate_hit

# 与 tools/trajectory.cpp 相同的重力加速度，弹道不计空气阻力
GRAVITY = 9.7833
# YOLOv5 默认颜色顺序 blue, red, extinguish, purple（armor.hpp:110）
COLOR_IDS = {'blue': 0, 'red': 1}
# 云台中心系的相机外参：光学系 x 右 y 下 z 前 → 云台系 x 前 y 左 z 上，相机位于转轴中心
R_CAMERA2GIMBAL = [0, 0, 1, -1, 0, 0, 0, -1, 0]
BULLET_LIFETIME_S = 2.0


class AimBackend:
    """车端火控链路的子进程封装，见 web/sim/aim_backend.cpp。"""

    def __init__(self, binary, base_config):
        self.base = yaml.safe_load(Path(base_config).read_text(encoding='utf-8'))
        if not isinstance(self.base, dict):
            raise ValueError(f'{base_config} 须为 YAML 映射')
        self.directory = tempfile.TemporaryDirectory(prefix='aim_backend.')
        self.path = Path(self.directory.name) / 'sentry_sim.yaml'
        self.process = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def send(self, line):
        self.process.stdin.write((line + '\n').encode())
        self.process.stdin.flush()
        if not select.select([self.process.stdout], [], [], 1.0)[0]:
            raise TimeoutError('火控后端响应超时')
        reply = self.process.stdout.readline()
        if not reply:
            raise OSError('火控后端已退出')
        result = json.loads(reply)
        if 'error' in result:
            raise ValueError(f'火控后端拒绝：{result["error"]}')
        return result

    def configure(self, aim, camera, rebuild_tracker):
        focal, width, height = camera['focal'], camera['width'], camera['height']
        config = {**self.base, **aim_to_yaml(aim),
                  'camera_matrix': [focal, 0, width / 2, 0, focal, height / 2, 0, 0, 1],
                  'distort_coeffs': [0, 0, 0, 0, 0], 'R_gimbal2imubody': [1, 0, 0, 0, 1, 0, 0, 0, 1],
                  'R_camera2gimbal': R_CAMERA2GIMBAL, 't_camera2gimbal': [0, 0, 0],
                  'sim_image_width': width, 'sim_image_height': height}
        self.path.write_text(yaml.safe_dump(config, sort_keys=False), encoding='utf-8')
        self.send(f'config {self.path} {int(rebuild_tracker)}')

    def reset(self):
        self.send('reset')

    def frame(self, timestamp, quaternion, bullet_speed, team_color, detections):
        fields = [timestamp, *quaternion, bullet_speed, int(team_color == 'blue'), len(detections)]
        for detection in detections:
            fields += [COLOR_IDS[team_color], ROBOT_NUMBER, *(value for corner in detection['corners'] for value in corner)]
        return self.send('frame ' + ' '.join(map(str, fields)))

    def close(self):
        try:
            self.process.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process.stdout.close()
        self.directory.cleanup()


class Shots:
    """下位机拨弹与弹丸飞行：开火指令有效时按射频发射，逐步检查是否击中装甲受击面。"""

    def __init__(self):
        self.random = random.Random(1709)
        self.bullets = []
        self.last_shot = -math.inf
        self.totals = {'fired': 0, 'hits': 0, 'misses': 0}

    def fire(self, now, muzzle, pose, settings):
        if now - self.last_shot < 1 / settings['fire_rate_hz'] - 1e-9:
            return 0
        self.last_shot = now
        yaw = pose[0] + math.radians(settings['muzzle_yaw_bias_deg'])
        pitch = pose[1] + math.radians(settings['muzzle_pitch_bias_deg'])
        spread = math.radians(settings['shot_spread_deg'])
        if spread:
            yaw += self.random.gauss(0, spread)
            pitch += self.random.gauss(0, spread)
        speed = settings['bullet_speed_m_s'] + (self.random.gauss(0, settings['bullet_speed_sigma_m_s'])
                                                if settings['bullet_speed_sigma_m_s'] else 0)
        # 云台 pitch 向下为正
        velocity = [speed * math.cos(pitch) * math.cos(yaw), speed * math.cos(pitch) * math.sin(yaw),
                    -speed * math.sin(pitch)]
        self.bullets.append({'position': list(muzzle), 'velocity': velocity, 'age': 0.0, 'closest': math.inf})
        self.totals['fired'] += 1
        return 1

    def advance(self, dt, plates):
        hits, misses = [], []
        remaining = []
        for bullet in self.bullets:
            start = bullet['position']
            vx, vy, vz = bullet['velocity']
            end = [start[0] + vx * dt, start[1] + vy * dt, start[2] + vz * dt - GRAVITY * dt * dt / 2]
            bullet['velocity'][2] = vz - GRAVITY * dt
            bullet['position'] = end
            bullet['age'] += dt
            for plate in plates:
                bullet['closest'] = min(bullet['closest'], math.dist(end, plate['center']))
            plate = plate_hit(start, end, plates)
            if plate is not None:
                hits.append(plate)
            elif end[2] < 0 or bullet['age'] > BULLET_LIFETIME_S:
                misses.append(round(bullet['closest'], 4))
            else:
                remaining.append(bullet)
        self.bullets = remaining
        self.totals['hits'] += len(hits)
        self.totals['misses'] += len(misses)
        return hits, misses

    def positions(self):
        return [[round(value, 3) for value in bullet['position']] for bullet in self.bullets]
