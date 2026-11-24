import json
import math
from pathlib import Path
from shutil import copyfile


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / "build" / "web-sim"
RATE = 25
DURATION = 16


def scene_frames():
    frames = []
    for index in range(RATE * DURATION + 1):
        phase = math.tau * index / (RATE * DURATION)
        frames.append([
            round(6 - 3.8 * math.cos(phase), 3),
            round(4 + 2.2 * math.sin(phase), 3),
            round(math.degrees(math.atan2(2.2 * math.cos(phase), 3.8 * math.sin(phase))), 2),
        ])
    return frames


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for name in ("index.html", "style.css", "viewer.js"):
        copyfile(SOURCE / name, OUTPUT / name)
    data = {"fps": RATE, "frames": scene_frames()}
    (OUTPUT / "scene.json").write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print(f"{OUTPUT} · {len(data['frames'])} 帧 · {RATE} Hz")


if __name__ == "__main__":
    main()
