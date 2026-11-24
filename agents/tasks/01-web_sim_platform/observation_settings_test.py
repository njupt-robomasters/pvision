import math
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "web"))
from observation import DEFAULTS, Observation, Telemetry, load_settings, validate
from sim.world import FlatWorld
from sim.session import Simulation


class ObservationSettingsTest(unittest.TestCase):
    def setUp(self):
        self.defaults = validate(yaml.safe_load(DEFAULTS.read_text(encoding="utf-8")))

    def test_migrate_and_reload(self):
        old = dict(travel_m=0.4, spin_deg_s=-90, noise_m=0, dropout_s=2)
        for extra in ({}, dict(travel_m_s=2, manual_deg_s=180, manual_m_s=1)):
            with tempfile.TemporaryDirectory() as folder:
                config = Path(folder) / "observation.yaml"
                config.write_text(yaml.safe_dump({**old, **extra}), encoding="utf-8")
                service = Observation(config)
                values = service.settings()["values"]
                self.assertAlmostEqual(values["spin_rad_s"], -math.pi / 2)
                expected = math.radians(extra['manual_deg_s']) if extra else self.defaults['manual_rad_s']
                self.assertAlmostEqual(values["manual_rad_s"], expected)
                values.update(dropout_start_s=0.5, heading_noise_rad=0.2)
                service.save(values)
                self.assertEqual(Observation(config).settings()["values"], values)
                self.assertNotIn("deg_s", config.read_text(encoding="utf-8"))

    def test_reject_invalid_units_and_values(self):
        for values in (dict(spin_deg_s=1), {**self.defaults, "spin_rad_s": math.inf},
                       {**self.defaults, "heading_noise_rad": -1}, {**self.defaults, "dropout_start_s": False}):
            with self.assertRaises(ValueError):
                load_settings(values, self.defaults)

    def test_migrate_si_configuration(self):
        previous = dict(manual_m_s=.8, manual_rad_s=2, travel_m_s=.2, spin_rad_s=-9,
                        travel_m=.35, noise_m=.21, heading_noise_rad=.14, dropout_start_s=2, dropout_s=1)
        migrated = load_settings(previous, self.defaults)
        self.assertEqual(migrated, {**self.defaults, **previous})
        self.assertEqual(load_settings({key: value for key, value in migrated.items() if key != 'mount_state'},
                                       self.defaults), migrated)

    def test_noise_and_dropout(self):
        world = FlatWorld()
        settings = {**self.defaults, "heading_noise_rad": 0, "noise_m": 0, "dropout_start_s": .5, "dropout_s": .25}
        measurement = world.observe(0, settings)[2]
        self.assertEqual(measurement, list(world.pose))
        world.reset()
        noisy = world.observe(0, {**settings, "heading_noise_rad": .2})[2]
        self.assertEqual(noisy[:3], measurement[:3])
        self.assertNotEqual(noisy[3], measurement[3])
        self.assertIsNone(world.observe(.5, settings)[2])
        self.assertIsNotNone(world.observe(.75, settings)[2])

    def test_rule_template_limits(self):
        for changes in ({'body_length_m': .601}, {'offset_x_m': .051}, {'edge_x_m': 0},
                        {'edge_y_m': .401}, {'edge_y_m': .39, 'edge_x_m': .28}, {'radius_y_m': .3},
                        {'source_hz': 0}, {'source_hz': 20.5}, {'team_color': 'green'},
                        {'mount_state': 'extended', 'body_width_m': .801}, {'mount_state': 'unreported'}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate({**self.defaults, **changes})
        validate({**self.defaults, 'offset_y_m': -.05, 'edge_x_m': .4, 'edge_y_m': .3})
        validate({**self.defaults, 'mount_state': 'extended', 'body_length_m': .8, 'radius_x_m': .39})

    def test_speed_and_history(self):
        settings = validate({**self.defaults, 'manual_m_s': 200, 'spin_rad_s': -500, 'travel_m_s': 1000})
        world = FlatWorld()
        motion = dict(mode='auto', translate=True, rotate=True)
        self.assertEqual(world.advance(.04, motion, settings, .04)[-1], -500)
        self.assertLessEqual(abs(world.pose[1]), settings['travel_m'])

        class Stub:
            def observe(self, measurement, dt):
                self.interval = dt
                return dict(estimate=measurement, prediction=None, position_sigma_m=.035, heading_sigma_rad=.05)

            def close(self):
                pass

        estimator = Stub()
        simulation = Simulation(FlatWorld(), estimator, self.defaults)
        try:
            for index in range(1, 3602):
                simulation.settings = {**settings, 'source_hz': 120 if index > 25 else 25}
                simulation.frame += 1
                simulation.elapsed += simulation.dt
                simulation.record(simulation.world.observe(simulation.elapsed, simulation.settings))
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
