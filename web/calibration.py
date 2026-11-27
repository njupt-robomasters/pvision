"""网页标定：棋盘格内参标定与相机—云台手眼标定（替代原 calibration/ 目录下的命令行工具）。

抓拍只留在内存里（角点与当时的四元数），不落盘。抓拍分两批：
内参（相机不动、棋盘格在画面里换姿态）与外参（棋盘格不动、云台带着相机转），各解各的。
手眼标定沿用原 calibrate_handeye.cpp 的做法：云台在世界系的姿态来自 IMU 四元数，
标定板相对相机来自 PnP，cv2.calibrateHandEye 解出 R/t_camera2gimbal。
"""
import math
import threading

import cv2
import numpy as np

CRITERIA = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.01)
# 只开自适应阈值与归一化：FAST_CHECK 在画面偏暗、棋盘格偏小时会直接判没有
DETECT_FLAGS = cv2.CALIB_CB_ADAPTIVE_THRESH | cv2.CALIB_CB_NORMALIZE_IMAGE
GROUPS = ('intrinsics', 'handeye')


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
        self.pattern = {'cols': 8, 'rows': 6, 'square_mm': 30.0}
        self.views = []  # {index, group, corners, q_wxyz, size}
        self.next_index = 1
        self.intrinsics = None  # 最近一次求解结果，换棋盘格规格或清空抓拍都留着对比
        self.handeye = None

    def describe(self):
        with self.lock:
            return {'pattern': self.pattern,
                    'counts': {group: sum(1 for view in self.views if view['group'] == group)
                               for group in GROUPS},
                    'intrinsics': self.intrinsics, 'handeye': self.handeye}

    def set_pattern(self, values):
        """棋盘格规格。变了就清空抓拍：不同内角点数的角点没法混在一起解；已解出的结果留着。"""
        if (not isinstance(values, dict) or values.keys() != {'cols', 'rows', 'square_mm'}
                or not all(type(values[key]) is int and 2 <= values[key] <= 40 for key in ('cols', 'rows'))
                or type(values['square_mm']) not in (int, float) or not 1 <= values['square_mm'] <= 500):
            raise ValueError('棋盘格须为 2~40 的内角点列数、行数和 1~500 mm 的方格边长')
        with self.lock:
            if values == self.pattern:
                return False
            self.pattern = dict(values)
            self.views = []
            return True

    def object_points(self):
        cols, rows, square = self.pattern['cols'], self.pattern['rows'], self.pattern['square_mm'] / 1000
        grid = np.zeros((rows * cols, 3), np.float32)
        grid[:, :2] = np.mgrid[0:cols, 0:rows].T.reshape(-1, 2) * square
        return grid

    def size(self):
        with self.lock:
            return self.pattern['cols'], self.pattern['rows']

    def detect(self, jpeg, cols=None, rows=None):
        """在实时画面里找棋盘格，返回归一化角点；页面打开预览时才轮询这个接口。
        规格由页面传进来：输入框改过、还没抓拍时，服务端存的仍是上一次的规格。"""
        if not (2 <= (cols or 0) <= 40 and 2 <= (rows or 0) <= 40):
            cols, rows = self.size()
        image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
        if image is None:
            return {'ok': False}
        ok, corners = cv2.findChessboardCorners(image, (cols, rows), DETECT_FLAGS)
        if not ok:
            return {'ok': False}
        return {'ok': True,
                'corners': [[float(x) / image.shape[1], float(y) / image.shape[0]]
                            for x, y in corners.reshape(-1, 2)]}

    def add(self, png, q_wxyz, group):
        """加入一张抓拍；没检测到棋盘格就拒收，无效样本只会把标定拉坏。"""
        if group not in GROUPS:
            raise ValueError(f'抓拍用途须为 {"/".join(GROUPS)}')
        image = cv2.imdecode(np.frombuffer(png, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError('抓拍图像无法解码')
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        ok, corners = cv2.findChessboardCorners(gray, self.size(), DETECT_FLAGS)
        if not ok:
            raise ValueError('画面里没有检测到棋盘格，未抓拍')
        corners = cv2.cornerSubPix(gray, corners, (5, 5), (-1, -1), CRITERIA)
        with self.lock:
            index = self.next_index
            self.next_index += 1
            self.views.append({'index': index, 'group': group, 'corners': corners, 'q_wxyz': q_wxyz,
                               'size': (image.shape[1], image.shape[0])})
            count = sum(1 for view in self.views if view['group'] == group)
        return {'index': index, 'count': count}

    def clear(self, group=None):
        """清空抓拍；group 为空时两批一起清。已解出的结果不动，方便解完内参再清空抓外参。"""
        with self.lock:
            if group is None:
                self.views = []
            else:
                self.views = [view for view in self.views if view['group'] != group]

    def calibrate(self):
        with self.lock:
            views = [view for view in self.views if view['group'] == 'intrinsics']
            if len(views) < 6:
                raise ValueError(f'内参抓拍 {len(views)} 张，至少需要 6 张（建议 15 张以上，覆盖画面四角和不同倾角）')
            sizes = {view['size'] for view in views}
            if len(sizes) != 1:
                raise ValueError('抓拍分辨率不一致，请清空后重新抓拍')
            size = sizes.pop()
            objects = [self.object_points()] * len(views)
            rms, matrix, distortion, _, _ = cv2.calibrateCamera(
                objects, [view['corners'] for view in views], size, None, None)
            self.intrinsics = {'rms_px': float(rms), 'views': len(views), 'image_size': list(size),
                               'camera_matrix': matrix.flatten().tolist(),
                               'distort_coeffs': distortion.flatten()[:5].tolist()}
            return self.intrinsics

    def solve_handeye(self, camera_matrix, distort_coeffs, r_gimbal2imubody):
        """用给定内参解手眼外参；camera_matrix 等为车端 yaml 格式（行优先列表）。"""
        with self.lock:
            views = [view for view in self.views if view['group'] == 'handeye']
            if len(views) < 3:
                raise ValueError('外参抓拍不足 3 张；棋盘格贴墙不动，云台带着相机转多个偏航和俯仰角')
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
