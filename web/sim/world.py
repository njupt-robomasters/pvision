import math
import random


CAMERA = {"width": 704, "height": 400, "focal": 560, "z": 0.85}
FLAT = {"id": "flat", "bounds": [0, 10, -4, 4], "units": "m", "axes": "forward,left,up"}
SHAPE = [0.29, 0.035, 0.06]
START = (5.3, 0.0, 0.46, 0.22)


class FlatWorld:
    arena = FLAT
    camera = CAMERA

    def __init__(self):
        self.reset()

    def reset(self):
        self.pose = START
        self.random = random.Random(2405)
        self.travel_origin = None
        self.direction = 1

    def advance(self, time, drive, settings, dt):
        pos_x, pos_y, height, yaw = self.pose
        forward = left = turn = 0.0
        if drive["mode"] == "manual":
            self.travel_origin = None
            forward, left, turn = drive["axes"]
            norm = max(1, math.hypot(forward, left))
            forward *= settings["manual_m_s"] / norm
            left *= settings["manual_m_s"] / norm
            turn *= settings["manual_rad_s"]
        else:
            if not drive["translate"] or settings["travel_m"] == 0:
                self.travel_origin = None
            else:
                if self.travel_origin is None:
                    self.travel_origin = pos_y
                    self.direction = 1
                minimum = max(self.arena["bounds"][2] + .45, self.travel_origin - settings["travel_m"])
                maximum = min(self.arena["bounds"][3] - .45, self.travel_origin + settings["travel_m"])
                span = maximum - minimum
                step = settings["travel_m_s"] * dt
                if span > 0 and step > 0:
                    start = max(minimum, min(maximum, pos_y)) - minimum
                    phase = start if self.direction > 0 else 2 * span - start
                    phase = (phase + step % (2 * span)) % (2 * span)
                    next_left = minimum + (phase if phase < span else 2 * span - phase)
                    left = (next_left - pos_y) / dt
                    self.direction = 1 if phase < span else -1
            turn = settings["spin_rad_s"] if drive["rotate"] else 0.0
        min_x, max_x, min_y, max_y = self.arena["bounds"]
        clearance = 0.45
        next_x = max(max(1.1, min_x + clearance), min(max_x - clearance, pos_x + forward * dt))
        next_y = max(min_y + clearance, min(max_y - clearance, pos_y + left * dt))
        self.pose = (next_x, next_y, height, math.remainder(yaw + turn * dt, math.tau))
        return self.observe(time, settings, math.hypot(next_x - pos_x, next_y - pos_y) / dt, turn)

    def observe(self, time, settings, speed=0.0, turn=0.0):
        pos_x, pos_y, height, yaw = self.pose
        dropout = settings["dropout_start_s"] <= time < settings["dropout_start_s"] + settings["dropout_s"]
        detections = plate_pixels(self.pose, self.camera) if not dropout else []
        noise = settings["noise_m"]
        pose = [pos_x, pos_y, height, yaw, *SHAPE]
        observation = None
        if detections:
            observation = [coordinate + self.random.gauss(0, noise) for coordinate in self.pose[:3]]
            observation.append(math.remainder(yaw + self.random.gauss(0, settings["heading_noise_rad"]), math.tau))
        return pose, detections, observation, speed, turn


def plate_pixels(pose, camera):
    pos_x, pos_y, height, yaw = pose
    detected = []
    for plate in range(4):
        angle = yaw + plate * math.pi / 2
        cosine, sine = math.cos(angle), math.sin(angle)
        radius = SHAPE[0] + (plate % 2) * SHAPE[1]
        center_x, center_y = pos_x - radius * cosine, pos_y - radius * sine
        if cosine * center_x + sine * center_y <= 0:
            continue
        corners = []
        for side, up in ((-.088, .042), (.088, .042), (.088, -.042), (-.088, -.042)):
            forward, left = center_x - side * sine, center_y + side * cosine
            top = height + (plate % 2) * SHAPE[2] + up
            pixel_x = camera["width"] / 2 - camera["focal"] * left / forward
            pixel_y = camera["height"] / 2 - camera["focal"] * (top - camera["z"]) / forward
            if not (0 <= pixel_x < camera["width"] and 0 <= pixel_y < camera["height"]):
                break
            corners.append([round(pixel_x, 3), round(pixel_y, 3)])
        if len(corners) == 4:
            detected.append({"id": plate, "corners": corners})
    return detected
