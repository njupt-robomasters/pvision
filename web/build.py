import shlex
import subprocess
from pathlib import Path
from shutil import copyfile


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / "build" / "web-sim"


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    includes = subprocess.check_output(["pkg-config", "--cflags", "eigen3", "opencv4"], text=True)
    compiler = ["g++", "-std=c++17", "-O2", "-Wall", "-Wextra", *shlex.split(includes), "-I", SOURCE.parent]
    tools = SOURCE.parent / "tools"
    subprocess.run([*compiler, '-shared', '-fPIC', SOURCE / 'sim/rig_step.cpp',
                    '-o', OUTPUT.parent / 'libcamera_rig.so'], check=True)
    subprocess.run([*compiler, SOURCE / "sim/camera_rig.cpp", tools / "math_tools.cpp",
                    "-o", OUTPUT.parent / "camera_rig"], check=True)
    subprocess.run([*compiler, SOURCE / "sim/observation.cpp", tools / "math_tools.cpp",
                    tools / "extended_kalman_filter.cpp", "-o", OUTPUT.parent / "observation_ekf"], check=True)
    for name in ("response.html", "response.js", "settings.html", "settings.js", "workbench.js", "observation.css", "observation.js",
                 "observation_scene.js", "observation_chart.js", "observation_drive.js", "observation_panel.js",
                 "observation_settings.js"):
        copyfile(SOURCE / name, OUTPUT / name)
    for name in ("index.html", "observation.html"):
        copyfile(SOURCE / "index.html", OUTPUT / name)
    for name in ("scene.json", "viewer.js"):
        (OUTPUT / name).unlink(missing_ok=True)
    print(f"Web 仿真已构建 · {OUTPUT}")


if __name__ == "__main__":
    main()
