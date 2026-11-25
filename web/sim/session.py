import json
import math
import select
import subprocess
import threading
import time
from collections import deque

from observation import validate
from sim.world import camera_model, measurement_from_detections
from sim.rig import VirtualRig

HISTORY_SECONDS = 30
HISTORY_SAMPLES = 16384
LEASE = 0.35


class ArmorObserver:
    def __init__(self, binary):
        self.process = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def send(self, line):
        self.process.stdin.write((line + "\n").encode())
        self.process.stdin.flush()
        if not select.select([self.process.stdout], [], [], 0.5)[0]:
            raise TimeoutError("EKF 响应超时")
        return json.loads(self.process.stdout.readline())

    def reset(self):
        self.send("reset")

    def observe(self, measurement, dt):
        fields = [dt, int(measurement is not None), *(measurement or [])]
        return self.send(" ".join(map(str, fields)))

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


class Simulation:
    def __init__(self, world, settings, observer=None):
        self.world = world
        self.observer = observer
        self.settings = settings
        self.rig = VirtualRig()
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

    def record(self, sample, dt, rig, camera):
        truth, detections, speed, turn = sample
        measurement = measurement_from_detections(detections, camera, self.settings)
        result = self.observer.observe(measurement, self.dt if dt is None else dt) if self.observer else {}
        estimate = result.get('estimate')
        model = [*estimate, *truth[4:]] if estimate is not None else None
        yaw, pitch = rig['pose_rad']
        aim = None
        if estimate is not None and all(map(math.isfinite, estimate[:3])):
            forward, left, up = estimate[:3]
            distance = math.hypot(forward, left)
            if distance > .01:
                aim = [yaw + math.remainder(math.atan2(left, forward) - yaw, math.tau),
                       math.atan2(camera['z'] - up, distance)]
        reference = aim if self.rig_follow else rig['reference_rad']
        if self.running and self.rig_follow and aim is not None:
            self.rig.command(*aim, self.settings['rig_delay_s'])
        rig.update(mode='follow' if self.rig_follow else 'manual', setpoint_rad=self.rig.reference,
                   aim_rad=aim, reference_rad=reference,
                   error_rad=[math.remainder(reference[0] - yaw, math.tau), reference[1] - pitch]
                   if reference is not None else None)
        metrics = {"speed_m_s": speed, "spin_rad_s": turn, "detections": len(detections)}
        self.history.append({
            "id": self.frame, "time": self.elapsed, "truth": truth, "model": model,
            "rig": rig, "camera": camera,
            "team_color": self.settings["team_color"],
            "source_hz": self.settings["source_hz"],
            "detections": detections, "armor_num": len(detections), "prediction": result.get('prediction'),
            "updated": bool(self.observer and measurement is not None), "metrics": metrics,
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
                self.axes = [0, 0, 0]
                self.rig_axes = [0, 0]
                if self.observer:
                    self.observer.reset()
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
            elif action in ('settings', 'patch-settings'):
                values = command['values'] if action == 'settings' else validate({**self.settings, **command['values']})
                frequency_changed = self.settings['source_hz'] != values['source_hz']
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
                    "observer": self.observer is not None,
                    "settings": self.settings, "error": self.error}

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.thread.join()
        if self.observer:
            self.observer.close()
