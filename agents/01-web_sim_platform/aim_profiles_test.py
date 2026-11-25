import json
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError

import yaml

from rig_profile_test import service
from observation import SIM_PROFILE  # noqa: E402  rig_profile_test 已把 web/ 加入 sys.path


def sample_response(query):
    def session(action, **values):
        return query('session', {'action': action, **values})

    session('pause')
    session('rig-mode', follow=True)
    session('reset')
    session('start')
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            frames = query('session')['frames']
            if frames[-1]['time'] >= .16:
                return next(frame for frame in frames if frame['time'] >= .16)
            time.sleep(.02)
        raise TimeoutError('等待虚拟云台反馈超时')
    finally:
        session('pause')


class SimAimProfileTest(unittest.TestCase):
    def test_apply_save_reload_import_and_restart(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = directory / 'sim_aim.yaml'
        shutil.copyfile(SIM_PROFILE, path)
        args = ('--aim-profile', str(path))
        with service(*args) as query:
            def edit(action, **fields):
                return query('profile/aim', {'action': action, **fields})

            profile = query('profile/aim')
            self.assertEqual(Path(profile['path']), path)
            initial = profile['current']
            # 仓库的仿真参数文件：补偿清零，其余与车端 sentry.yaml 相同
            self.assertEqual((initial['rig_delay_s'], initial['yaw_offset'], initial['pitch_offset_near_deg']), (.08, 0, 0))
            imported = edit('import')['draft']
            self.assertEqual((imported['yaw_offset'], imported['pitch_offset_far_deg']), (-0.7, -1.0))
            self.assertEqual(imported['rig_delay_s'], initial['rig_delay_s'])
            self.assertEqual(query('profile/aim')['current'], initial)

            immediate = {**initial, 'rig_delay_s': 0}
            delayed = {**immediate, 'rig_delay_s': .8}
            self.assertEqual(edit('apply', values=immediate)['current'], immediate)
            before = sample_response(query)
            self.assertEqual(edit('apply', values=delayed)['current'], delayed)
            after = sample_response(query)
            self.assertEqual(before['truth'], after['truth'])
            self.assertNotEqual(before['rig']['pose_rad'], [0, 0])
            self.assertEqual(after['rig']['pose_rad'], [0, 0])
            self.assertNotEqual(after['rig']['setpoint_rad'], [0, 0])
            print(f"相同静止场景：延迟 0 s 的 {before['time']:.3f} s 姿态 {before['rig']['pose_rad']} rad；"
                  f"延迟 0.8 s 的 {after['time']:.3f} s 姿态 {after['rig']['pose_rad']} rad")
            edit('apply', values={**immediate, 'rig_accel_rad_s2': .1})
            limited = sample_response(query)
            self.assertGreater(abs(before['rig']['pose_rad'][1]), 10 * abs(limited['rig']['pose_rad'][1]))

            # 保存保留注释与键顺序；两点俯仰补偿写成车端的 near/far 映射，读回后不变
            split = {**delayed, 'pitch_offset_near_m': 2, 'pitch_offset_near_deg': .5,
                     'pitch_offset_far_m': 6, 'pitch_offset_far_deg': -1.5}
            edit('apply', values=split)
            edit('save')
            text = path.read_text(encoding='utf-8')
            self.assertIn('rig_delay_s: 0.8  # 自瞄指令进入云台模型前的纯延迟，s', text)
            self.assertEqual(text.count('#'), SIM_PROFILE.read_text(encoding='utf-8').count('#'))
            self.assertEqual(list(yaml.safe_load(text)), list(yaml.safe_load(SIM_PROFILE.read_text(encoding='utf-8'))))
            self.assertEqual(yaml.safe_load(text)['pitch_offset'],
                             {'near': {'distance': 2, 'offset': .5}, 'far': {'distance': 6, 'offset': -1.5}})
            self.assertNotIn('pitch_offset_near_deg', text)
            self.assertEqual(edit('reload')['draft'], split)
            # 映射写回标量时整段替换
            edit('apply', values=delayed)
            edit('save')
            self.assertEqual(yaml.safe_load(path.read_text(encoding='utf-8'))['pitch_offset'], 0)
            self.assertEqual(edit('reload')['draft'], delayed)

            saved = path.read_text(encoding='utf-8')
            path.write_text('rig_delay_s: [\n', encoding='utf-8')
            with self.assertRaises(HTTPError) as invalid:
                edit('reload')
            self.assertIn('sim_aim.yaml', json.load(invalid.exception)['error'])
            path.write_text(saved, encoding='utf-8')
            for values in ({**initial, 'rig_delay_s': -1}, {**initial, 'rig_delay_s': True},
                           {**initial, 'rig_accel_rad_s2': 0}, {**initial, 'plotter_port': 9870},
                           {**initial, 'min_detect_count': 1.5}, {**initial, 'auto_fire': 1},
                           {**initial, 'pitch_offset_far_m': 0}, {**initial, 'second_tolerance': -1}):
                with self.assertRaises(HTTPError) as invalid:
                    edit('apply', values=values)
                self.assertEqual(invalid.exception.code, 400)
            for payload in ({'action': 'save', 'file': 'sentry.yaml'}, {'action': 'default'}):
                with self.assertRaises(HTTPError):
                    query('profile/aim', payload)
            self.assertEqual(query('profile/aim')['current'], delayed)
        with service(*args) as query:
            self.assertEqual(query('profile/aim')['current'], delayed)
            self.assertEqual(query('session')['settings']['rig_delay_s'], .8)


if __name__ == '__main__':
    unittest.main()
