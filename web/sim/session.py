import json
import select
import subprocess
import threading
import time
from collections import deque

from sim.world import measurement_from_detections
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
        self.mode = "manual"
        self.translate = True
        self.rotate = True
        self.error = None
        self.record(self.world.observe(self.settings))
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def record(self, sample, dt=None):
        truth, detections, speed, turn = sample
        measurement = measurement_from_detections(detections, self.world.camera, self.settings)
        result = self.observer.observe(measurement, self.dt if dt is None else dt) if self.observer else {}
        estimate = result.get('estimate')
        model = [*estimate, *truth[4:]] if estimate is not None else None
        metrics = {"speed_m_s": speed, "spin_rad_s": turn, "detections": len(detections)}
        self.history.append({
            "id": self.frame, "time": self.elapsed, "truth": truth, "model": model,
            "rig": self.rig.sample(self.elapsed, self.settings),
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
                if not self.running:
                    self.condition.wait()
                    continue
                remaining = self.next_step - time.monotonic()
                if remaining > 0:
                    self.condition.wait(remaining)
                    continue
                axes = self.axes if time.monotonic() < self.expires else [0, 0, 0]
                drive = dict(mode=self.mode, translate=self.translate, rotate=self.rotate, axes=axes)
                self.frame += 1
                now = time.monotonic()
                lateness = now - self.next_step
                dt = self.dt + (lateness if lateness >= self.dt else 0)
                self.next_step += dt
                self.elapsed += dt
                try:
                    self.record(self.world.advance(drive, self.settings, dt), dt)
                except (OSError, ValueError):
                    self.running = False
                    self.error = "仿真会话异常，需重启服务"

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
            elif action == "reset":
                self.rig = VirtualRig()
                self.axes = [0, 0, 0]
                if self.observer:
                    self.observer.reset()
                self.world.reset()
                self.frame = 0
                self.elapsed = 0.0
                self.epoch += 1
                self.history.clear()
                self.record(self.world.observe(self.settings))
                self.next_step = time.monotonic() + self.dt
            elif action == "mode":
                self.mode = command["mode"]
                self.translate = command["translate"]
                self.rotate = command["rotate"]
                self.axes = [0, 0, 0]
            elif action == "drive" and self.running and self.mode == "manual":
                self.axes = command["axes"]
                self.expires = time.monotonic() + LEASE
            elif action == 'rig':
                self.rig.command(command['yaw_rad'], command['pitch_rad'], self.settings['rig_delay_s'])
            elif action == "settings":
                frequency_changed = self.settings['source_hz'] != command['values']['source_hz']
                self.settings = command["values"]
                if frequency_changed and self.running:
                    self.next_step = time.monotonic() + self.dt
                if self.frame == 0 and not self.running:
                    if self.observer:
                        self.observer.reset()
                    self.world.reset()
                    self.history.clear()
                    self.epoch += 1
                    self.record(self.world.observe(self.settings))
            self.condition.notify()
            return self.epoch

    def snapshot(self, epoch, since):
        with self.condition:
            frames = [frame for frame in self.history if epoch != self.epoch or frame["id"] > since]
            return {"epoch": self.epoch, "running": self.running, "mode": self.mode,
                    "translate": self.translate, "rotate": self.rotate, "frames": frames,
                    "camera": self.world.camera, "arena": self.world.arena, "fps": self.settings['source_hz'],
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
