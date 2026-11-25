import contextlib
import json
import math
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'web'))
from observation import Telemetry, load_defaults
from sim.rig import VirtualRig


@contextlib.contextmanager
def service(*extra):
    proc = subprocess.Popen([sys.executable, '-B', 'serve.py', '--port', '0', *extra],
                            cwd=ROOT / 'web', stdout=subprocess.PIPE, text=True)
    try:
        if not select.select([proc.stdout], [], [], 5)[0]:
            raise TimeoutError('测试服务未就绪')
        base = proc.stdout.readline().strip().split()[-1]
        def query(endpoint, payload=None):
            data = json.dumps(payload).encode() if payload is not None else None
            req = Request(base + 'api/observation/' + endpoint, data, {'Content-Type': 'application/json'})
            with urlopen(req, timeout=3) as response:
                return json.load(response)
        yield query
    finally:
        if proc.poll() is None:
            proc.send_signal(signal.SIGINT)
        proc.wait(timeout=5)
        proc.stdout.close()


class RigTest(unittest.TestCase):
    def test_manual_camera_partial_angles(self):
        with service() as query:
            query('session', {'action': 'rig', 'yaw_rad': .7, 'pitch_rad': -.2})
            query('session', {'action': 'rig', 'pitch_rad': .3})
            self.assertEqual(query('session')['frames'][-1]['rig']['pose_rad'], [.7, .3])
            query('session', {'action': 'rig', 'yaw_rad': 0})
            self.assertEqual(query('session')['frames'][-1]['rig']['pose_rad'], [0, .3])
            for payload in ({'action': 'rig'}, {'action': 'rig-drive', 'axes': [True, 0]},
                            {'action': 'rig-drive', 'axes': [-1.1, .2]}):
                with self.assertRaises(HTTPError) as invalid:
                    query('session', payload)
                self.assertEqual(invalid.exception.code, 400)

    def test_rotation_replay_has_observation_prior_and_truth(self):
        with tempfile.TemporaryDirectory() as directory, service('--profile-dir', directory) as query:
            query('session', {'action': 'mode', 'mode': 'auto', 'translate': False, 'rotate': True})
            query('session', {'action': 'start'})
            time.sleep(.8)
            query('session', {'action': 'pause'})
            replay = query('session')
            self.assertFalse(replay['rig_follow'])
            samples = replay['frames']
            self.assertGreater(samples[-1]['time'], .4)
            self.assertNotEqual(samples[-1]['truth'][3], samples[0]['truth'][3])
            valid = [frame for frame in samples if frame['detections'] and frame['prediction'] is not None
                     and math.isfinite(frame['prediction']['spin_rad_s'])]
            self.assertTrue(valid)
            print(f'关闭跟随的旋转回放：{len(samples)} 帧，{len(valid)} 帧同时含观测、转速预测和场景真值。')

    def test_physical_response(self):
        def at(limit, delay, time):
            rig = VirtualRig(); rig.command(.5, -.3, delay)
            return rig.sample(time, {**load_defaults(), 'rig_accel_rad_s2': limit})
        self.assertEqual(at(10, .1, .1)['pose_rad'], [0, 0])
        quick = at(10, .1, .15); slow = at(1, .1, .15)
        self.assertEqual(quick['reference_rad'], (.5, -.3))
        self.assertGreater(quick['pose_rad'][0], slow['pose_rad'][0] * 5)
        self.assertLess(quick['pose_rad'][1], slow['pose_rad'][1])
        immediate = at(10, 0, .15)['pose_rad'][0]
        self.assertGreater(immediate, quick['pose_rad'][0])
        print(f"t=0.15 s：延迟 0.10 s 时 10 / 1 rad/s² 的 yaw 分别为 {quick['pose_rad'][0]:.5f} / {slow['pose_rad'][0]:.5f} rad；零延迟 10 rad/s² 为 {immediate:.5f} rad")
        for actual, expected in zip(at(10, .1, 4)['pose_rad'], (.5, -.3)):
            self.assertAlmostEqual(actual, expected, places=4)

    def test_quaternion_and_seed_isolation(self):
        defaults = load_defaults()
        rig, clean = VirtualRig(), VirtualRig()
        for item in (rig, clean):
            item.command(.2, -.3, 0)
        for timestamp in (.01, .05, .5, 1.3):
            self.assertEqual(defaults['imu_sigma_rad'], 0)
            sample = rig.sample(timestamp, {**defaults, 'imu_sigma_rad': .01})
            noiseless = clean.sample(timestamp, defaults)
            self.assertEqual(sample['pose_rad'], noiseless['pose_rad'])
            self.assertEqual(sample['imu']['timestamp_s'], timestamp)
            self.assertAlmostEqual(math.hypot(*sample['imu']['q_wxyz']), 1)
            self.assertNotEqual(sample['imu'], noiseless['imu'])
            scalar, roll, pitch, yaw = noiseless['imu']['q_wxyz']
            self.assertAlmostEqual(math.asin(2 * (scalar * pitch - yaw * roll)), noiseless['pose_rad'][1])
            self.assertAlmostEqual(math.atan2(2 * (scalar * yaw + pitch * roll), 1 - 2 * (pitch**2 + yaw**2)), noiseless['pose_rad'][0])

    def test_telemetry_angles_and_missing_fields(self):
        sample = Telemetry.observation({'imu_yaw': -45, 'imu_pitch': 15})
        self.assertEqual(sample['rig'], {'imu_angles_rad': [math.radians(-45), math.radians(15)]})
        valid = {'timestamp_s': 2, 'q_wxyz': [1, 0, 0, 0]}
        self.assertEqual(Telemetry.observation({'imu': valid})['rig']['imu'], valid)
        self.assertIsNone(Telemetry.observation({'imu': {**valid, 'q_wxyz': [2, 0, 0, 0]}})['rig'])
        command = {'cmd_yaw_deg': 13, 'cmd_pitch_deg': None, 'is_detect': True}
        self.assertEqual(Telemetry.observation(command)['rig'], {'setpoint_rad': [math.radians(13), None]})
        self.assertIsNone(Telemetry.observation({**command, 'is_detect': False})['rig'])

    def test_restart_and_read_only(self):
        vehicle = ROOT / 'configs' / 'sentry.yaml'
        before = vehicle.read_bytes()
        defaults = load_defaults()
        directory = self.enterContext(tempfile.TemporaryDirectory())
        args = ['--profile-dir', directory]
        with service(*args) as query:
            values = {**defaults, 'camera_width_px': 960, 'camera_height_px': 540, 'team_color': 'blue'}
            query('session', {'action': 'settings', 'values': values})
            self.assertEqual(query('settings')['current'], values)
            self.assertEqual([frame['camera']['width'] for frame in query('session')['frames']],
                             [defaults['camera_width_px'], 960])
            for endpoint, payload, expected in [('profile/sim', values, 404), ('session', {'action': 'reload-settings'}, 400)]:
                with self.assertRaises(HTTPError) as error:
                    query(endpoint, payload)
                self.assertEqual(error.exception.code, expected)
        with service(*args) as query:
            self.assertEqual(query('settings')['current'], defaults)
            self.assertNotIn('path', query('settings'))
            with self.assertRaises(HTTPError) as unavailable:
                query('profile/live')
            self.assertEqual(unavailable.exception.code, 503)
            self.assertEqual(list(Path(directory).iterdir()), [])
            frame = query('session')['frames'][0]
            self.assertEqual(frame['camera']['width'], defaults['camera_width_px'])
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.bind(('127.0.0.1', 0)); port = udp.getsockname()[1]
        combined = [*args, '--telemetry-port', str(port)]
        old_files = [Path(directory) / name for name in ('observation_sim.local.yaml', 'observation_workbench.local.yaml')]
        old_contents = 'camera_width_px: 640\nmanual_rad_s: 4.0\n'
        for path in old_files:
            path.write_text(old_contents, encoding='utf-8')
        with service(*combined) as query:
            self.assertEqual(query('settings')['current'], defaults)
            self.assertEqual(query('settings')['origin'], str(ROOT / 'configs' / 'observation_sim.yaml'))
            query('session', {'action': 'patch-settings', 'values': {'source_hz': 120.5}})
            query('session', {'action': 'patch-settings', 'values': {'team_color': 'blue'}})
            with self.assertRaises(HTTPError) as invalid:
                query('session', {'action': 'patch-settings', 'values': {'imu_sigma_rad': -1}})
            self.assertEqual(invalid.exception.code, 400)
            self.assertEqual(query('settings')['current'], {**defaults, 'source_hz': 120.5, 'team_color': 'blue'})
            defaults_live = query('profile/live')['defaults']
            profile = {**defaults_live, 'window_s': 5, 'plotter_host': '127.0.0.1', 'plotter_port': port}
            applied = query('profile/live', {'action': 'apply', 'values': profile})
            self.assertEqual(applied['current'], profile)
            self.assertEqual(applied['saved'], defaults_live)
            path = Path(applied['path'])
            self.assertFalse(path.exists())
            with self.assertRaises(HTTPError) as missing:
                query('profile/live', {'action': 'reload'})
            self.assertEqual(missing.exception.code, 404)
            self.assertEqual(query('profile/live', {'action': 'save'})['saved'], profile)
            with self.assertRaises(HTTPError) as invalid:
                query('profile/live', {'action': 'apply', 'values': values})
            self.assertEqual(invalid.exception.code, 400)
            self.assertEqual(query('profile/live')['current'], profile)
        with service(*combined) as query:
            self.assertEqual(query('settings')['current'], defaults)
            self.assertEqual(query('profile/live')['current'], profile)
            for path in old_files:
                self.assertEqual(path.read_text(encoding='utf-8'), old_contents)
        with service('--telemetry-only', *combined) as query:
            self.assertFalse(query('sources')['simulation'])
            with self.assertRaises(HTTPError) as error:
                query('session', {'action': 'start'})
            self.assertEqual(error.exception.code, 503)
        self.assertEqual(before, vehicle.read_bytes())

    def test_invalid_udp_profile_isolated_from_simulation(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        profile = directory / 'observation_live.local.yaml'
        contents = b'plotter_port: [\n'
        profile.write_bytes(contents)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as trap:
            trap.bind(('127.0.0.1', 0))
            trap.settimeout(.2)
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver:
                receiver.bind(('127.0.0.1', 0))
                port = receiver.getsockname()[1]
            with service('--profile-dir', str(directory), '--telemetry-port', str(port)) as query:
                with self.assertRaises(HTTPError) as invalid:
                    query('profile/live')
                self.assertEqual(invalid.exception.code, 400)
                self.assertIn(profile.name, json.load(invalid.exception)['error'])
                values = {'source_hz': 120}
                query('session', {'action': 'patch-settings', 'values': values})
                with self.assertRaises(HTTPError) as rejected:
                    query('session', {'action': 'patch-settings', 'values': {'plotter_port': trap.getsockname()[1]}})
                self.assertEqual(rejected.exception.code, 400)
                self.assertEqual(query('session')['frames'][-1]['source_hz'], 120)
                self.assertEqual(profile.read_bytes(), contents)
                self.assertEqual(query('telemetry')['frames'], [])
                with self.assertRaises(TimeoutError):
                    trap.recvfrom(65535)

    def test_live_profile_validation_and_migration(self):
        from observation_profiles import LiveProfile
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (directory / 'observation_live.local.yaml').write_text('window_s: 15\n', encoding='utf-8')
        live = LiveProfile(directory)
        loaded = live.describe()
        expected = {**live.defaults, 'window_s': 15}
        self.assertEqual(loaded['saved'], expected)
        for fields in ({'plotter_host': 'localhost'}, {'plotter_host': 0}, {'plotter_port': 65536},
                       {'plotter_port': True}, {'mode': 0}, {'select_mode': 'spin'}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                live.update({'action': 'apply', 'values': {**expected, **fields}})
        self.assertEqual(live.saved, expected)
        live.update({'action': 'apply', 'values': live.defaults})
        live.update({'action': 'save'})
        self.assertEqual(LiveProfile(directory).describe()['saved'], live.defaults)

    def test_live_profile_reload_reads_disk_without_applying(self):
        from observation_profiles import LiveProfile
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        live = LiveProfile(directory)
        live.describe()
        live.path.write_text('window_s: 5\nplotter_host: 127.0.0.1\nplotter_port: 19883\n', encoding='utf-8')
        loaded = live.update({'action': 'reload'})
        self.assertEqual(loaded['saved'], {'window_s': 5, 'plotter_host': '127.0.0.1', 'plotter_port': 19883})
        self.assertEqual(loaded['current'], live.defaults)
        for invalid in ('window_s: [', 'window_s: 1\n', 'select_mode: spin\n'):
            live.path.write_text(invalid, encoding='utf-8')
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                live.update({'action': 'reload'})
            self.assertEqual(live.describe(), loaded)


if __name__ == '__main__':
    unittest.main()
