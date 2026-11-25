import math
import random


CAMERA_HEIGHT = 0.85
FLAT = {"id": "flat", "bounds": [0, 10, -4, 4], "units": "m", "axes": "forward,left,up"}
START = (5.3, 0.0, 0.272, 0.22)
# 小装甲灯条端点：间距 135 mm、灯条长 56 mm，与 tasks/auto_aim/solver.cpp:14-16 的 PnP 模型一致
LIGHTBAR_HALF_SPAN = 0.0675
LIGHTBAR_HALF_LENGTH = 0.028
# 装甲板上沿向车体中心后仰 15°，与 Solver::reproject_armor（solver.cpp:143）的假设一致
ARMOR_TILT = math.radians(15)
# 受击面按小装甲模块外形估算：宽 140 mm、高 125 mm；模块中心离下边缘半个高度
PLATE_HALF_WIDTH = 0.070
PLATE_HALF_HEIGHT = 0.0625
# 合成检测的兵种：3 号步兵（YOLOv5 数字 id 3），小装甲
ROBOT_NUMBER = 3

def camera_model(settings, pose=(0.0, 0.0)):
    yaw, pitch = pose
    cy, sy = math.cos(yaw), math.sin(yaw)
    cp, sp = math.cos(pitch), math.sin(pitch)
    width, height = settings['camera_width_px'], settings['camera_height_px']
    hfov = settings['camera_hfov_deg']
    focal = width / (2 * math.tan(math.radians(hfov) / 2))
    return {'width': width, 'height': height, 'focal': focal, 'z': CAMERA_HEIGHT, 'hfov_deg': hfov,
            'basis': ((cy * cp, sy * cp, -sp), (-sy, cy, 0), (cy * sp, sy * sp, cp))}


def dot(first, second):
    return sum(left * right for left, right in zip(first, second))


class FlatWorld:
    arena = FLAT

    def __init__(self):
        self.reset()

    def reset(self):
        self.pose = START
        self.random = random.Random(2405)
        self.travel_origin = None
        self.direction = 1

    def advance(self, drive, settings, dt, camera=None):
        pos_x, pos_y, height, yaw = self.pose
        forward = left = turn = 0.0
        if drive["mode"] == "manual":
            self.travel_origin = None
            forward, left, turn = drive["axes"]
            norm = max(1, math.hypot(forward, left))
            forward *= settings["manual_m_s"] / norm
            left *= settings["manual_m_s"] / norm
            turn *= settings['manual_rad_s']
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
        return self.observe(settings, math.hypot(next_x - pos_x, next_y - pos_y) / dt, turn, camera)

    def observe(self, settings, speed=0.0, turn=0.0, camera=None):
        camera = camera or camera_model(settings)
        pos_x, pos_y, _, yaw = self.pose
        pose = (pos_x, pos_y, settings['edge_x_m'] + PLATE_HALF_HEIGHT, yaw)
        self.pose = pose
        detections = plate_pixels(pose, camera, settings)
        noise = settings['corner_noise_px']
        if noise:
            for detection in detections:
                for corner in detection['corners']:
                    for axis, extent in enumerate((camera['width'], camera['height'])):
                        corner[axis] = round(max(0, min(extent - 1, corner[axis] + self.random.gauss(0, noise))), 3)
        return [*pose, *shape_from_settings(settings)], detections, speed, turn


def shape_from_settings(settings):
    return [settings['radius_x_m'], settings['radius_y_m'] - settings['radius_x_m'],
            settings['edge_y_m'] - settings['edge_x_m'], settings['offset_x_m'], settings['offset_y_m'],
            settings['body_length_m'], settings['body_width_m'], settings['edge_x_m']]


def plate_geometry(settings, plate):
    group = plate % 2
    radius = settings['radius_y_m'] if group else settings['radius_x_m']
    offset_forward = settings['offset_x_m'] if group else 0.0
    offset_left = settings['offset_y_m'] if not group else 0.0
    height_delta = settings['edge_y_m'] - settings['edge_x_m'] if group else 0.0
    return radius, offset_forward, offset_left, height_delta


def plate_frames(pose, settings):
    """Return each plate's center, horizontal tangent (toward the viewer's left) and tilted up axis."""
    pos_x, pos_y, height, yaw = pose
    frames = []
    for plate in range(4):
        angle = yaw + plate * math.pi / 2
        cosine, sine = math.cos(angle), math.sin(angle)
        radius, offset_forward, offset_left, height_delta = plate_geometry(settings, plate)
        center = (pos_x - radius * cosine + offset_forward * math.cos(yaw) - offset_left * math.sin(yaw),
                  pos_y - radius * sine + offset_forward * math.sin(yaw) + offset_left * math.cos(yaw),
                  height + height_delta)
        tangent = (-sine, cosine, 0.0)
        up = (math.sin(ARMOR_TILT) * cosine, math.sin(ARMOR_TILT) * sine, math.cos(ARMOR_TILT))
        normal = (-math.cos(ARMOR_TILT) * cosine, -math.cos(ARMOR_TILT) * sine, math.sin(ARMOR_TILT))
        frames.append({'id': plate, 'center': center, 'tangent': tangent, 'up': up, 'normal': normal})
    return frames


def plate_pixels(pose, camera, settings):
    """Project the light-bar endpoints of every plate facing the camera.

    Corners follow the detector order: top-left, top-right, bottom-right, bottom-left in the image.
    """
    detected = []
    origin = (0.0, 0.0, camera['z'])
    for plate in plate_frames(pose, settings):
        center, tangent, up, normal = plate['center'], plate['tangent'], plate['up'], plate['normal']
        if dot(normal, [center[axis] - origin[axis] for axis in range(3)]) >= 0:
            continue
        corners = []
        for side, lift in ((LIGHTBAR_HALF_SPAN, LIGHTBAR_HALF_LENGTH), (-LIGHTBAR_HALF_SPAN, LIGHTBAR_HALF_LENGTH),
                           (-LIGHTBAR_HALF_SPAN, -LIGHTBAR_HALF_LENGTH), (LIGHTBAR_HALF_SPAN, -LIGHTBAR_HALF_LENGTH)):
            point = [center[axis] + side * tangent[axis] + lift * up[axis] - origin[axis] for axis in range(3)]
            forward, left, top = (dot(point, axis) for axis in camera['basis'])
            if forward <= .01:
                break
            pixel_x = camera["width"] / 2 - camera["focal"] * left / forward
            pixel_y = camera["height"] / 2 - camera["focal"] * top / forward
            if not (0 <= pixel_x < camera["width"] and 0 <= pixel_y < camera["height"]):
                break
            corners.append([round(pixel_x, 3), round(pixel_y, 3)])
        if len(corners) == 4:
            detected.append({"id": plate["id"], "corners": corners})
    return detected


def plate_hit(start, end, plates):
    """Return the id of the first plate whose strike face the segment crosses from the front."""
    best = None
    for plate in plates:
        center, normal = plate['center'], plate['normal']
        before = dot(normal, [start[axis] - center[axis] for axis in range(3)])
        after = dot(normal, [end[axis] - center[axis] for axis in range(3)])
        if before <= 0 or after > 0:
            continue
        fraction = before / (before - after)
        point = [start[axis] + fraction * (end[axis] - start[axis]) - center[axis] for axis in range(3)]
        if (abs(dot(point, plate['tangent'])) <= PLATE_HALF_WIDTH
                and abs(dot(point, plate['up'])) <= PLATE_HALF_HEIGHT and (best is None or fraction < best[0])):
            best = (fraction, plate['id'])
    return None if best is None else best[1]
