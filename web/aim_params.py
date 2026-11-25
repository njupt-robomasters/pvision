"""车端自瞄参数：字段、范围以及与 configs/sentry.yaml 格式的互转。

键名、单位与车端 yaml 一致（角度 deg、时间 s、角速度 rad/s），由 tasks/auto_aim 下各类的构造函数读取。
pitch_offset 在车端可写成标量或 near/far 两点（aimer.cpp:46），网页统一展开为四个字段。
"""
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SENTRY = ROOT / 'configs' / 'sentry.yaml'

# 名称: (下限, 上限, 类型)
AIM_FIELDS = {
    'min_detect_count': (1, 100, 'int'),
    'max_temp_lost_count': (0, 1000, 'int'),
    'outpost_max_temp_lost_count': (0, 1000, 'int'),
    'min_spin_speed': (0, 30, 'float'),
    'comming_angle': (0, 180, 'float'),
    'leaving_angle': (0, 180, 'float'),
    'yaw_offset': (-10, 10, 'float'),
    'pitch_offset_near_m': (0, 20, 'float'),
    'pitch_offset_near_deg': (-10, 10, 'float'),
    'pitch_offset_far_m': (0, 20, 'float'),
    'pitch_offset_far_deg': (-10, 10, 'float'),
    'apparent_speed_threshold': (0, 50, 'float'),
    'high_speed_delay_time': (0, 0.5, 'float'),
    'low_speed_delay_time': (0, 0.5, 'float'),
    'auto_fire': (None, None, 'bool'),
    'first_tolerance': (0, 30, 'float'),
    'second_tolerance': (0, 30, 'float'),
    'judge_distance': (0, 20, 'float'),
    'bullet_speed_default': (1, 40, 'float'),
}
# Tracker 只在构造时读参数且持有跟踪状态，这三项变化时需要重建跟踪器
TRACKER_FIELDS = ('min_detect_count', 'max_temp_lost_count', 'outpost_max_temp_lost_count')
PITCH_FIELDS = ('pitch_offset_near_m', 'pitch_offset_near_deg', 'pitch_offset_far_m', 'pitch_offset_far_deg')
YAML_KEYS = [name for name in AIM_FIELDS if name not in PITCH_FIELDS] + ['pitch_offset']


def validate_aim(values):
    if not isinstance(values, dict) or values.keys() != AIM_FIELDS.keys():
        raise ValueError('自瞄参数字段有误')
    result = {}
    for name, (minimum, maximum, kind) in AIM_FIELDS.items():
        value = values[name]
        if kind == 'bool':
            if type(value) is not bool:
                raise ValueError(f'{name} 须为 true 或 false')
            result[name] = value
            continue
        if type(value) not in (int, float) or not math.isfinite(value) or not minimum <= value <= maximum:
            raise ValueError(f'{name} 须在 {minimum} 至 {maximum} 之间')
        if kind == 'int':
            if int(value) != value:
                raise ValueError(f'{name} 须为整数')
            value = int(value)
        result[name] = value
    if result['pitch_offset_near_m'] >= result['pitch_offset_far_m']:
        raise ValueError('pitch_offset 近点距离须小于远点距离')
    return result


def aim_from_yaml(values, source):
    """从车端格式的 yaml 映射中取自瞄参数；其他键忽略。"""
    missing = [key for key in YAML_KEYS if key not in values]
    if missing:
        raise ValueError(f'{source} 缺少自瞄参数：{", ".join(missing)}')
    result = {name: values[name] for name in AIM_FIELDS if name not in PITCH_FIELDS}
    pitch = values['pitch_offset']
    if isinstance(pitch, dict):
        try:
            near, far = pitch['near'], pitch['far']
            result.update(pitch_offset_near_m=near['distance'], pitch_offset_near_deg=near['offset'],
                          pitch_offset_far_m=far['distance'], pitch_offset_far_deg=far['offset'])
        except (KeyError, TypeError):
            raise ValueError(f'{source} 的 pitch_offset 须含 near/far 的 distance 与 offset') from None
    else:
        # 标量与车端行为相同：任意距离补偿一致
        result.update(pitch_offset_near_m=0, pitch_offset_near_deg=pitch,
                      pitch_offset_far_m=1, pitch_offset_far_deg=pitch)
    try:
        return validate_aim(result)
    except ValueError as error:
        raise ValueError(f'{source}：{error}') from None


def aim_to_yaml(values):
    """展开字段写回车端格式；两点补偿相同时写成标量。"""
    result = {}
    for key in YAML_KEYS:
        if key != 'pitch_offset':
            result[key] = values[key]
        elif values['pitch_offset_near_deg'] == values['pitch_offset_far_deg']:
            result[key] = values['pitch_offset_near_deg']
        else:
            result[key] = {'near': {'distance': values['pitch_offset_near_m'], 'offset': values['pitch_offset_near_deg']},
                           'far': {'distance': values['pitch_offset_far_m'], 'offset': values['pitch_offset_far_deg']}}
    return result
