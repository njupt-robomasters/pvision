# sp_cdc — 哨兵自瞄视觉（CDC 新协议）

同济 SuperPower 哨兵自瞄视觉。在上游开源项目
[sp_vision_25](docs/upstream_readme.md)（同济 SuperPower 25 赛季）的基础上，
针对哨兵车型和 CherryUSB CDC 通信进行改造。

**本仓库是新协议 A1/A2 的目标版本。** 实车（.154）在板子固件升级前暂时回退旧 A5 协议运行；
板子升级后切回本仓库即可，新旧协议不兼容，必须同步升级下位机。

完整协议说明见 [docs/protocol.md](docs/protocol.md)。
相比上游的改动记录见 [docs/ai_changes.md](docs/ai_changes.md) 和 [CHANGELOG.md](CHANGELOG.md)。

---

## 目录

| 目录 | 内容 |
|---|---|
| `src/` | 主程序（`sentry_minipc`） |
| `tasks/` | 识别（YOLO/传统）、追踪、弹道解算、瞄准、能量机关 |
| `io/` | 相机、串口（CDC）、云台、MAVLink 等驱动 |
| `configs/` | 运行配置（主要用 `sentry.yaml`） |
| `calibration/` | 相机内参和手眼标定工具 |
| `tools/` | 日志、EKF、PID、绘图等通用工具 |
| `tests/` | 各模块独立测试程序 |
| `assets/` | YOLO/分类模型（`.onnx`、`.bin`/`.xml`） |
| `docs/` | 协议、部署说明、AI 改动记录 |

---

## 在 WSL 预览 Web 仿真页面

