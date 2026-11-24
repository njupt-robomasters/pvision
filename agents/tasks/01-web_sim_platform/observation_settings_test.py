import math
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "web"))
from observation import DEFAULTS, Observation, Telemetry, load_settings, validate
from sim.world import FlatWorld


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
                self.assertAlmostEqual(values["manual_rad_s"], math.radians(extra.get("manual_deg_s", 120)))
                values.update(dropout_start_s=0.5, heading_noise_rad=0.2)
                service.save(values)
                self.assertEqual(Observation(config).settings()["values"], values)
                self.assertNotIn("deg_s", config.read_text(encoding="utf-8"))

    def test_reject_invalid_units_and_values(self):
        for values in (dict(spin_deg_s=1), {**self.defaults, "spin_rad_s": 4},
                       {**self.defaults, "heading_noise_rad": -1}, {**self.defaults, "dropout_start_s": False}):
            with self.assertRaises(ValueError):
                load_settings(values, self.defaults)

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

    def test_telemetry_source_and_units(self):
        frame = Telemetry.observation(dict(armor_num=1, spin_rpm=-60, vx=3, vy=4))
        self.assertAlmostEqual(frame["spin_estimate_rad_s"], -math.tau)
        self.assertIsNone(frame["prediction"])
        predicted = Telemetry.observation(dict(armor_num=1, prediction=dict(vx_m_s=1.5, vy_m_s=None)))
        self.assertEqual(predicted["prediction"], {"vx_m_s": 1.5})


if __name__ == "__main__":
    unittest.main()
