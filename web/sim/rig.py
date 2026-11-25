import ctypes
import math
import random
from collections import deque
from functools import cache
from pathlib import Path


@cache
def load_step():
    binary = Path(__file__).resolve().parents[2] / 'build' / 'libcamera_rig.so'
    step = ctypes.CDLL(str(binary)).rig_step
    step.argtypes = [ctypes.POINTER(ctypes.c_double), *([ctypes.c_double] * 4)]
    step.restype = None
    return step


def quaternion(yaw, pitch):
    cosine_yaw, sine_yaw = math.cos(yaw / 2), math.sin(yaw / 2)
    cosine_pitch, sine_pitch = math.cos(pitch / 2), math.sin(pitch / 2)
    return [cosine_yaw * cosine_pitch, -sine_yaw * sine_pitch,
            cosine_yaw * sine_pitch, sine_yaw * cosine_pitch]


class VirtualRig:
    def __init__(self):
        self.state = (ctypes.c_double * 4)()
        self.reference = self.active = (0.0, 0.0)
        self.pending = deque()
        self.time = 0.0
        self.random = random.Random(713)

    def command(self, yaw, pitch, delay):
        self.reference = (yaw, pitch)
        due = self.time + delay
        while self.pending and self.pending[-1][0] >= due:
            self.pending.pop()
        self.pending.append((due, self.reference))

    def position(self, yaw, pitch):
        self.state[:] = (yaw, pitch, 0.0, 0.0)
        self.reference = self.active = (yaw, pitch)
        self.pending.clear()

    def advance(self, until, limit):
        if until > self.time and (any(self.active) or any(self.state)):
            load_step()(self.state, *self.active, limit, until - self.time)
        self.time = until

    def sample(self, timestamp, settings):
        limit = settings['rig_accel_rad_s2']
        while self.pending and self.pending[0][0] <= timestamp:
            due, target = self.pending.popleft()
            self.advance(due, limit)
            self.active = target
        self.advance(timestamp, limit)
        yaw, pitch = self.state[:2]
        sigma = settings['imu_sigma_rad'] if settings['imu_noise_enabled'] else 0
        measured = [angle + self.random.gauss(0, sigma) if sigma else angle for angle in (yaw, pitch)]
        return {'reference_rad': self.reference, 'pose_rad': [yaw, pitch],
                'imu': {'timestamp_s': timestamp, 'q_wxyz': quaternion(*measured)}}
