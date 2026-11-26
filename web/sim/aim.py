import json
import math
import random
import select
import subprocess
import tempfile
from collections import deque
from pathlib import Path

import yaml

from sim.world import ROBOT_NUMBER, camera2gimbal, dot, plate_hit

# 与 tools/trajectory.cpp 相同的重力加速度
GRAVITY = 9.7833
# 深大模型颜色顺序 blue, red, white, purple（configs/real.yaml 的 color_order）
COLOR_IDS = {'blue': 0, 'red': 1}
BULLET_LIFETIME_S = 2.0
SUBSTEP_S = 0.001  # 弹道积分步长
IMPACTS = 400  # 快捷台保留的命中点数量


class AimBackend:
    """车端火控链路的子进程封装，见 web/sim/aim_backend.cpp。"""

    def __init__(self, binary):
        self.directory = tempfile.TemporaryDirectory(prefix='aim_backend.')
        self.path = Path(self.directory.name) / 'sim_backend.yaml'
        self.process = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def send(self, line):
        self.process.stdin.write((line + '\n').encode())
        self.process.stdin.flush()
        if not select.select([self.process.stdout], [], [], 2.0)[0]:
            raise TimeoutError('火控后端响应超时')
        reply = self.process.stdout.readline()
        if not reply:
            raise OSError('火控后端已退出')
        result = json.loads(reply)
        if 'error' in result:
            raise ValueError(f'火控后端拒绝：{result["error"]}')
        return result

    def configure(self, config, camera, settings, rebuild_tracker):
        """config：选用的车端配置（已叠加网页改动）；相机内参取仿真相机，外参取仿真安装真值。"""
        focal, width, height = camera['focal'], camera['width'], camera['height']
        config = {**config, 'camera_matrix': [focal, 0, width / 2, 0, focal, height / 2, 0, 0, 1],
                  'distort_coeffs': [0, 0, 0, 0, 0], 'R_gimbal2imubody': [1, 0, 0, 0, 1, 0, 0, 0, 1]}
        config.pop('calibration_image_width', None)
        config.pop('calibration_image_height', None)
        config['R_camera2gimbal'], config['t_camera2gimbal'] = camera2gimbal(settings)
        self.path.write_text(yaml.safe_dump(config, sort_keys=False), encoding='utf-8')
        self.send(f'config {self.path} {int(rebuild_tracker)} {width} {height}')

    def reset(self):
        self.send('reset')

    def model(self):
        """装甲板 PnP 尺寸（灯条长、板宽、后仰角），与 Solver 同源，仿真合成检测用。"""
        return self.send('model')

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
    """下位机拨弹与 17 mm 弹丸飞行：开火指令有效且已批准时按射频发射，计重力与二次空气阻力，检查是否击中受击面。"""

    def __init__(self):
        self.random = random.Random(1709)
        self.bullets = []
        self.last_shot = -math.inf
        self.clear()

    def clear(self):
        """清零统计（不影响飞行中的弹丸）。"""
        self.totals = {'fired': 0, 'hits': 0, 'misses': 0}
        self.impacts = deque(maxlen=IMPACTS)  # [板号, 横向 m, 纵向 m]

    def fire(self, now, muzzle, pose, settings):
        if now - self.last_shot < 1 / settings['fire_rate_hz'] - 1e-9:
            return 0
        self.last_shot = now
        yaw = pose[0] + math.radians(settings['muzzle_yaw_bias_deg'])
        pitch = pose[1] + math.radians(settings['muzzle_pitch_bias_deg'])
        # 枪管口相对云台转轴中心的位移，按当前偏航转到场地系（x 前、y 左、z 上）
        offset_x, offset_y = settings['muzzle_x_m'], settings['muzzle_y_m']
        origin = [muzzle[0] + offset_x * math.cos(pose[0]) - offset_y * math.sin(pose[0]),
                  muzzle[1] + offset_x * math.sin(pose[0]) + offset_y * math.cos(pose[0]),
                  muzzle[2] + settings['muzzle_z_m']]
        spread = math.radians(settings['shot_spread_deg'])
        if spread:
            yaw += self.random.gauss(0, spread)
            pitch += self.random.gauss(0, spread)
        # 实际出膛速度：以下位机上报的出膛速度均值为基准，再叠加散布
        mean = settings['muzzle_speed_m_s']
        speed = max(0.0, mean + (self.random.gauss(0, settings['bullet_speed_sigma_m_s'])
                                 if settings['bullet_speed_sigma_m_s'] else 0))
        # 云台 pitch 向下为正
        velocity = [speed * math.cos(pitch) * math.cos(yaw), speed * math.cos(pitch) * math.sin(yaw),
                    -speed * math.sin(pitch)]
        self.bullets.append({'position': origin, 'velocity': velocity, 'age': 0.0,
                             'closest': math.inf, 'nearest': None})
        self.totals['fired'] += 1
        return 1

    @staticmethod
    def drag_factor(settings):
        """k = ρ·Cd·A / (2m)，阻力加速度 = −k·|v|·v。"""
        area = math.pi * (settings['bullet_diameter_mm'] / 2000) ** 2
        return settings['air_density_kg_m3'] * settings['drag_coefficient'] * area / (2 * settings['bullet_mass_g'] / 1000)

    def advance(self, dt, plates, settings, now):
        hits, misses, remaining = [], [], []
        k = self.drag_factor(settings)
        steps = max(1, math.ceil(dt / SUBSTEP_S))
        step = dt / steps
        for bullet in self.bullets:
            start = list(bullet['position'])
            position, velocity = bullet['position'], bullet['velocity']
            for _ in range(steps):
                speed = math.sqrt(sum(value * value for value in velocity))
                acceleration = [-k * speed * velocity[0], -k * speed * velocity[1], -k * speed * velocity[2] - GRAVITY]
                for axis in range(3):
                    position[axis] += velocity[axis] * step + acceleration[axis] * step * step / 2
                    velocity[axis] += acceleration[axis] * step
            bullet['age'] += dt
            for plate in plates:
                distance = math.dist(position, plate['center'])
                if distance < bullet['closest']:
                    bullet['closest'] = distance
                    bullet['nearest'] = (plate, list(position))
            hit = plate_hit(start, position, plates)
            if hit is not None:
                hits.append(hit[0])
                self.impacts.append([hit[0], round(hit[1], 4), round(hit[2], 4), round(now, 3), True])
            elif position[2] < 0 or bullet['age'] > BULLET_LIFETIME_S:
                misses.append(round(bullet['closest'], 4))
                # 脱靶点取最靠近受击面时的板面坐标，画布上作为红点淡出
                if bullet['nearest'] is not None:
                    plate, point = bullet['nearest']
                    local = [point[axis] - plate['center'][axis] for axis in range(3)]
                    self.impacts.append([plate['id'], round(dot(local, plate['tangent']), 4),
                                         round(dot(local, plate['up']), 4), round(now, 3), False])
            else:
                remaining.append(bullet)
        self.bullets = remaining
        self.totals['hits'] += len(hits)
        self.totals['misses'] += len(misses)
        return hits, misses

    def positions(self):
        return [[round(value, 3) for value in bullet['position']] for bullet in self.bullets]
