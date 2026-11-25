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
| `io/` | 相机（海康/USB/录像）、串口（CDC）驱动 |
| `configs/` | 运行配置（主要用 `sentry.yaml`） |
| `web/` | Python 调试台服务、仿真后端、标定、参数管理 |
| `tools/` | 日志、EKF、PID、DebugLink 等通用工具 |
| `tests/` | 各模块独立测试程序 |
| `assets/` | YOLO 模型（深大 V5n / V8n，`.bin`/`.xml`） |
| `docs/` | 协议、部署说明、AI 改动记录 |

---

## 在 WSL 预览 Web 仿真页面

在 WSL 安装 `g++`、`pkg-config`、`libeigen3-dev`、`libopencv-dev`、`libyaml-cpp-dev`、`libspdlog-dev`、`libfmt-dev`、`python3` 和 `python3-yaml`。在仓库根目录运行以下命令，按 `Ctrl+C` 停止预览。[打开自瞄后端](http://127.0.0.1:8766/)

```bash
python3 web/build.py
python3 web/serve.py
```

- 根页 `/` 有「自瞄后端」和「仿真设置」两个选项卡。选择仿真源后，在设置页顶部的快捷控制台开始、暂停或复位，也可在自瞄后端点「快捷控制台」。同一套控制台可弹出、移动、缩放，切页保留状态；按 Esc 收起或停靠。历史最多保留 30 s 或 16384 帧。
- 3D 场地只在「仿真设置」展示。拖动旋转视角，滚轮缩放，「跟车」切换近景和全场。场地视角和相机取景独立。
- 快捷台「目标车辆」只需设置平移速度（m/s）和旋转速度（rad/s）：摇杆或 WASD 控制移位，Q/E 或左右转按钮控制车身转向。「自动驾驶」另有单侧行程（m）。阵营和驾驶参数改完即生效；清空或越界的数值不发送，离开输入框恢复已生效值。
- 手动和自动的平移默认 2 m/s，自旋默认 3 rad/s。速度没有业务上限，滚轮或 ↑ / ↓ 微调 0.1；自动自旋可输入负值。阵营选择红或蓝，场景按帧着色，实车未上报颜色用灰色。
- 相机、姿态噪声和车辆参数在「仿真设置」页管理，仅更新当前会话。「恢复默认值」恢复设置页和快捷台的默认参数。重启服务从 `configs/observation_sim.yaml` 加载环境参数；自瞄后端的参数文件单独管理。
- 「车体与装甲安装」按步兵、哨兵的伸展态检查总长和总宽，各 ≤ 0.80 m（制作规范 V1.0.0 表 2-7、2-8）。两组半径、共轴装甲板偏移、离地高度参与 3D 车体几何、相机角点生成和命中判定；俯视图与高度图实时预览，按 §3.6.1 的 S121、S124、S125 校验对应尺寸。
- 「相机」默认采用 [MV-CS016-10UC 规格表](https://www.maxxvision.com/downloads/Cameras/USB30/Hikrobot/Hikrobot_MV-CS016-10UMUC.pdf) 的全幅 1440 × 1080 px、Bayer RG 8 格式标称最高帧率 **249.1 fps**，作为仿真采样频率，可输入小数。角点噪声单位为 px，默认 0。水平视场角暂用 43.23°：`configs/calibration.yaml` 的 `fx` 为 1817.31 px，按 `2 × atan(1440 / (2 × fx))` 换算。标定文件未记录采集宽高；实车镜头与画幅可通过原始标定图核对。垂直视场随画幅联动，预览保留比例。
- 在「自瞄后端」的回放时间轴选择 5 / 15 / 30 s 窗口。当前浏览器分别保存仿真和实车的选择；首次查看实车时沿用旧观测配置中的 `window_s`，默认 30 s。拖动时间轴或点击任一曲线可选中同一帧，方向键逐帧移动。悬停曲线临时读数，移出恢复已选帧；点「回到实时」继续看最新帧。切页持续采集。
- 运动预测图共用回放时间轴。XYZ 位置读左轴（m），转速读右轴（rad/s）；两轴各自自动定标，可单独放大或缩小。选中平移速度（m/s）时使用单独刻度。曲线取本帧更新前的预测，模型显示更新后的状态。

### 自瞄后端参数与火控仿真

- 仿真链路复用车上代码：合成相机输出装甲灯条角点，`build/aim_backend`（`web/sim/aim_backend.cpp`）按 `src/sentry_minipc.cpp` 的顺序调用 `Solver → Tracker → Aimer → Shooter`，虚拟云台跟随 Aimer 指令，Shooter 的开火指令驱动仿真弹丸。场景真值只用于画面、场地和命中判定。
- 合成装甲按车端 PnP 模型生成：灯条间距 135 mm、长 56 mm（`solver.cpp:14-16`），板面上沿后仰 15°（`solver.cpp:143`），目标按 3 号步兵小装甲识别。受击面按 140 × 125 mm 估算。仿真时钟与墙钟不同步，Aimer 走 `to_now=false` 分支（固定 5 ms 处理耗时 + 高 / 低速延迟）。
- 「自瞄后端 → 后端参数」分组编辑跟踪器、选板、瞄准补偿、延迟补偿、开火判定和虚拟云台。键名和单位与 `configs/sentry.yaml` 一致，悬停标签可看车端出处和含义；改过未应用的字段标黄，分组标题显示待应用项数。
- 「应用」把参数交给车端各类的构造函数重新构造（`Aimer`、`Shooter` 每次重建；改确认帧数等跟踪参数时 Tracker 重建并回到 lost），构造失败则保留旧参数并显示原因。仿真参数单独维护在 `configs/sim_aim.yaml`（车端自瞄参数 + 虚拟云台），键名单位与 `configs/sentry.yaml` 相同，可逐项对照合入车端；服务启动时读取，「保存」把当前应用值写回并保留注释，「重新加载」读回文件，「导入车端」把 sentry.yaml 的自瞄参数载入为草稿（不改 sentry.yaml）。两点俯仰补偿相同时保存为标量。文件可用 `--aim-profile` 指定。仓库默认值与 sentry.yaml 相同，只把 yaw / pitch 补偿清零：车端补偿针对实车机构偏差，仿真的枪管偏差在「仿真设置 → 发射机构」设置。
- 虚拟云台的固有频率和阻尼比（默认偏航 1.2 Hz / 0.55、俯仰 0.8 Hz / 0.8，演示值）与指令延迟、角加速度一起可调；对匀速目标的稳态滞后约 2ζ / (2πf)。
- 「仿真设置 → 发射机构」设置下位机上报弹速、拨弹频率、弹速和方向散布，以及枪管固定偏差；偏差只作用于仿真弹丸，用来练习标定 yaw / pitch 补偿。弹道与 `tools/trajectory.cpp` 相同，g = 9.7833 m/s²，不计空气阻力。
- 「开火诊断」曲线：瞄准误差（当前云台偏航与上一帧指令之差，Shooter 的判定量）、开火容差、开火指令、视在角速度与高速阈值、实际延迟补偿、脱靶距离和命中；标题显示窗口内发射数和命中率。时间轴下列出跟踪状态、选板策略、开火和命中事件，点击跳到对应帧。相机画面标出光轴十字、Aimer 瞄准点（黄圈，开火时变红）、选中板和弹丸。
- 无界面复现：`python3 -B agents/tasks/01-web_sim_platform/aim_backend_probe.py --spin 3 --travel 0 --seconds 6` 输出跟踪状态、选板统计、发射和命中数。

### 虚拟云台与 IMU

1. 快捷台下方的云台摇杆和方向键控制抬头、低头、左转、右转，满幅转速默认 0.52 rad/s。点击「当前偏航」或「当前俯仰」直接输入绝对角度；回车、移开鼠标或切换输入框时提交该轴。偏航左正（±180°），俯仰下正（±90°）；留空或按 Esc 保持原位。读数来自最新仿真帧，独立于回放光标。
2. 「跟随自瞄」在快捷台的云台标题旁，停靠和弹出共用一个开关。勾选时显示姿态并锁定手动输入；取消后从当前姿态接管。响应延迟、角加速度、固有频率和阻尼比在「自瞄后端 → 后端参数 → 虚拟云台」调整；跟随时目标为车端 Aimer 指令；姿态噪声在「仿真设置 → 云台」调整，标准差单位为 rad，0 关闭。
3. 「云台追踪」把偏航和俯仰画在同一张图上。四个按钮分别选择两轴的设定值和实际反馈（°），设定用虚线、反馈用实线。仿真读同帧设定和姿态；实车只读有效指令与 IMU，缺项显示「无数据」。相机、运动预测与云台追踪共用回放选帧。

### 只读遥测联调

把接收服务放在现有 `plotter_host` 指向的机器上，在该机启动服务。`--telemetry-bind` 填接收机的本机地址，端口与现有 `plotter_port` 一致。以下命令用回环地址演示。Web 页面由接收机本地浏览器访问。

```bash
python3 web/serve.py --telemetry-bind 127.0.0.1 --telemetry-port 9870
```

启用 UDP 后首次打开默认显示「实车遥测」。实车页固定视角、隐藏快捷台；`--telemetry-only` 可单独启动接收。「后端参数」位于回放时间轴、运动预测和云台追踪左侧，窄屏时位于三者上方。「UDP 遥测发送」仅在实车来源下显示，服务在实车配置接口收到请求时读取配置，仿真启动和应用参数不访问该文件：

| 字段 | 含义与默认值 | 生效方式 |
| --- | --- | --- |
| `plotter_host` | 遥测接收机的 IPv4，初始值取自 `configs/sentry.yaml` | 写入文件后由发送端在启动时加载 |
| `plotter_port` | 遥测接收机的 UDP 端口，同源初始值为 9870 | 写入文件后由发送端在启动时加载；须与接收端监听端口一致 |

「应用」校验草稿并更新当前观测会话。「写入文件」保存已应用值，服务重启后恢复。「从文件重载」重新读取磁盘并替换草稿，按「应用」后生效。文件不存在或校验失败时保留草稿和已应用值。

保存位置为 Web 服务所在机器的 `configs/observation_live.local.yaml`，页面显示实际绝对路径；`--profile-dir` 可指定独立目录。发送端通过可选启动参数 `--plotter-config=<发送机上的观测配置路径>` 读取其中两项 UDP 字段；省略该参数时沿用原运行配置。分机部署时，两端的文件独立；保存网页配置不会更改正在运行的发送端或接收端。

只读索引分为「跟踪与选板」「瞄准补偿与发射」「运动规划」。选板状态按回放帧读取 `select_mode`，保留 `none` 与缺项的区别；仿真观测器没有运行实车选板。`configs/sentry.yaml` 的 `mode` 由全向感知决策模块读取，`sentry_minipc` 没有使用这个入口。PnP、相机内外参、检测前端和控制参数不在网页写入范围。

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

### 脚本管理（scripts/sp.sh）

```bash
bash scripts/sp.sh build       # 编译 C++ 和 Web 仿真前端
bash scripts/sp.sh start       # 前台启动自瞄（Ctrl+C 停止）
bash scripts/sp.sh start-web   # 前台启动调试台（Ctrl+C 停止）
bash scripts/sp.sh stop        # 停止后台自瞄和调试台
bash scripts/sp.sh status      # 查看运行状态
```

`start` 读取 `configs/default_config` 中记录的配置路径（该文件不存在则回退 `configs/sentry.yaml`），修改其内容即可切换配置，无需改脚本。

---

## 自启动（systemd）

用 `scripts/sp.sh install` 注册 systemd 服务和 sudo 规则，开机自动拉起自瞄和调试台：

```bash
bash scripts/sp.sh install    # 注册并立即启动（需要 sudo）
bash scripts/sp.sh status     # 查看服务状态
bash scripts/sp.sh uninstall  # 删除服务和 sudo 规则
```

注册后服务名为 `sp-aim`（自瞄）和 `sp-web`（调试台），日志分别写入 `logs/aim.log` 和 `logs/web.log`，崩溃后 2–3 s 自动重启。sudo 规则只放行这两条 `systemctl restart` 和 `systemctl reboot`，供调试台页面触发。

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
