import hashlib
import re
import subprocess
from pathlib import Path
from shutil import copyfile


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / 'build' / 'web'
ROOT = SOURCE.parent


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    # C++ 目标（pvision、pvision_sim、libcamera_rig.so）统一由 CMake 构建，这里只搬前端资源

    names = ('index.html', 'workbench.js', 'app.css', 'app.js', 'stream.js',
             'scene.js', 'chart.js', 'drive.js', 'rig_chart.js', 'settings.js', 'panel.js',
             'aim_profile.js', 'fire_chart.js', 'calibration.js', 'system.js', 'config_bar.js',
             'frontend_profile.js', 'gimbal_test.js', 'delay_test.js', 'link.js',
             'logo.png', 'favicon.png', 'brand.png')
    for name in names:
        copyfile(SOURCE / name, OUTPUT / name)
    # 删掉改名前的残留：旧文件留在构建目录会让页面加载到两份同名模块
    for path in OUTPUT.iterdir():
        if path.is_file() and path.name not in names:
            path.unlink()
    # 版本号跟着 JS / CSS 内容走：代码一改 URL 就变，浏览器不会继续用旧缓存
    digest = hashlib.sha1()
    for name in sorted(names):
        if name.endswith(('.js', '.css')):
            digest.update((SOURCE / name).read_bytes())
    version = digest.hexdigest()[:8]
    index = OUTPUT / 'index.html'
    index.write_text(re.sub(r'\?v=[\w]+', f'?v={version}', index.read_text(encoding='utf-8')),
                     encoding='utf-8')
    print(f'Web 页面已构建 · {OUTPUT} · v={version}')


if __name__ == '__main__':
    main()
