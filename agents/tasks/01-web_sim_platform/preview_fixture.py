import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'web'))
from serve import main


if __name__ == '__main__':
    temporary = ROOT / 'agents' / 'tmp' / 'web_sim'
    temporary.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temporary) as directory:
        main(Path(directory) / 'profile.yaml')
