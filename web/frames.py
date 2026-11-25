"""把车端 auto_aim::Backend 的诊断 JSON 换成网页帧字段，实车与仿真共用，保证两边曲线含义一致。

lift：车端世界系原点在云台中心；仿真把它抬到场地系（云台离地高度），实车取 0。
"""
import math


def shifted(point, lift):
    return [point[0], point[1], point[2] + lift, *point[3:]]


def backend_fields(debug, lift=0.0):
    command, target = debug['command'], debug['target']
    aim = {'state': debug['state'], 'select_mode': debug['select_mode'], 'mpc': debug['mpc'],
           'control': command['control'], 'shoot': command['shoot'],
           'command_rad': [command['yaw'], command['pitch']] if command['control'] else None,
           'bullet_speed_m_s': debug['bullet_speed'], 'bullet_speed_reported': debug['bullet_speed_reported'],
           'bullet_speed_valid': debug['bullet_speed_valid'],
           'aim_point': shifted(debug['aim_point'], lift) if debug['aim_point'] else None,
           'observed': [shifted([*item['xyz'], item['yaw']], lift) for item in debug['observed']]}
    model = None
    if target:
        x = target['x']
        aim.update(target=target['name'], converged=target['converged'], jumped=target['jumped'],
                   armors=[shifted(item, lift) for item in target['armors']],
                   omega_apparent_rad_s=target['omega_apparent'], threshold_rad_s=target['threshold'],
                   delay_s=target['delay_s'], distance_m=target['distance_m'], tolerance_deg=target['tolerance_deg'],
                   yaw_error_deg=target.get('yaw_error_deg'))
        # EKF 状态 x vx y vy z vz a w r l h → 示意图 [x y z a r l h]
        model = [x[0], x[2], x[4] + lift, x[6], x[8], x[9], x[10]]
    prediction = debug['prediction']
    if prediction:
        prediction = {'x_m': prediction[0], 'y_m': prediction[2], 'z_m': prediction[4] + lift,
                      'vx_m_s': prediction[1], 'vy_m_s': prediction[3], 'spin_rad_s': prediction[7],
                      'planar_m': math.hypot(prediction[0], prediction[2])}
    return {'aim': aim, 'model': model, 'prediction': prediction, 'state': debug['state'],
            'select_mode': debug['select_mode'], 'gimbal_rad': debug['gimbal']}
