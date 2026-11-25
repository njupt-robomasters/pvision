import math
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "web"))
from observation import Telemetry, load_defaults, validate
from sim.world import FlatWorld, camera_model, measurement_from_detections
from sim.session import Simulation


class ObservationSettingsTest(unittest.TestCase):
    def setUp(self):
        self.defaults = load_defaults()

    def test_reject_invalid_units_and_values(self):
        for values in (dict(spin_deg_s=1), {**self.defaults, "spin_rad_s": math.inf},
                       {**self.defaults, "corner_noise_px": -1}, {**self.defaults, "corner_noise_px": False}):
            with self.assertRaises(ValueError):
                validate(values)

    def test_source_settings_last_for_one_session(self):
        first = Simulation(FlatWorld(), self.defaults)
        changed = {**self.defaults, 'corner_noise_px': 3, 'body_length_m': .72, 'team_color': 'blue'}
        try:
            first.update(dict(action='settings', values=changed))
            first.update(dict(action='reset'))
            self.assertEqual(first.snapshot(-1, -1)['settings'], changed)
        finally:
            first.close()
        fresh = Simulation(FlatWorld(), load_defaults())
        try:
            self.assertEqual(fresh.settings, self.defaults)
            self.assertNotEqual(fresh.settings, changed)
        finally:
            fresh.close()

    def test_source_noise_and_visibility(self):
        world = FlatWorld()
        clean = world.observe(self.defaults)
        noisy_settings = {**self.defaults, 'corner_noise_px': 2}
        noisy = world.observe(noisy_settings)
        self.assertEqual(clean[0], noisy[0])
        self.assertEqual([plate['id'] for plate in clean[1]], [plate['id'] for plate in noisy[1]])
        self.assertNotEqual(clean[1][0]['corners'], noisy[1][0]['corners'])
        world.reset()
        self.assertEqual(world.observe(noisy_settings), noisy)
        sim = Simulation(world, self.defaults)
        try:
            for elapsed in (2.96, 3, 3.52, 4):
                sim.elapsed = elapsed
                sim.capture()
                frame = sim.history[-1]
                self.assertTrue(frame['detections'])
                self.assertIsNone(frame['model'])
                self.assertIsNone(frame['prediction'])
        finally:
            sim.close()

    def test_armor_corners_recover_pose_measurement(self):
        world = FlatWorld()
        settings = {**self.defaults, 'camera_hfov_deg': 64.3, 'camera_width_px': 704, 'camera_height_px': 400}
        for pose in ((3.2, 0.0, .46, .2), (5.3, 1.0, .46, 1.1),
                     (8.0, -2.0, .46, -2.4), (2.0, 1.0, .46, 2.9)):
            with self.subTest(pose=pose):
                world.pose = pose
                synthetic_pose, detections = world.observe(settings)[:2]
                estimate = measurement_from_detections(detections, camera_model(settings), settings)
                self.assertIsNotNone(estimate)
                for actual, recovered in zip(synthetic_pose, estimate):
                    self.assertAlmostEqual(recovered, actual, delta=.01)

    def test_installation_settings_drive_synthetic_geometry(self):
        world = FlatWorld()
        world.pose = (5.3, 0.0, .46, .22)
        default_truth, default_detections = world.observe(self.defaults)[:2]
        changed = validate({**self.defaults, 'body_length_m': .76, 'body_width_m': .66,
                            'radius_x_m': .31, 'radius_y_m': .28, 'offset_x_m': .04,
                            'offset_y_m': -.03, 'edge_x_m': .32, 'edge_y_m': .27})
        changed_truth, changed_detections = world.observe(changed)[:2]
        self.assertNotEqual(default_detections, changed_detections)
        self.assertEqual(changed_truth[2], .362)
        self.assertEqual(changed_truth[4:], [
            changed['radius_x_m'], changed['radius_y_m'] - changed['radius_x_m'],
            changed['edge_y_m'] - changed['edge_x_m'], changed['offset_x_m'], changed['offset_y_m'],
            changed['body_length_m'], changed['body_width_m'], changed['edge_x_m'],
        ])
        estimate = measurement_from_detections(changed_detections, camera_model(changed), changed)
        for actual, recovered in zip(changed_truth, estimate):
            self.assertAlmostEqual(actual, recovered, delta=.01)

    def test_rule_template_limits(self):
        for changes in ({'body_length_m': .801}, {'offset_x_m': .051}, {'edge_x_m': 0},
                        {'edge_y_m': .401}, {'edge_y_m': .39, 'edge_x_m': .28}, {'radius_y_m': .3},
                        {'source_hz': 0}, {'imu_sigma_rad': -0.1}, {'team_color': 'green'},
                        {'body_width_m': .801}, {'mount_state': 'folded'}, {'camera_width_px': 640.5},
                        {'camera_height_px': 100}, {'camera_hfov_deg': 180}, {'rig_manual_rad_s': math.pi + .1}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate({**self.defaults, **changes})
        validate({**self.defaults, 'offset_y_m': -.05, 'edge_x_m': .4, 'edge_y_m': .3})
        validate({**self.defaults, 'body_length_m': .8, 'body_width_m': .8, 'radius_x_m': .39})

    def test_rotated_camera_projection_and_inverse(self):
        world = FlatWorld()
        base = camera_model(self.defaults)
        resized = camera_model({**self.defaults, 'camera_width_px': base['width'] * 2, 'camera_height_px': base['height'] * 2})
        self.assertEqual(resized['focal'], base['focal'] * 2)
        for pose in ((.25, .12), (-.20, -.08), (.1, .20)):
            with self.subTest(pose=pose):
                camera = camera_model(self.defaults, pose)
                truth, corners = world.observe(self.defaults, camera=camera)[:2]
                estimate = measurement_from_detections(corners, camera, self.defaults)
                self.assertTrue(corners)
                for actual, recovered in zip(truth, estimate):
                    self.assertAlmostEqual(actual, recovered, delta=.01)
        wide = camera_model({**self.defaults, 'camera_hfov_deg': 90}, (.48, .1))
        narrow = camera_model({**self.defaults, 'camera_hfov_deg': 25}, (.48, .1))
        self.assertTrue(world.observe(self.defaults, camera=wide)[1])
        self.assertFalse(world.observe(self.defaults, camera=narrow)[1])
        self.assertFalse(world.observe(self.defaults, camera=camera_model(self.defaults, (math.pi, 0)))[1])

    def test_high_frequency_pause_and_reset(self):
        self.assertEqual(self.defaults['source_hz'], 249.1)
        self.assertEqual(validate({**self.defaults, 'source_hz': 20.5})['source_hz'], 20.5)
        sim = Simulation(FlatWorld(), validate({**self.defaults, 'source_hz': 1_000_000}))
        try:
            sim.update(dict(action='start'))
            time.sleep(.05)
            sim.update(dict(action='pause'))
            self.assertGreater(sim.frame, 1)
            self.assertGreater(sim.elapsed, .02)
            sim.update(dict(action='reset'))
            self.assertEqual(sim.frame, 0)
        finally:
            sim.close()

    def test_speed_and_history(self):
        settings = validate({**self.defaults, 'manual_m_s': 200, 'spin_rad_s': -500, 'travel_m_s': 1000})
        world = FlatWorld()
        motion = dict(mode='auto', translate=True, rotate=True)
        self.assertEqual(world.advance(motion, settings, .04)[-1], -500)
        self.assertLessEqual(abs(world.pose[1]), settings['travel_m'])

        class Stub:
            def observe(self, measurement, dt):
                self.interval = dt
                return dict(estimate=measurement, prediction=None)

            def close(self):
                pass

        estimator = Stub()
        simulation = Simulation(FlatWorld(), self.defaults, estimator)
        try:
            for index in range(1, 3602):
                simulation.settings = {**settings, 'source_hz': 120 if index > 25 else 25}
                simulation.frame += 1
                simulation.elapsed += simulation.dt
                simulation.capture()
            self.assertEqual(estimator.interval, 1 / 120)
            self.assertGreater(simulation.history[0]['time'], 0)
            self.assertAlmostEqual(simulation.history[-1]['time'] - simulation.history[0]['time'], 30, delta=.04)
        finally:
            simulation.close()

    def test_telemetry_source_and_units(self):
        frame = Telemetry.observation(dict(armor_num=1, spin_rpm=-60, vx=3, vy=4))
        self.assertAlmostEqual(frame["spin_estimate_rad_s"], -math.tau)
        self.assertIsNone(frame["prediction"])
        predicted = Telemetry.observation(dict(armor_num=1, prediction=dict(vx_m_s=1.5, vy_m_s=None)))
        self.assertEqual(predicted["prediction"], {"vx_m_s": 1.5})


if __name__ == "__main__":
    unittest.main()
