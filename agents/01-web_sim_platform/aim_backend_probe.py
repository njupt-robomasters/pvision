"""无界面联调：仿真车自旋/平移，云台跟随车端火控输出，统计跟踪状态、开火与命中。

用法（WSL，先 python3 -B web/build.py）：
    python3 -B agents/tasks/01-web_sim_platform/aim_backend_probe.py [--spin 3] [--seconds 6]
"""
import argparse
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'web'))

from aim_params import SENTRY, aim_from_yaml  # noqa: E402
from observation import RIG_FIELDS, load_defaults  # noqa: E402
from observation_profiles import load_yaml_map  # noqa: E402
from sim.aim import AimBackend  # noqa: E402
from sim.session import Simulation  # noqa: E402
from sim.world import FlatWorld  # noqa: E402


def run(spin, travel, seconds, overrides=None, settings_overrides=None):
    settings = {**load_defaults(), **(settings_overrides or {})}
    aim = {**aim_from_yaml(load_yaml_map(SENTRY), SENTRY.name), **(overrides or {})}
    simulation = Simulation(FlatWorld(), settings, aim, AimBackend(ROOT / 'build' / 'aim_backend', SENTRY))
    try:
        simulation.update({'action': 'patch-settings', 'values': {'spin_rad_s': spin, 'travel_m_s': travel}})
        simulation.update({'action': 'mode', 'mode': 'auto', 'translate': travel > 0, 'rotate': spin != 0})
        simulation.update({'action': 'rig-mode', 'follow': True})
        # 不走实时线程，按固定步长逐帧推进，结果可复现
        simulation.next_step = 1e9  # 让实时线程一直等待，由本脚本逐帧推进
        simulation.running = True
        dt = 1 / settings['source_hz']
        drive = dict(mode='auto', translate=travel > 0, rotate=spin != 0, axes=[0, 0, 0])
        for _ in range(round(seconds / dt)):
            with simulation.condition:
                simulation.frame += 1
                simulation.elapsed += dt
                simulation.capture(drive, dt)
        frames = list(simulation.history)
    finally:
        simulation.running = False
        simulation.close()
    states = Counter(frame['state'] for frame in frames)
    modes = Counter(frame['select_mode'] for frame in frames)
    totals = frames[-1]['shots']['totals']
    radius = [frame['model'][4] for frame in frames if frame['model']]
    spins = [frame['aim']['omega_apparent_rad_s'] for frame in frames if frame['aim'] and 'omega_apparent_rad_s' in frame['aim']]
    return dict(states=dict(states), modes=dict(modes), totals=totals,
                radius=round(radius[-1], 3) if radius else None,
                apparent=round(spins[-1], 2) if spins else None)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--spin', type=float, default=3.0)
    parser.add_argument('--travel', type=float, default=0.0)
    parser.add_argument('--seconds', type=float, default=6.0)
    options = parser.parse_args()
    print(run(options.spin, options.travel, options.seconds))
