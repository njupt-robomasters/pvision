import json
import math
import select
import subprocess
import threading
import time
from collections import deque

from sim.world import DT, FPS


HISTORY_SECONDS = 30
LEASE = 0.35


class Estimator:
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

    def observe(self, measurement, noise):
        fields = [noise, int(measurement is not None), *(measurement or [])]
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
    def __init__(self, world, estimator, settings):
        self.world = world
        self.estimator = estimator
        self.settings = settings
        self.history = deque(maxlen=HISTORY_SECONDS * FPS + 1)
        self.condition = threading.Condition()
        self.running = False
        self.closed = False
        self.epoch = time.time_ns() // 1_000_000
        self.frame = 0
        self.axes = [0, 0, 0]
        self.expires = 0.0
        self.mode = "manual"
        self.translate = True
        self.rotate = True
        self.error = None
        self.record(self.world.observe(0, self.settings))
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def record(self, sample):
        truth, detections, observation, speed, turn = sample
        estimate = self.estimator.observe(observation, self.settings["noise_m"])
        model = [*estimate, *truth[4:]] if estimate is not None else None
        metrics = {"speed": speed, "spin": turn, "detections": len(detections)}
        if model:
            metrics["position_error"] = math.dist(model[:2], truth[:2])
            metrics["heading_error"] = abs(math.remainder(model[3] - truth[3], 360))
        self.history.append({
            "id": self.frame, "time": self.frame * DT, "truth": truth, "model": model,
            "detections": detections, "updated": observation is not None, "metrics": metrics,
        })

    def loop(self):
        with self.condition:
            while not self.closed:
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
                try:
                    self.record(self.world.advance(self.frame * DT, drive, self.settings))
                except (OSError, ValueError):
                    self.running = False
                    self.error = "仿真 EKF 进程异常，需重启服务"
                self.next_step = max(time.monotonic(), self.next_step + DT)

    def update(self, command):
        with self.condition:
            if self.error:
                raise RuntimeError(self.error)
            action = command["action"]
            if action == "start" and not self.running:
                self.running = True
                self.next_step = time.monotonic() + DT
            elif action == "pause":
                self.running = False
                self.axes = [0, 0, 0]
            elif action == "reset":
                self.axes = [0, 0, 0]
                self.estimator.reset()
                self.world.reset()
                self.frame = 0
                self.epoch += 1
                self.history.clear()
                self.record(self.world.observe(0, self.settings))
                self.next_step = time.monotonic() + DT
            elif action == "mode":
                self.mode = command["mode"]
                self.translate = command["translate"]
                self.rotate = command["rotate"]
                self.axes = [0, 0, 0]
            elif action == "drive" and self.running and self.mode == "manual":
                self.axes = command["axes"]
                self.expires = time.monotonic() + LEASE
            elif action == "settings":
                self.settings = command["values"]
            self.condition.notify()
            return self.epoch

    def snapshot(self, epoch, since):
        with self.condition:
            frames = [frame for frame in self.history if epoch != self.epoch or frame["id"] > since]
            return {"epoch": self.epoch, "running": self.running, "mode": self.mode,
                    "translate": self.translate, "rotate": self.rotate, "frames": frames,
                    "camera": self.world.camera, "arena": self.world.arena, "fps": FPS,
                    "history_s": HISTORY_SECONDS, "error": self.error}

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.thread.join()
        self.estimator.close()
