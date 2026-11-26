"""仿真环境参数：字段、范围、校验，以及快捷台操作的格式检查。

仿真参数与车端参数写在同一个配置文件里，实车与仿真两份配置都带这一段。
网页改的是会话内存，页头「保存到文件」写回当前所选文件；实车不读这一段。
"""
import math
from pathlib import Path

import yaml

# 名称: (下限, 上限)；None 表示不限
RIG_FIELDS = {'rig_delay_s': (0, 5), 'rig_accel_rad_s2': (0.01, 2000), 'rig_yaw_hz': (0.2, 30),
              'rig_yaw_damping': (0.1, 2), 'rig_pitch_hz': (0.2, 30), 'rig_pitch_damping': (0.1, 2)}
FIELDS = {
    # 快捷台：目标车驾驶、虚拟云台手动转速与拨弹频率
    'manual_m_s': (0, None), 'manual_rad_s': (0, None), 'travel_m_s': (0, None), 'travel_m': (0, 2.2),
    'spin_rad_s': (None, None), 'rig_manual_rad_s': (0, math.pi),
    'fire_rate_hz': (0.1, 50),
    # 仿真设置页
    'source_hz': (1, None), 'corner_noise_px': (0, 20),
    'camera_width_px': (160, 3840), 'camera_height_px': (120, 2160), 'camera_hfov_deg': (15, 150),
    'camera_x_m': (-0.5, 0.5), 'camera_y_m': (-0.5, 0.5), 'camera_z_m': (-0.5, 0.5),
    'camera_yaw_deg': (-30, 30), 'camera_pitch_deg': (-30, 30), 'camera_roll_deg': (-30, 30),
    'imu_sigma_rad': (0, 0.5), **RIG_FIELDS,
    'muzzle_speed_m_s': (0, 40), 'bullet_speed_sigma_m_s': (0, 5), 'shot_spread_deg': (0, 5),
    'muzzle_yaw_bias_deg': (-5, 5), 'muzzle_pitch_bias_deg': (-5, 5),
    'muzzle_x_m': (-0.3, 0.3), 'muzzle_y_m': (-0.3, 0.3), 'muzzle_z_m': (-0.3, 0.3),
    'bullet_mass_g': (0.1, 100), 'bullet_diameter_mm': (1, 50), 'drag_coefficient': (0, 2),
    'air_density_kg_m3': (0, 2),
    'body_length_m': (0, .8), 'body_width_m': (0, .8), 'radius_x_m': (0, .4), 'radius_y_m': (0, .4),
    'offset_y_m': (-.05, .05), 'offset_x_m': (-.05, .05), 'edge_x_m': (0, .4), 'edge_y_m': (0, .4),
}
FLAGS = ()
# 仿真参数的全部键：出现在配置文件里即视为仿真源可用的文件
SIM_KEYS = FIELDS.keys() | set(FLAGS) | {'team_color'}
CAMERA_FIELDS = ('camera_width_px', 'camera_height_px', 'camera_hfov_deg', 'camera_x_m', 'camera_y_m', 'camera_z_m',
                 'camera_yaw_deg', 'camera_pitch_deg', 'camera_roll_deg')