在 WSL 安装 `g++`、`pkg-config`、`libeigen3-dev`、`libopencv-dev`、`python3` 和 `python3-yaml`。在仓库根目录运行以下命令，按 `Ctrl+C` 停止预览。[打开视觉观测台](http://127.0.0.1:8766/)

```bash
python3 web/build.py
python3 web/serve.py
```

- 在「打开仿真面板」中点「开始仿真」。拖动标题栏可移动浮窗，聚焦标题后也可用方向键微调；浏览器记住位置，「归位」恢复布局。拖动 3D 场地旋转视角，滚轮缩放，「跟车」切换近景和全场。数据源默认 120 Hz，支持正整数，无设置上限；实际产帧速率取决于主机性能。运行中改频仍可回看，历史最多保留 30 s 或 16384 帧。
- 手动驾驶用 WASD 或摇杆平移，Q / E 或屏幕按钮旋转，可分别设置线速度和角速度。自动运动可独立启用沿 Y 轴往复平移和自旋，可设速度、单侧行程和带方向的角速度。「复位」回到起始位姿并清空仿真历史。
- 手动和自动的平移默认 2 m/s，自旋默认 3 rad/s。速度没有业务上限，滚轮或 ↑ / ↓ 微调 0.1；自动自旋可输入负值。阵营选择红或蓝，场景按帧着色，实车未上报颜色用灰色。
- 仿真识别结果为可见装甲板编号及四个图像角点，视野内无完整装甲板时返回空列表。「检测角点噪声 σ」单位为 px，默认 0。浮窗「应用参数」只更新当前会话；在「设置 → 应用并保存仿真配置」保存到 `configs/observation_workbench.local.yaml`，重启自动加载。首次启动使用 `configs/observation_sim.yaml`。菜单中的「设置」始终分开显示仿真配置和实车只读模式。
- 「车体与装甲安装」按步兵、哨兵的伸展态检查总长和总宽，各 ≤ 0.80 m（制作规范 V1.0.0 表 2-7、2-8）。两组半径、共轴装甲板偏移、离地高度参与 3D 车体几何、相机角点生成和 EKF 位姿反算；俯视图与高度图实时预览，按 §3.6.1 的 S121、S124、S125 校验对应尺寸。
- 相机有检测时自动显示识别框与编号。仿真把合成装甲板角点送入现有 C++ EKF，主屏展示观测器输出和更新前预测；场景位姿仅用于 3D 画面与场地展示。无可见完整装甲板时，观测器继续输出预测。
- 时间轴旁可选 5 / 15 / 30 s 回看窗口，浏览器记住选择。拖动时间轴按秒定位，方向键切到相邻样本。
- 预测通道包括 XYZ 位置（m）、转速（rad/s，左旋为正）、前向和左向速度（m/s）、平面速率（m/s）。侧向速度可看出往复换向，平面速率可查看是否减速或停止。曲线均取本帧更新前的预测；右侧模型显示更新后的状态。拖动时间轴或点曲线回看最近 30 s。

### 虚拟云台与 IMU

1. 选择「仿真观测流」，打开仿真面板，在「云台 · 手动设定」输入 yaw / pitch（度，左转、低头为正），点「应用设定值」和「开始仿真」。右下角可拖动调整浮窗大小；「归位」同时恢复位置与大小。
2. 打开「响应曲线」，点 Yaw 或 Pitch 按钮，在同一时间轴对照测试指令、仿真姿态与 IMU 观测（rad）。可逐条开关曲线、点曲线回看或回到实时。停止 Web 前可先暂停仿真；页面切换不会重置会话。
3. 在「设置」调整最大角加速度（默认 12 rad/s²）或响应延迟（默认 0.08 s）。用同一设定值复位重测：增大延迟会推迟起动，减小最大角加速度会使起步更缓。两轴复用原 C++ 二阶响应模型，输入来自手动设定；装甲观测相机和整车 EKF 沿用原行为。
4. IMU 默认无噪声，此时两条姿态曲线重合。可开启每轴独立的输出角度扰动，默认演示 σ 为 0.01 rad。每个样本输出 `imu.timestamp_s`（仿真时间）和 `imu.q_wxyz`（机体系到世界系的单位四元数）。该噪声独立于滤波器参数。

### 只读遥测联调

把接收服务放在现有 `plotter_host` 指向的机器上，在该机启动服务。`--telemetry-bind` 填接收机的本机地址，端口与现有 `plotter_port` 一致。以下命令用回环地址演示。Web 页面由接收机本地浏览器访问。

```bash
python3 web/serve.py --telemetry-bind 127.0.0.1 --telemetry-port 9870
```

启用 UDP 后首页默认显示「实车遥测」，切到「仿真观测流」可查看同一套面板。选中的来源随页面导航保留。实车模式关闭仿真浮窗和配置写入入口；仅接收遥测时可追加 `--telemetry-only`，服务跳过仿真会话和 EKF 子进程。响应页优先读取带源端时间戳的 `imu.q_wxyz`，现有 Plotter 包使用 `imu_yaw`、`imu_pitch`（度）并在图上换算为 rad。UDP 帧按接收时间排列；未上报的姿态分量留空。

现有 `sentry_minipc` 提供装甲板数量、世界坐标、估计转速和追踪状态。模型需要 `x y z a r l h`；接收端将 `a` 从 ° 换算为 rad，将 `spin_rpm` 换算为 rad/s。当前遥测缺少图像与预测字段，相应视图会提示缺项。接收端支持独立的 `prediction` 对象：`x_m`、`y_m`、`z_m`、`vx_m_s`、`vy_m_s`、`spin_rad_s` 分量可单独提供。平面速率需要同一帧的两个水平速度分量。UDP 时间轴按接收时刻记录，最多保留 30 s 或 4096 包，断流超过 1 s 后实时读数清空，重连后开始新时间段。

## 环境安装

目标平台：**Ubuntu 22.04**（x86_64），以下命令在 Ubuntu 上执行。

### 系统依赖

```bash
sudo apt update
sudo apt install -y \
    build-essential cmake git \
    libopencv-dev libfmt-dev libeigen3-dev \
    libspdlog-dev libyaml-cpp-dev nlohmann-json3-dev \
    libceres-dev libusb-1.0-0-dev screen
```

串口库已内置在 `io/serial`，无需另装。fmt 与 spdlog 只用 apt 自带的一套，混用源码版会链接失败（见 `docs/deployment_notes.md` §2）。

### OpenVINO

推理依赖 OpenVINO 2024.4（CMakeLists 默认路径）或 2024.6：

```bash
# 以 2024.4 为例，参考 Intel 官方安装包
# 安装后设置环境变量（每次编译前需 source，或写入 ~/.bashrc）
source /opt/intel/openvino_2024.4.0/setupvars.sh
```

> 若安装了其他版本，编译时用 `-DOpenVINO_DIR=<path>` 覆盖：
> ```bash
> cmake -S . -B build -DOpenVINO_DIR=/opt/intel/openvino_2024.6.0/runtime/cmake/
> ```

### 相机 SDK（海康 MVS + 迈德威视 MVSDK，两个都要）

厂商 SDK 未入库（授权限制）。`io/CMakeLists.txt` 无条件链接 `MvCameraControl` 和 `MVSDK`，
即使只用海康相机，也要提供迈德威视的库。

- **海康**：优先使用系统安装的 MVS（默认 `/opt/MVS`，可用 `-DHIKROBOT_SDK_ROOT=` 覆盖，读 `include/` 和 `lib/64/`）。
  该路径不存在时回退到 `io/hikrobot/include/` + `io/hikrobot/lib/amd64/`。
- **迈德威视**：只认 `io/mindvision/include/` + `io/mindvision/lib/amd64/`（arm 为 `lib/arm64/`）。
  上游仓库 [sp_vision_25](https://github.com/TongjiSuperPower/sp_vision_25) 的同名目录带有这两份文件，可直接复制。

```bash
# 海康：安装官网 MVS deb 包后应出现 /opt/MVS/include/MvCameraControl.h
ls /opt/MVS/include/MvCameraControl.h
# 迈德威视：从上游仓库复制
cp -r <sp_vision_25>/io/mindvision/{include,lib} io/mindvision/
```

### udev（串口软链）

下位机通过 CherryUSB CDC（USB VID:PID = `1209:0001`）连接，
udev 规则把 `ttyACM*` 软链为 `/dev/c_board`：

```bash
sudo tee /etc/udev/rules.d/99-rmpp-cdc.rules <<'EOF'
SUBSYSTEM=="tty", ATTRS{idVendor}=="1209", ATTRS{idProduct}=="0001", \
  ENV{ID_USB_INTERFACE_NUM}=="00", SYMLINK+="c_board", MODE="0666"
EOF
sudo udevadm control --reload && sudo udevadm trigger
```

---

## 构建

```bash
# 仅编译哨兵主程序（推荐）
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j"$(nproc)" --target sentry_minipc

# 编译全部目标（含标定工具、测试）
cmake --build build -j"$(nproc)"

# 离线单元测试（不需要相机/串口；BUILD_TESTING 默认开启）
ctest --test-dir build --output-on-failure
```

---

## 运行与停止

### 直接运行

```bash
./build/sentry_minipc configs/sentry.yaml
```

运行时：
- 日志以 1 Hz 打印到终端（`imu`、`detect`、`fire`、`cmd_yaw/pitch`、`spin` 等）。
- 逐帧数据写入 `logs/aim.csv`（每次启动覆盖）。
- 每帧以 JSON 经 UDP 发到 `plotter_host:plotter_port`（当前 `192.168.1.230:9870`），用 PlotJuggler 的 UDP Server（JSON）接收画曲线。

### 脚本管理

| 脚本 | 作用 |
|---|---|
| `./start.sh` | 后台启动，日志追加到 `logs/sentry_minipc.log`，记录 PID |
| `./stop.sh` | 停止主程序和 watchdog |
| `./watchdog.sh` | 崩溃后 2 s 自动重启，直接前台运行；通常由 autostart.sh 调起 |

`start.sh` 在启动前会检查：
- `build/sentry_minipc` 是否存在（未编译则提示）；
- `/dev/c_board` 是否存在（下位机未接时打印警告，仍会启动）；
- 海康相机是否被 `lsusb` 检测到（VID `2bdf`）。

---

## 自启动

用 `autostart.sh` 配合 crontab 实现开机自动拉起 watchdog：

```bash
# 编辑 crontab
crontab -e
# 添加以下行（替换为实际路径）
@reboot /home/<user>/sp_cdc/autostart.sh
```

`autostart.sh` 等待 5 s（等网络/设备就绪）后，用 `screen` 在后台拉起 `watchdog.sh`，
screen session 日志写到 `logs/<时间戳>.screenlog`。

查看 watchdog 是否在运行：
```bash
screen -ls          # 看是否有 detached session
ps aux | grep sentry_minipc
```

---

## 调参

主要参数都在 `configs/sentry.yaml`，修改后重启主程序生效。

### 常用调整项

| 参数 | 当前值 | 说明 |
|---|---|---|
| `yaw_offset` | −0.7 °  | 整体 yaw 偏移，正值向右 |
| `pitch_offset` | −1.0 °  | 整体 pitch 偏移，正值向下（低头） |
| `left_yaw_offset` / `right_yaw_offset` | 0 / 0 °  | 左右板的独立偏移 |
| `exposure_ms` | 8 ms | 海康曝光；过低装甲板暗，过高运动模糊 |
| `gain` | 10 | 相机增益；超出相机上限时不生效（曾配 30 实测无效） |
| `bullet_speed_default` | 20 m/s | 下位机弹速字段为 0 时的回退值 |
| `high_speed_delay_time` | 0.026 s | 高速小陀螺时的延时补偿 |
| `low_speed_delay_time` | 0.015 s | 低速/停稳时的延时补偿 |
| `apparent_speed_threshold` | 2.0 rad/s | 切换高/低速延时的视在角速度阈值 |
| `min_spin_speed` | 2 rad/s | 低于此值视为非小陀螺 |
| `auto_fire` | true | 由自瞄控制开火（false = 只给方向，不发 fire） |
| `use_mpc` | false | MPC 轨迹规划，当前回退 baseline，建议保持 false |

### 外参

手眼标定结果存在 `R_camera2gimbal` 和 `t_camera2gimbal`。
当前采用 handeye9（17 帧，相对理想安装 R 偏差 yaw −0.34° / pitch +2.95° / roll −0.29°）。
**不要单独调整 `t_z`**：相机与炮口同高时，`t_z` 与"弹从原点发"假设互相抵消，
单独加 `t_z=0.094` 会在 1 m 处打高约 5.4°（原因见 `docs/ai_changes.md` §2026-11-23）。

---

## 分步调试

从最底层向上逐层验证，定位到哪层出问题。

### 1. 相机图像

```bash
# 配置用 -c 指定（默认读 configs/camera.yaml），-d 显示画面
./build/camera_test -c configs/sentry.yaml -d
```

验证：能打开相机、图像不黑、帧率符合预期（USB3 下约 100 Hz）。
若帧率只有 24 Hz，检查是否插在 USB3 口。

```bash
# 录视频 + 逐帧四元数，参数依次为：配置 视频 四元数文件 抽帧间隔 秒数
./build/record configs/sentry.yaml records/a.avi records/a_q.txt 10 30
```

### 2. 识别（检测器）

```bash
# 视频文件离线跑识别，不需要相机
./build/detector_video_test <视频.avi> -c configs/sentry.yaml

# 或接相机实时检测
./build/camera_detect_test configs/sentry.yaml
```

验证：装甲板被正确框出，颜色分类正确（蓝/红），`min_confidence` 合适。
若目标检测不到，先降低 `min_confidence`，再检查 `enemy_color` 设置是否与当前己方颜色相对。

### 3. 通信（CDC 串口）

```bash
# 依次发两帧 A1 和一帧 A3 测试帧，观察下位机是否收到
./build/minipc_send_test configs/sentry.yaml
```

主程序 1 Hz 日志里的 `conn`：
- `conn=true`：最近 100 ms 内收到过 CRC 正确的 A2 帧；
- `conn=false`：串口能打开，但 100 ms 内没有有效帧（协议版本不一致时必然如此）。

串口原始帧抓包（先停主程序，确认帧头）：
```bash
stty -F /dev/c_board raw 115200
timeout 2 cat /dev/c_board | xxd | head -40
```

期待看到每帧以 `A2` 开头（新协议）或 `A5 5A` 开头（旧协议 21B）。
当前实车板子仍发旧 `A5 5A`；本仓库视觉实现的是新协议，两者不匹配时 `conn=false`。

### 4. 追踪与曲线

主程序运行后，`logs/aim.csv` 每帧一行，列：
```
t, armor_x/y/z, armor_dist, aim_x/y/z, aim_dist,
imu_yaw/pitch/roll, is_detect, cmd_yaw/pitch,
spin_rpm, sel, plate_yaw_deg
```

离线分析示例（Python）：
```python
import pandas as pd, matplotlib.pyplot as plt
df = pd.read_csv('logs/aim.csv')
df.plot(x='t', y=['imu_pitch', 'cmd_pitch'], title='pitch 跟随')
plt.show()
```

关注：
- `imu_pitch − cmd_pitch` 静止段应接近 0（当前约 +0.11°）；
- 高速小陀螺段（75 rpm）相位滞后约 −75°，等效延迟约 160 ms，属下位机云台环带宽瓶颈。

实时曲线：在 IP 为 `plotter_host` 的电脑上打开 PlotJuggler，选 UDP Server、端口 9870、JSON 格式。

### 5. 完整自瞄主程序

```bash
./build/sentry_minipc configs/sentry.yaml
```

逐步确认：
1. 相机打开，帧率正常；
2. 串口打开，`conn=true/false` 状态正确；
3. 看到目标时 `is_detect=1`；
4. `cmd_yaw/pitch` 随目标移动；
5. `is_fire=1` 时刻对应装甲板正对镜头。

---

## 当前已知问题

| 问题 | 现象 | 建议 |
|---|---|---|
| 高速小陀螺跟随不足 | 75 rpm 时相位约 −75°，等效延迟 ~160 ms | 降低曝光、推理延迟，或等下位机云台环带宽提升 |
| 实车仍用旧 A5 协议 | 本仓库视觉发 A1，`conn=false` | 等下位机固件升级到 A1/A2 |
| 弹速依赖默认值 | 旧 A5 帧弹速字段为 0，视觉回退 20 m/s | 下位机升级后由 A2 帧携带真实弹速 |
| 选板偏侧 | 有时选到受击面小的板 | 可改为"命中时刻受击面最大"策略 |

---

## License

MIT，见 [LICENSE](LICENSE)（Copyright © 2025 TongjiSuperPower）。厂商 SDK 遵循各自许可。
