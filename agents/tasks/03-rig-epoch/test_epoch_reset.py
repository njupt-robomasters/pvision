"""时间原点切换后，响应测试的姿态/角速度序列必须重新开始，不能和上一段混在一起。

复现的是 2026-11-27 车上出现的状态：服务重启时帧流断过 1 s 以上，start 换了原点，
旧的 rig_poses 还留在 deque 里，时间戳从 164 s 跳回 16 s。结果两条曲线都冻住，
rig_fit 用 rows[-1][0] 当窗口终点、算出的跨度是负数，报「姿态样本时间跨度太短」。
"""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'web'))
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

from live import LiveLink  # noqa: E402


def feed(link, base, span=6.0, rate=250.0, amplitude=0.0873):
    """按 IMU 速率灌一段带设定角的姿态，返回最后一条消息的绝对时间。"""
    count = int(span * rate)
    t = base
    for i in range(count):
        t = base + i / rate
        phase = 2 * math.pi * 1.0 * (i / rate)
        yaw = math.radians(2.0) + amplitude * math.sin(phase)
        command = math.radians(2.0) + amplitude * math.sin(phase)
        link.receive_pose({'t': t, 'pose_rad': [yaw, 0.1], 'setpoint_rad': [command, 0.1]})
    return t


link = LiveLink('/nonexistent-debug.sock')

# ---- 第一段：原点 1000 s，姿态 6 s ----
link.restart_epoch(1000.0)
epoch_before = link.epoch
feed(link, 1000.0)
assert len(link.rig_poses) > 1000, f'第一段点数 {len(link.rig_poses)}'
series = link.rig_series()
assert series['epoch'] == epoch_before
assert series['from'] >= series['end'] - 120.0 - 1e-6, '窗口起点应在保留窗口内'
fit = link.rig_fit(seconds=6.0, axis='yaw')
assert fit['seconds'] > 5.0, f"跨度 {fit['seconds']}"
assert fit['points'] > 500

# ---- 换原点：车端重启后帧流带着更大的绝对时间回来 ----
old_times = [row[0] for row in link.rig_poses]
link.restart_epoch(1148.0)
assert link.epoch == epoch_before + 1, '换原点必须增加 epoch'
assert not link.rig_poses, '旧姿态点必须清空'
assert not link.rig_yaw_rate, '旧角速度点必须清空'
assert not link.rig_flow, '旧画面角速度必须清空'
assert link.pose_last is None and link.flow_last is None, '差分锚点必须清空'

# ---- 第二段：新原点下重新灌，时间戳必须单调且从 0 附近起步 ----
feed(link, 1148.0)
times = [row[0] for row in link.rig_poses]
assert times[0] < 1.0, f'新段应从 0 起步，实际 {times[0]:.3f}'
assert all(times[i] > times[i - 1] for i in range(1, len(times))), '时间戳必须严格递增'
assert times[-1] - times[0] > 5.0, f'跨度 {times[-1] - times[0]:.3f}'
assert all(t > old_times[0] + 100 for t in times) is False, '新旧两段不能共用同一时间基准'

series = link.rig_series(since=0.0)
assert series['epoch'] == epoch_before + 1
assert series['end'] < 10.0, f"end 应在新段，实际 {series['end']:.3f}"
fit = link.rig_fit(seconds=6.0, axis='yaw')
assert 5.0 < fit['seconds'] < 6.1, f"拟合跨度 {fit['seconds']:.3f}"
assert fit['points'] > 500

# ---- 对照：修复前的数据形状——旧点在前（t 151~164），换过原点的新点在后（t 16~96）----
# 车上的 deque 就是这样排的：end 取到最后一行的 96，窗口过滤又留下旧的 151，跨度成负数
def block(begin, finish, value, step=0.004):
    rows, t = [], begin
    while t < finish:
        rows.append((t, value, 0.0, value, 0.0))
        t += step
    return rows


broken = LiveLink('/nonexistent-debug.sock')
with broken.lock:
    broken.rig_poses.extend(block(151.0, 164.5, 0.03))
    broken.rig_poses.extend(block(16.5, 96.4, 0.03))
end = broken.rig_poses[-1][0]
window = [row for row in broken.rig_poses if row[0] >= end - 6.0]
span = window[-1][0] - window[0][0]
assert span < 0, f'对照组应复现负跨度，实际 {span:.3f}'
try:
    broken.rig_fit(seconds=6.0, axis='yaw')
except ValueError as error:
    assert '时间跨度太短' in str(error), str(error)
else:
    raise AssertionError('修复前的数据必须被 rig_fit 拒绝')

print('全部通过：原点切换后旧的姿态/角速度序列被清空，新段从 0 起步且单调；对照组复现负跨度')
print(f"第一段点数 {len(old_times)}，第二段跨度 {times[-1] - times[0]:.3f} s，"
      f"拟合 {fit['points']} 点 / {fit['seconds']:.3f} s")
