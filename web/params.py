"""车端配置（configs/*.yaml）中网页可编辑的参数：分组、范围、说明，以及与 yaml 的互转。

键名、单位与车端 yaml 一致（角度 deg、时间 s、角速度 rad/s），由 tasks/auto_aim、io 下各类的构造函数读取。
pitch_offset 在车端可写成标量或 near/far 两点（aimer.cpp），网页展开为四个字段。
网页只改这里列出的键，其余键（标定、相机型号等）原样保留。
"""
import math

# 字段：(键, 标签, 单位, 种类, 下限, 上限, 说明)；种类 int / float / bool / choice:<a|b> / text
BACKEND_GROUPS = [
    ('tracker', '跟踪器', 'tracker.cpp', [
        ('min_detect_count', '确认帧数', '帧', 'int', 1, 100, '连续识别到同一目标多少帧后从 detecting 进入 tracking'),
        ('max_temp_lost_count', '暂失保留', '帧', 'int', 0, 1000, 'tracking 中丢失后继续预测的帧数，超过后回到 lost'),
        ('outpost_max_temp_lost_count', '前哨站暂失保留', '帧', 'int', 0, 1000, '目标为前哨站时的暂失保留帧数'),
    ]),
    ('select', '选板', 'aimer.cpp', [
        ('min_spin_speed', '小陀螺判定', 'rad/s', 'float', 0, 30, '|ω| 不超过此值按平动选板，超过按来板/离板角选板'),
        ('comming_angle', '来板角', '°', 'float', 0, 180, '小陀螺时，装甲板偏离「车心—云台」连线不超过此角才可选'),
        ('leaving_angle', '离板角', '°', 'float', 0, 180, '沿转向越过连线此角度后放弃当前板'),
    ]),
    ('offset', '瞄准补偿（两点标定）', 'aimer.cpp', [
        ('yaw_offset_near_m', '偏航近点距离', 'm', 'float', 0, 20, '偏航补偿按目标水平距离在近、远两点间线性插值，范围外取端点'),
        ('yaw_offset_near_deg', '偏航近点补偿', '°', 'float', -10, 10, '加到指令偏航，左正'),
        ('yaw_offset_far_m', '偏航远点距离', 'm', 'float', 0, 20, '须大于偏航近点距离'),
        ('yaw_offset_far_deg', '偏航远点补偿', '°', 'float', -10, 10, '加到指令偏航，左正'),
        ('pitch_offset_near_m', '俯仰近点距离', 'm', 'float', 0, 20, '俯仰补偿按目标水平距离在近、远两点间线性插值，范围外取端点'),
        ('pitch_offset_near_deg', '俯仰近点补偿', '°', 'float', -10, 10, '正值抬高枪口'),
        ('pitch_offset_far_m', '俯仰远点距离', 'm', 'float', 0, 20, '须大于俯仰近点距离'),
        ('pitch_offset_far_deg', '俯仰远点补偿', '°', 'float', -10, 10, '正值抬高枪口'),
    ]),
    ('delay', '延迟补偿', 'aimer.cpp', [
        ('apparent_speed_threshold', '高速判定', 'rad/s', 'float', 0, 50, '视在角速度 = 车心方位角速度 + |自旋|，超过即用高速延迟'),
        ('high_speed_delay_time', '高速延迟', 's', 'float', 0, 0.5, '目标预测外推的额外时间（另含弹丸飞行时间）'),
        ('low_speed_delay_time', '低速延迟', 's', 'float', 0, 0.5, '视在角速度不超过阈值时的外推时间'),
    ]),
    ('shooter', '开火判定', 'shooter.cpp', [
        ('first_tolerance', '近距离容差', '°', 'float', 0, 30, '目标水平距离不超过分界时的容差'),
        ('second_tolerance', '远距离容差', '°', 'float', 0, 30, '目标水平距离超过分界时的容差'),
        ('judge_distance', '远近分界', 'm', 'float', 0, 20, '按 EKF 车心水平距离选择容差'),
    ]),
    ('mpc', 'MPC 规划', 'planner.cpp', [
        ('use_mpc', '启用 MPC', '', 'bool', None, None, '开启后由 MPC 规划云台轨迹和开火，替代 Aimer + Shooter'),
        ('fire_thresh', '开火阈值', 'rad', 'float', 0, 0.1, '预测跟踪误差小于此值开火'),
        ('max_yaw_acc', '偏航最大角加速度', 'rad/s²', 'float', 1, 500, ''),
        ('max_pitch_acc', '俯仰最大角加速度', 'rad/s²', 'float', 1, 500, ''),
    ]),
]

