import contextlib
import json
import math
import select
import signal
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'web'))
from observation import Telemetry, load_defaults
from sim.rig import VirtualRig


@contextlib.contextmanager
def service(profile, *extra):
    bootstrap = "import sys; from pathlib import Path; import serve; serve.main(Path(sys.argv.pop(1)))"
    proc = subprocess.Popen([sys.executable, '-B', '-c', bootstrap, str(profile), '--port', '0', *extra],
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
            sample = rig.sample(timestamp, {**defaults, 'imu_noise_enabled': True})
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

    def test_restart_and_read_only(self):
        vehicle = ROOT / 'configs' / 'sentry.yaml'
        before = vehicle.read_bytes()
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory) / 'sim.yaml'
            with service(profile) as query:
                values = {**query('settings')['current'], 'rig_delay_s': .18, 'rig_accel_rad_s2': 2,
                          'imu_noise_enabled': True, 'team_color': 'blue', 'camera_width_px': 960,
                          'camera_height_px': 540, 'camera_hfov_deg': 85, 'rig_manual_deg_s': 50}
                query('sim-config', values)
                query('session', {'action': 'settings', 'values': {**values, 'camera_width_px': 320}})
                query('session', {'action': 'reload-settings'})
                self.assertEqual(query('settings')['current'], values)
                frames = query('session')['frames']
                self.assertEqual([frame['camera']['width'] for frame in frames], [704, 960, 320, 960])
                with self.assertRaises(HTTPError) as error:
                    query('sim-config', {**values, 'rig_delay_s': -1})
                self.assertEqual(error.exception.code, 400)
            saved = profile.read_bytes()
            with service(profile) as query:
                self.assertEqual(query('settings')['current'], values)
                frame = query('session')['frames'][0]
                self.assertEqual(frame['team_color'], 'blue')
                self.assertEqual((frame['camera']['width'], frame['camera']['height']), (960, 540))
                self.assertNotEqual(frame['rig']['imu']['q_wxyz'], [1, 0, 0, 0])
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                udp.bind(('127.0.0.1', 0)); port = udp.getsockname()[1]
            with service(profile, '--telemetry-only', '--telemetry-port', str(port)) as query:
                self.assertFalse(query('sources')['simulation'])
                for endpoint, payload in [('sim-config', values), ('session', {'action': 'rig', 'yaw_rad': 0, 'pitch_rad': 0})]:
                    with self.assertRaises(HTTPError) as error:
                        query(endpoint, payload)
                    self.assertEqual(error.exception.code, 503)
            self.assertEqual(saved, profile.read_bytes())
        self.assertEqual(before, vehicle.read_bytes())


if __name__ == '__main__':
    unittest.main()