def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate(parameters):
    if not isinstance(parameters, dict) or parameters.keys() != FIELDS.keys() | set(FLAGS) | {'team_color'}:
        raise ValueError('仿真参数字段有误')
    for name, (minimum, maximum) in FIELDS.items():
        value = parameters[name]
        if not finite_number(value) or (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
            raise ValueError(f'{name} 超出允许范围')
    for name in FLAGS:
        if type(parameters[name]) is not bool:
            raise ValueError(f'{name} 须为开或关')
    if parameters['team_color'] not in ('red', 'blue'):
        raise ValueError('仿真车颜色须为红或蓝')
    for name in ('camera_width_px', 'camera_height_px'):
        if int(parameters[name]) != parameters[name]:
            raise ValueError(f'{name} 须为整数')
    parameters = {**parameters, 'camera_width_px': int(parameters['camera_width_px']),
                  'camera_height_px': int(parameters['camera_height_px'])}
    for radius, offset, size in [('radius_x_m', 'offset_x_m', 'body_length_m'), ('radius_y_m', 'offset_y_m', 'body_width_m')]:
        if not 0 < parameters[radius] < parameters[size] / 2 or abs(parameters[offset]) >= parameters[size] / 2:
            raise ValueError('模块中心须在车体轮廓内，半径须大于零')
    if min(parameters['edge_x_m'], parameters['edge_y_m']) <= 0:
        raise ValueError('装甲下边缘须高于地面（S125）')
    if abs(parameters['edge_x_m'] - parameters['edge_y_m']) > .1 + 1e-12:
        raise ValueError('两组装甲下边缘高度差不能超过 0.10 m（S124）')
    return parameters


def read_settings(path):
    """从合并后的配置文件里取出仿真参数；缺键说明该文件不是仿真源用的配置。"""
    values = yaml.safe_load(Path(path).read_text(encoding='utf-8')) or {}
    missing = SIM_KEYS - values.keys()
    if missing:
        raise ValueError(f'{Path(path).name} 缺少仿真参数 {sorted(missing)[0]}，仿真源请选含仿真参数的文件')
    return validate({key: values[key] for key in SIM_KEYS})


def drive_command(command):
    """快捷台与仿真设置页的操作格式检查；数值由 Simulation 结合当前设置再校验。"""
    if not isinstance(command, dict) or not isinstance(command.get('action'), str):
        raise ValueError('操作格式有误')
    action = command['action']
    keys = command.keys()
    if action in ('start', 'pause', 'reset', 'clear-shots') and keys == {'action'}:
        return command
    if action == 'drive' and keys == {'action', 'axes'}:
        axes = command['axes']
        if isinstance(axes, list) and len(axes) == 3 and all(finite_number(value) and -1 <= value <= 1 for value in axes):
            return command
    if action == 'mode' and keys == {'action', 'mode', 'translate', 'rotate'}:
        if command['mode'] in ('manual', 'auto') and all(type(command[name]) is bool for name in ('translate', 'rotate')):
            return command
    if action == 'patch-settings' and keys == {'action', 'values'}:
        if isinstance(command['values'], dict) and command['values']:
            return command
    if action == 'rig' and {'action'} < keys <= {'action', 'yaw_rad', 'pitch_rad'}:
        if all(finite_number(command[key]) and abs(command[key]) <= limit for key, limit in
               [('yaw_rad', math.pi), ('pitch_rad', math.pi / 2)] if key in command):
            return command
    if action in ('rig-mode', 'approve-fire') and keys == {'action', 'enabled'} and type(command['enabled']) is bool:
        return command
    if action == 'rig-drive' and keys == {'action', 'axes'}:
        axes = command['axes']
        if isinstance(axes, list) and len(axes) == 2 and all(finite_number(value) and abs(value) <= 1 for value in axes):
            return command
    if action == 'gimbal-test':
        return gimbal_test(command)
    raise ValueError('操作或参数超出范围')


def gimbal_test(command):
    """云台响应测试参数，实车与仿真同一格式：阶跃在 0.5 s 时跳变，正弦从 0 s 开始。"""
    if command.get('mode') == 'off' and command.keys() == {'action', 'mode'}:
        return command
    if (command.keys() != {'action', 'mode', 'axis', 'amplitude_deg', 'frequency_hz', 'duration_s'}
            or command['mode'] not in ('step', 'sine', 'sweep') or command['axis'] not in ('yaw', 'pitch')):
        raise ValueError('云台测试需要 mode（step/sine/sweep）、axis（yaw/pitch）、amplitude_deg、frequency_hz、duration_s')
    for key, low, high in (('amplitude_deg', -30, 30), ('frequency_hz', 0.05, 20), ('duration_s', 0.5, 30)):
        if not finite_number(command[key]) or not low <= command[key] <= high:
            raise ValueError(f'{key} 须在 {low} 至 {high} 之间')
    return command
