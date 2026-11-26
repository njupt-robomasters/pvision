import subprocess
from pathlib import Path
from shutil import copyfile


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / 'build' / 'web-sim'
ROOT = SOURCE.parent


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    # C++ 目标（pvision、pvision_sim、libcamera_rig.so）统一由 CMake 构建，这里只搬前端资源

    for name in ('index.html', 'workbench.js', 'pvision.css', 'pvision.js', 'pvision_stream.js',
                 'pvision_scene.js', 'pvision_chart.js', 'pvision_drive.js',
                 'pvision_rig_chart.js', 'pvision_settings.js', 'pvision_panel.js',
                 'pvision_aim_profile.js', 'pvision_fire_chart.js',
                 'pvision_calibration.js', 'pvision_system.js', 'pvision_config_bar.js',
                 'pvision_frontend_profile.js', 'pvision_gimbal_test.js', 'pvision_delay_test.js', 'pvision_link.js'):
        copyfile(SOURCE / name, OUTPUT / name)
    for name in ('scene.json', 'viewer.js', 'pvision_rig_profile.js'):
        (OUTPUT / name).unlink(missing_ok=True)
    print(f'Web 仿真已构建 · {OUTPUT}')


if __name__ == '__main__':
    main()