FRONTEND_GROUPS = [
    ('camera', '相机', 'hikrobot.cpp', [
        ('exposure_ms', '曝光', 'ms', 'float', 0.05, 50, '应用时重开相机，约 1 s 无画面'),
        ('gain', '增益', 'dB', 'float', 0, 24, ''),
        ('use_roi', '启用 ROI 裁剪', '', 'bool', None, None, '勾选后才在 ROI 内识别，下面的裁剪参数才对识别生效'),
        ('roi_x', 'ROI 左边缘', 'px', 'int', 0, 4000, ''),
        ('roi_y', 'ROI 上边缘', 'px', 'int', 0, 4000, ''),
        ('roi_width', 'ROI 宽', 'px', 'int', -1, 4000, '-1 表示到图像右边缘'),
        ('roi_height', 'ROI 高', 'px', 'int', -1, 4000, '-1 表示到图像下边缘'),
    ]),
    ('detector', '识别网络', 'yolo.cpp', [
        ('use_traditional', '传统灯条修正角点', '', 'bool', None, None, '用二值化灯条二次修正网络角点，仅不裁切 ROI 时生效'),
        ('model_confidence', '置信度下限', '', 'float', 0.05, 0.99, 'V5 为目标置信度，V8 为最大类别分'),
        ('threshold', '灯条二值化阈值', '', 'int', 0, 255, '传统修正的灰度阈值'),
    ]),
]

SYSTEM_GROUPS = [
    ('model', '识别模型', 'yolo.cpp', [
        ('model_path', '模型文件', '', 'choice', None, None, 'assets/ 下的 OpenVINO 模型，V5/V8 按输出形状自动识别'),
        ('device', '推理设备', '', 'choice:AUTO|GPU|CPU', None, None, 'AUTO：有 GPU 用 GPU，否则 CPU'),
    ]),
]

# 下位机通信：串口链路与下位机上报的弹速区间
LINK_GROUPS = [
    ('serial', '下位机串口', 'minipc_io.cpp', [
        ('com_port', '串口设备', '', 'text', None, None, '默认 /dev/c_board（udev 软链）；保存后重启自瞄服务生效'),
    ]),
    ('bullet', '弹速', 'backend.cpp', [
        ('bullet_speed_min', '有效下限', 'm/s', 'float', 1, 40, '上报弹速低于此值视为无效'),
        ('bullet_speed_max', '有效上限', 'm/s', 'float', 1, 40, '上报弹速高于此值视为无效；2027 规则 17 mm 初速上限 25 m/s'),
        ('bullet_speed_default', '备用弹速', 'm/s', 'float', 1, 40, '上报弹速无效时使用，须在有效区间内'),
    ]),
]

YAW_FIELDS = ('yaw_offset_near_m', 'yaw_offset_near_deg', 'yaw_offset_far_m', 'yaw_offset_far_deg')
PITCH_FIELDS = ('pitch_offset_near_m', 'pitch_offset_near_deg', 'pitch_offset_far_m', 'pitch_offset_far_deg')
TWO_POINT_FIELDS = YAW_FIELDS + PITCH_FIELDS
ROI_FIELDS = ('roi_x', 'roi_y', 'roi_width', 'roi_height')
# Tracker 只在构造时读参数且持有跟踪状态，这几项变化时需要重建跟踪器
TRACKER_FIELDS = ('min_detect_count', 'max_temp_lost_count', 'outpost_max_temp_lost_count')
CAMERA_FIELDS = ('exposure_ms', 'gain')


def fields_of(groups):
    return {item[0]: item for _, _, _, items in groups for item in items}


def schema(groups, choices=None):
    """给网页的分组描述。"""
    result = []
    for key, title, origin, items in groups:
        fields = []
        for name, label, unit, kind, minimum, maximum, hint in items:
            field = dict(name=name, label=label, unit=unit, kind=kind.split(':')[0], min=minimum, max=maximum, hint=hint)
            if kind.startswith('choice'):
                field['options'] = kind.split(':', 1)[1].split('|') if ':' in kind else (choices or {}).get(name, [])
            fields.append(field)
        result.append(dict(id=key, title=title, origin=origin, fields=fields))
    return result


