import shlex
import subprocess
from pathlib import Path
from shutil import copyfile


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / 'build' / 'web-sim'
ROOT = SOURCE.parent


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    pc = subprocess.check_output(['pkg-config', '--cflags', 'eigen3', 'opencv4', 'nlohmann_json'], text=True)
    compiler = ['g++', '-std=c++17', '-O2', '-Wall', '-Wextra', *shlex.split(pc), '-I', ROOT]
    tools = ROOT / 'tools'
    aim = ROOT / 'tasks' / 'auto_aim'
    tinympc = aim / 'planner' / 'tinympc'
    libraries = subprocess.check_output(
        ['pkg-config', '--libs', 'opencv4', 'yaml-cpp', 'spdlog', 'fmt', 'nlohmann_json'], text=True)

    subprocess.run([*compiler, '-shared', '-fPIC', SOURCE / 'sim/rig_step.cpp',
                    '-o', OUTPUT.parent / 'libcamera_rig.so'], check=True)
    subprocess.run([*compiler, SOURCE / 'sim/camera_rig.cpp', tools / 'math_tools.cpp',
                    '-o', OUTPUT.parent / 'camera_rig'], check=True)
    # 仿真推理进程由 CMake 构建（build/pvision_sim），与实车 pvision 链接同一套算法

    for name in ('index.html', 'workbench.js', 'observation.css', 'observation.js',
                 'observation_scene.js', 'observation_chart.js', 'observation_drive.js',
                 'observation_rig_chart.js', 'observation_settings.js', 'observation_panel.js',
                 'observation_aim_profile.js', 'observation_fire_chart.js',
                 'observation_calibration.js', 'observation_system.js', 'observation_config_bar.js',
                 'observation_frontend_profile.js'):
        copyfile(SOURCE / name, OUTPUT / name)
    for name in ('scene.json', 'viewer.js', 'observation_rig_profile.js'):
        (OUTPUT / name).unlink(missing_ok=True)
    print(f'Web 仿真已构建 · {OUTPUT}')


if __name__ == '__main__':
    main()
