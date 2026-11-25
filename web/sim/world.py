import math
import random


CAMERA_HEIGHT = 0.85
FLAT = {"id": "flat", "bounds": [0, 10, -4, 4], "units": "m", "axes": "forward,left,up"}
START = (5.3, 0.0, 0.272, 0.22)
PLATE_HALF_WIDTH = 0.088
PLATE_HALF_HEIGHT = 0.042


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


def to_world(vector, camera):
    return tuple(dot(vector, column) for column in zip(*camera['basis']))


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
            turn *= min(settings['manual_turn_rad_s'], settings['manual_rad_s'])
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


def plate_pixels(pose, camera, settings):
    pos_x, pos_y, height, yaw = pose
    detected = []
    for plate in range(4):
        angle = yaw + plate * math.pi / 2
        cosine, sine = math.cos(angle), math.sin(angle)
        radius, offset_forward, offset_left, height_delta = plate_geometry(settings, plate)
        center_x = pos_x - radius * cosine + offset_forward * math.cos(yaw) - offset_left * math.sin(yaw)
        center_y = pos_y - radius * sine + offset_forward * math.sin(yaw) + offset_left * math.cos(yaw)
        if cosine * center_x + sine * center_y <= 0:
            continue
        corners = []
        for side, up in ((-PLATE_HALF_WIDTH, PLATE_HALF_HEIGHT), (PLATE_HALF_WIDTH, PLATE_HALF_HEIGHT),
                         (PLATE_HALF_WIDTH, -PLATE_HALF_HEIGHT), (-PLATE_HALF_WIDTH, -PLATE_HALF_HEIGHT)):
            point = (center_x - side * sine, center_y + side * cosine, height + height_delta + up - camera['z'])
            forward, left, top = (dot(point, axis) for axis in camera['basis'])
            if forward <= .01:
                break
            pixel_x = camera["width"] / 2 - camera["focal"] * left / forward
            pixel_y = camera["height"] / 2 - camera["focal"] * top / forward
            if not (0 <= pixel_x < camera["width"] and 0 <= pixel_y < camera["height"]):
                break
            corners.append([round(pixel_x, 3), round(pixel_y, 3)])
        if len(corners) == 4:
            detected.append({"id": plate, "corners": corners})
    return detected


def measurement_from_detections(detections, camera, settings):
    """Recover a compact pose measurement from the visible plate corners.

    The observer receives only the same corner data that the camera pipeline
    exposes.  The inverse uses the known synthetic plate width and camera
    intrinsics; it intentionally leaves the EKF to smooth pixel noise.
    """
    if not detections:
        return None
    measurements = []
    for detection in detections:
        plate_id = detection['id']
        if type(plate_id) is not int or not 0 <= plate_id < 4 or len(detection['corners']) != 4:
            continue
        image_points = detection['corners']
        local_points = ((-PLATE_HALF_WIDTH, PLATE_HALF_HEIGHT), (PLATE_HALF_WIDTH, PLATE_HALF_HEIGHT),
                        (PLATE_HALF_WIDTH, -PLATE_HALF_HEIGHT), (-PLATE_HALF_WIDTH, -PLATE_HALF_HEIGHT))
        rows = []
        for (side, up), (pixel_x, pixel_y) in zip(local_points, image_points):
            horizontal = (camera['width'] / 2 - pixel_x) / camera['focal']
            vertical = (camera['height'] / 2 - pixel_y) / camera['focal']
            rows.append(([side, up, 1, 0, 0, 0, -horizontal * side, -horizontal * up], horizontal))
            rows.append(([0, 0, 0, side, up, 1, -vertical * side, -vertical * up], vertical))
        homography = _solve_linear(rows)
        if homography is None:
            continue
        side_left, up_left, lateral, side_up, up_up, height, depth_side, depth_up = homography
        scale = (math.hypot(depth_side, side_left, side_up) + math.hypot(depth_up, up_left, up_up)) / 2
        if scale <= 1e-9:
            continue
        side_x, side_y, _ = to_world((depth_side, side_left, side_up), camera)
        plate_yaw = math.atan2(-side_x, side_y)
        plate_x, plate_y, plate_z = to_world((1 / scale, lateral / scale, height / scale), camera)
        robot_heading = math.remainder(plate_yaw - plate_id * math.pi / 2, math.tau)
        robot_radius, offset_forward, offset_left, height_delta = plate_geometry(settings, plate_id)
        center_x = (plate_x + robot_radius * math.cos(plate_yaw) - offset_forward * math.cos(robot_heading)
                    + offset_left * math.sin(robot_heading))
        center_y_world = (plate_y + robot_radius * math.sin(plate_yaw) - offset_forward * math.sin(robot_heading)
                          - offset_left * math.cos(robot_heading))
        center_height = camera['z'] + plate_z - height_delta
        measurements.append((center_x, center_y_world, center_height, robot_heading))
    if not measurements:
        return None
    reference_heading = measurements[0][3]
    aligned = [(x, y, z, reference_heading + math.remainder(heading - reference_heading, math.tau))
               for x, y, z, heading in measurements]
    return [sum(item[axis] for item in aligned) / len(aligned) for axis in range(4)]


def _solve_linear(rows):
    matrix = [list(coefficients) + [value] for coefficients, value in rows]
    for column in range(len(matrix)):
        pivot = max(range(column, len(matrix)), key=lambda row: abs(matrix[row][column]))
        if abs(matrix[pivot][column]) <= 1e-12:
            return None
        matrix[column], matrix[pivot] = matrix[pivot], matrix[column]
        divisor = matrix[column][column]
        matrix[column] = [value / divisor for value in matrix[column]]
        for row in range(len(matrix)):
            if row == column:
                continue
            factor = matrix[row][column]
            matrix[row] = [value - factor * pivot_value
                           for value, pivot_value in zip(matrix[row], matrix[column])]
    return [row[-1] for row in matrix]