def validate(values, groups, choices=None):
    fields = fields_of(groups)
    if not isinstance(values, dict) or values.keys() != fields.keys():
        raise ValueError('参数字段有误')
    result = {}
    for name, (_, label, _, kind, minimum, maximum, _) in fields.items():
        value = values[name]
        if kind == 'bool':
            if type(value) is not bool:
                raise ValueError(f'{label} 须为开或关')
        elif kind == 'text':
            if not isinstance(value, str) or not value.strip() or len(value) > 200:
                raise ValueError(f'{label} 不能为空')
            value = value.strip()
        elif kind.startswith('choice'):
            options = kind.split(':', 1)[1].split('|') if ':' in kind else (choices or {}).get(name, [])
            if value not in options:
                raise ValueError(f'{label} 须为 {"、".join(options)} 之一')
        else:
            if type(value) not in (int, float) or not math.isfinite(value) or not minimum <= value <= maximum:
                raise ValueError(f'{label} 须在 {minimum} 至 {maximum} 之间')
            if kind == 'int':
                if int(value) != value:
                    raise ValueError(f'{label} 须为整数')
                value = int(value)
        result[name] = value
    for axis, label in (('yaw', '偏航'), ('pitch', '俯仰')):
        near, far = f'{axis}_offset_near_m', f'{axis}_offset_far_m'
        if near in result and result[near] >= result[far]:
            raise ValueError(f'{label}补偿近点距离须小于远点距离')
    if 'bullet_speed_min' in result:
        if not result['bullet_speed_min'] < result['bullet_speed_max']:
            raise ValueError('弹速有效下限须小于上限')
        if not result['bullet_speed_min'] <= result['bullet_speed_default'] <= result['bullet_speed_max']:
            raise ValueError('备用弹速须在有效区间内')
    return result


def from_yaml(config, groups, source):
    """从车端 yaml 映射中取出分组内的字段。"""
    names = fields_of(groups)
    result = {}
    for name in names:
        if name in TWO_POINT_FIELDS or name in ROI_FIELDS:
            continue
        if name not in config:
            raise ValueError(f'{source} 缺少 {name}')
        result[name] = config[name]
    for axis in ('yaw', 'pitch'):
        if f'{axis}_offset_near_m' not in names:
            continue
        offset = config.get(f'{axis}_offset')
        if isinstance(offset, dict):
            try:
                result.update({f'{axis}_offset_near_m': offset['near']['distance'],
                               f'{axis}_offset_near_deg': offset['near']['offset'],
                               f'{axis}_offset_far_m': offset['far']['distance'],
                               f'{axis}_offset_far_deg': offset['far']['offset']})
            except (KeyError, TypeError):
                raise ValueError(f'{source} 的 {axis}_offset 须含 near/far 的 distance 与 offset') from None
        elif type(offset) in (int, float):
            # 标量与车端行为相同：任意距离补偿一致
            result.update({f'{axis}_offset_near_m': 0, f'{axis}_offset_near_deg': offset,
                           f'{axis}_offset_far_m': 1, f'{axis}_offset_far_deg': offset})
        else:
            raise ValueError(f'{source} 缺少 {axis}_offset')
    if 'roi_x' in names:
        roi = config.get('roi')
        if not isinstance(roi, dict):
            raise ValueError(f'{source} 缺少 roi')
        result.update({f'roi_{key}': roi.get(key) for key in ('x', 'y', 'width', 'height')})
    return result


def to_yaml(values):
    """展开字段写回车端格式；两点补偿相同时写成标量。"""
    result = {key: value for key, value in values.items() if key not in TWO_POINT_FIELDS and key not in ROI_FIELDS}
    for axis in ('yaw', 'pitch'):
        if f'{axis}_offset_near_deg' in values:
            result[f'{axis}_offset'] = {
                'near': {'distance': values[f'{axis}_offset_near_m'], 'offset': values[f'{axis}_offset_near_deg']},
                'far': {'distance': values[f'{axis}_offset_far_m'], 'offset': values[f'{axis}_offset_far_deg']}}
    if 'roi_x' in values:
        result['roi'] = {key: values[f'roi_{key}'] for key in ('x', 'y', 'width', 'height')}
    return result
