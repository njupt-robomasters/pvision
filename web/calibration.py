"""网页标定：棋盘格内参标定与相机—云台手眼标定（替代原 calibration/ 目录下的命令行工具）。

抓拍只留在内存里（角点与当时的四元数），不落盘；标定结果由网页一键写入所选配置文件。
手眼标定沿用原 calibrate_handeye.cpp 的做法：云台在世界系的姿态来自 IMU 四元数，
标定板相对相机来自 PnP，cv2.calibrateHandEye 解出 R/t_camera2gimbal。
"""
import math
import threading

import cv2
import numpy as np

CRITERIA = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.01)


def quaternion_matrix(w, x, y, z):
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def validate_values(values):
    """手动填写或求解结果写入内存前的检查：形状、有限值、旋转矩阵正交，免得坏值写进配置。"""
    if not isinstance(values, dict) or not values:
        raise ValueError('没有要写入的标定值')
    unknown = set(values) - {'camera_matrix', 'distort_coeffs', 'R_camera2gimbal', 't_camera2gimbal',
                              'image_width', 'image_height'}
    if unknown:
        raise ValueError(f'未知的标定键：{sorted(unknown)[0]}')
    def numbers(name, length):
        value = values.get(name)
        if value is None:
            return None
        if not isinstance(value, list) or len(value) not in length:
            count = f'{"、".join(map(str, length))}'
            raise ValueError(f'{name} 需要 {count} 个数')
        if any(type(item) not in (int, float) or not math.isfinite(item) for item in value):
            raise ValueError(f'{name} 里须全是有限数字')
        return [float(item) for item in value]
    matrix = numbers('camera_matrix', (9,))
    if matrix is not None and (matrix[0] <= 0 or matrix[4] <= 0 or abs(matrix[8] - 1) > 1e-6):
        raise ValueError('内参矩阵的 fx、fy 须大于 0，末项须为 1')
    if matrix is not None and (matrix[1] != 0 or matrix[3] != 0):
        raise ValueError('内参矩阵的 fx 行首个元素与 fy 行首个元素之外的非对角项须为 0')
    numbers('distort_coeffs', (4, 5))
    rotation = numbers('R_camera2gimbal', (9,))
    if rotation is not None:
        matrix3 = [rotation[0:3], rotation[3:6], rotation[6:9]]
        for index in range(3):
            norm = math.sqrt(sum(matrix3[index][axis] ** 2 for axis in range(3)))
            if abs(norm - 1) > 1e-3:
                raise ValueError(f'旋转矩阵第 {index + 1} 行模长 {norm:.4f}，须为 1')
            for other in range(index + 1, 3):
                product = sum(matrix3[index][axis] * matrix3[other][axis] for axis in range(3))
                if abs(product) > 1e-3:
                    raise ValueError(f'旋转矩阵第 {index + 1} 行与第 {other + 1} 行不正交')
    numbers('t_camera2gimbal', (3,))
    return values


def euler_yxz_deg(matrix):
    """R = Ry(yaw)·Rx(pitch)·Rz(roll)，光学系 x 右 y 下 z 前（与 calibrate_handeye.cpp 的 eulers(R, 1, 0, 2) 同轴序）。"""
    pitch = math.asin(max(-1.0, min(1.0, -matrix[1, 2])))
    yaw = math.atan2(matrix[0, 2], matrix[2, 2])
    roll = math.atan2(matrix[1, 0], matrix[1, 1])
    return [math.degrees(value) for value in (yaw, pitch, roll)]


