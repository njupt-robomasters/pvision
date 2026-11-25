import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'web'))
from serve import main


if __name__ == '__main__':
    main()