class Calibration:
    def __init__(self):
        self.lock = threading.Lock()
        self.pattern = {'cols': 8, 'rows': 11, 'square_mm': 30.0}
        self.reset()

    def reset(self):
        self.views = []  # {index, ok, corners, q_wxyz, size, error_px, center}
        self.next_index = 1
        self.intrinsics = None
        self.handeye = None

    def describe(self):
        with self.lock:
            return {'pattern': self.pattern,
                    'views': [{'index': view['index'], 'ok': view['ok'], 'error_px': view.get('error_px'),
                               'center': view.get('center')} for view in self.views],
                    'quality': self.quality(), 'intrinsics': self.intrinsics, 'handeye': self.handeye}

    def quality(self):
        """抓拍质量与覆盖：给每张打重投影误差，页面据此判断样本够不够、覆盖面够不够。
        spread 是板心在画面里的归一化散布，angle_spread 是各张云台姿态（偏航、俯仰）的标准差，单位度。"""
        usable = [view for view in self.views if view['ok']]
        errors = [view['error_px'] for view in usable if view.get('error_px') is not None]
        centers = [view['center'] for view in usable if view.get('center')]
        spread = None
        if len(centers) >= 2:
            mx = sum(point[0] for point in centers) / len(centers)
            my = sum(point[1] for point in centers) / len(centers)
            spread = (sum((point[0] - mx) ** 2 + (point[1] - my) ** 2 for point in centers) / len(centers)) ** 0.5
        angles = [self.view_angles(view['q_wxyz']) for view in usable if view.get('q_wxyz')]
        angle_spread = None
        if len(angles) >= 2:
            my = sum(item[0] for item in angles) / len(angles)
            mp = sum(item[1] for item in angles) / len(angles)
            angle_spread = (sum((item[0] - my) ** 2 + (item[1] - mp) ** 2 for item in angles) / len(angles)) ** 0.5
        return {'total': len(self.views), 'usable': len(usable), 'failed': len(self.views) - len(usable),
                'mean_px': sum(errors) / len(errors) if errors else None,
                'worst_px': max(errors) if errors else None, 'spread': spread,
                'angle_spread': angle_spread}

    @staticmethod
    def view_angles(q_wxyz):
        """四元数 → 云台偏航、俯仰（度），用来看抓拍时云台转开的角度够不够。"""
        w, x, y, z = q_wxyz
        yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
        pitch = math.asin(max(-1.0, min(1.0, 2 * (w * y - z * x))))
        return math.degrees(yaw), math.degrees(pitch)

    def set_pattern(self, values):
        if (not isinstance(values, dict) or values.keys() != {'cols', 'rows', 'square_mm'}
                or not all(type(values[key]) is int and 2 <= values[key] <= 40 for key in ('cols', 'rows'))
                or type(values['square_mm']) not in (int, float) or not 1 <= values['square_mm'] <= 500):
            raise ValueError('棋盘格须为 2~40 的内角点列数、行数和 1~500 mm 的方格边长')
        with self.lock:
            if values != self.pattern:
                self.pattern = dict(values)
                self.reset()

    def object_points(self):
        cols, rows, square = self.pattern['cols'], self.pattern['rows'], self.pattern['square_mm'] / 1000
        grid = np.zeros((rows * cols, 3), np.float32)
        grid[:, :2] = np.mgrid[0:cols, 0:rows].T.reshape(-1, 2) * square
        return grid

    def detect(self, jpeg):
        """在实时画面里找棋盘格，返回归一化角点；页面打开「预览棋盘格」时才轮询这个接口。"""
        image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
        if image is None:
            return {'ok': False}
        with self.lock:
            size = (self.pattern['cols'], self.pattern['rows'])
        ok, corners = cv2.findChessboardCorners(
            image, size, cv2.CALIB_CB_ADAPTIVE_THRESH | cv2.CALIB_CB_NORMALIZE_IMAGE | cv2.CALIB_CB_FAST_CHECK)
        if not ok:
            return {'ok': False}
        return {'ok': True,
                'corners': [[float(x) / image.shape[1], float(y) / image.shape[0]]
                            for x, y in corners.reshape(-1, 2)]}

    def add(self, png, q_wxyz, intrinsics=None):
        """加入一张抓拍；intrinsics 为当前配置的 (camera_matrix, distort_coeffs)，
        有的话立刻用它在图上解 PnP，给出这张的重投影误差，不必等整组解完。"""
        image = cv2.imdecode(np.frombuffer(png, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError('抓拍图像无法解码')
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        with self.lock:
            size = (self.pattern['cols'], self.pattern['rows'])
            ok, corners = cv2.findChessboardCorners(
                gray, size, cv2.CALIB_CB_ADAPTIVE_THRESH | cv2.CALIB_CB_NORMALIZE_IMAGE | cv2.CALIB_CB_FAST_CHECK)
            # 没有棋盘格就不入列表：无效样本只会把内参拉坏
            if not ok:
                raise ValueError('画面里没有检测到棋盘格，未抓拍')
            if ok:
                corners = cv2.cornerSubPix(gray, corners, (5, 5), (-1, -1), CRITERIA)
            index = self.next_index
            self.next_index += 1
            view = {'index': index, 'ok': bool(ok), 'corners': corners if ok else None,
                    'q_wxyz': q_wxyz, 'size': (image.shape[1], image.shape[0])}
            if ok:
                # 板心在画面中的归一化位置，用来判断抓拍覆盖了哪些区域
                view['center'] = [float(np.mean(corners[:, 0, 0])) / image.shape[1],
                                  float(np.mean(corners[:, 0, 1])) / image.shape[0]]
                view['error_px'] = self.project_error(view, intrinsics)
            self.views.append(view)
            preview = image.copy()
            cv2.drawChessboardCorners(preview, size, corners if ok else np.empty((0, 1, 2), np.float32), ok)
            preview = cv2.resize(preview, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)
            # 预览图留在内存里，页面可以随时打开某一查看角点提得准不准
            view['preview'] = cv2.imencode('.jpg', preview, [cv2.IMWRITE_JPEG_QUALITY, 80])[1].tobytes()
            return {'index': index, 'ok': bool(ok)}, view['preview']

    def preview(self, index):
        """取某一涨抓拍的预览 JPEG（半分辨率、画好角点）；没有这张返回 None。"""
        with self.lock:
            for view in self.views:
                if view['index'] == index:
                    return view.get('preview')
        return None

    def project_error(self, view, intrinsics):
        """用给定内参把棋盘格重投影回图上，返回均方根误差（px）；没有内参或 PnP 失败返回 None。"""
        if intrinsics is None:
            return None
        matrix = np.array(intrinsics[0], float).reshape(3, 3)
        distortion = np.array(intrinsics[1], float)
        ok, rvec, tvec = cv2.solvePnP(self.object_points(), view['corners'], matrix, distortion,
                                      flags=cv2.SOLVEPNP_IPPE)
        if not ok:
            return None
        projected, _ = cv2.projectPoints(self.object_points(), rvec, tvec, matrix, distortion)
        delta = projected.reshape(-1, 2) - view['corners'].reshape(-1, 2)
        return float(np.sqrt(np.mean(np.sum(delta ** 2, axis=1))))

    def remove(self, index):
        with self.lock:
            self.views = [view for view in self.views if view['index'] != index]

    def clear(self):
        """清空抓拍与已解结果：页面「清空」用，服务端一起清，刷新页面不会又回来。"""
        with self.lock:
            self.reset()

    def calibrate(self):
        with self.lock:
            views = [view for view in self.views if view['ok']]
            if len(views) < 6:
                raise ValueError(f'有效抓拍 {len(views)} 张，至少需要 6 张（建议 15 张以上，覆盖画面四角和不同倾角）')
            sizes = {view['size'] for view in views}
            if len(sizes) != 1:
                raise ValueError('抓拍分辨率不一致，请清空后重新抓拍')
            size = sizes.pop()
            objects = [self.object_points()] * len(views)
            rms, matrix, distortion, rvecs, tvecs = cv2.calibrateCamera(
                objects, [view['corners'] for view in views], size, None, None)
            for view, rvec, tvec in zip(views, rvecs, tvecs):
                projected, _ = cv2.projectPoints(self.object_points(), rvec, tvec, matrix, distortion)
                view['error_px'] = float(np.sqrt(np.mean(np.sum((projected - view['corners']) ** 2, axis=2))))
            self.intrinsics = {'rms_px': float(rms), 'views': len(views), 'image_size': list(size),
                               'camera_matrix': matrix.flatten().tolist(),
                               'distort_coeffs': distortion.flatten()[:5].tolist()}
            return self.intrinsics

    def solve_handeye(self, camera_matrix, distort_coeffs, r_gimbal2imubody):
        """用给定内参解手眼外参；camera_matrix 等为车端 yaml 格式（行优先列表）。"""
        with self.lock:
            views = [view for view in self.views if view['ok']]
            if len(views) < 3:
                raise ValueError('手眼标定至少需要 3 张有效抓拍，且云台姿态要有明显的偏航和俯仰变化')
            matrix = np.array(camera_matrix, float).reshape(3, 3)
            distortion = np.array(distort_coeffs, float)
            r_g2i = np.array(r_gimbal2imubody, float).reshape(3, 3)
            rotations, translations, rvecs, tvecs = [], [], [], []
            for view in views:
                r_imu = quaternion_matrix(*view['q_wxyz'])
                rotations.append(r_g2i.T @ r_imu @ r_g2i)  # 云台→世界（与 Solver::set_R_gimbal2world 相同）
                translations.append(np.zeros((3, 1)))
                ok, rvec, tvec = cv2.solvePnP(self.object_points(), view['corners'], matrix, distortion,
                                              flags=cv2.SOLVEPNP_IPPE)
                if not ok:
                    raise ValueError(f'第 {view["index"]} 张 PnP 失败')
                rvecs.append(rvec)
                tvecs.append(tvec)
            rotation, translation = cv2.calibrateHandEye(rotations, translations, rvecs, tvecs)
            # 相机相对理想安装（光轴沿云台前向）的偏角，便于人工核对
            ideal = np.array([[0, -1, 0], [0, 0, -1], [1, 0, 0]], float)
            yaw, pitch, roll = euler_yxz_deg(ideal @ rotation)
            self.handeye = {'views': len(views), 'R_camera2gimbal': rotation.flatten().tolist(),
                            't_camera2gimbal': translation.flatten().tolist(),
                            'offset_deg': {'yaw': yaw, 'pitch': pitch, 'roll': roll}}
            return self.handeye
