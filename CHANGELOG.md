# 自瞄（sp_vision_25 / sentry）改动记录

> 部署目录：`~/Desktop/sp_vision_25_sentry_cdc_v2`（potential-jellysentry, 192.168.1.154）
> 下位机：rmpp（mc02, CherryUSB CDC, 115200, `/dev/c_board`）

## 11/20 之前：相对上游 sp_vision_25 的移植改动（原记录缺失，2026-11-25 补）

> 来源：与上游 [sp_vision_25](https://github.com/TongjiSuperPower/sp_vision_25) `bd9f5e7` 的逐文件 diff（忽略行尾后 45 个文件有改动），
> 以及 `docs/sp_vision_port_recommendations.md`、`docs/deployment_notes.md`。具体日期和作者在 git 历史中缺失。

- **bug 修复**（`tasks/auto_aim`）：小陀螺判定原误用 EKF 索引 8（半径），改为 `|ekf_x[7]| <= min_spin_speed`；
  `Target` 构造函数成员未初始化、匹配装甲 `int id` 未初始化；图像中心写死 1440×1080 改为归一化坐标。
- **安全**：`io/command.hpp` 新增 `safe_command()/sanitize()`，非有限值或“未控制却开火”一律替换为不控制、不开火；
  `tools/exiter.cpp` 增加 `SIGTERM` 处理，`kill`/`timeout` 也能正常析构相机。
- **瞄准**：`pitch_offset` 支持标量或 `near`/`far` 两点按水平距离插值；参数启动时校验，非法直接抛异常。
- **前哨站**：`target.cpp` 新增三块装甲高度布局识别（6 种排列，每块观测满 3 次才完成），`OUTPOST_RADIUS = 0.2765`。
- **其他**：`Tracker::set_enemy_color()`（换边重置跟踪）、`Solver::set_image_size()`（主程序未接入）、
  相机 `rotate_180`、YOLOv5 颜色顺序可配（`yolov5_color_order`）、新增深大模型 `assets/szu_v5n.*`。
- **新增 IO/程序**：`io/mavlink` + `src/sentry_mavlink.cpp`、`src/local_debug.cpp`。
- **离线测试**：7 个 CTest（选板、pitch 两点插值、前哨站布局/模型、分辨率缩放、命令安全、手眼变换）。

## 2026-11-20 ~ 21

### 1. CDC 通信接口（新增，旧 A5 协议；11/24 起仓库代码已换成 A1/A2，见文末）
- `io/minipc/protocol.hpp`、`io/minipc/minipc_io.{hpp,cpp}`
  - 固定长度帧，帧头 `0xA5 0x5A`（下位机→视觉）/ `0xA5 0x5B`（视觉→下位机），CRC-16/MODBUS（低字节先，范围不含帧头）。
  - 本节“下行/上行”沿用原记录：下行指下位机→视觉，与 `docs/protocol.md` 的叫法相反。
  - 下行 21B：yaw/pitch/roll + is_red + bullet_speed。
  - 上行 18B：is_detect + yaw/pitch + is_fire + distance。
  - pitch 边界换算：线上“抬头正”，视觉内部“低头正”，上下行各取负一次。
  - 超时 100ms 断连；串口默认 `/dev/c_board`（可用 `com_port` 覆盖）。

### 2. 哨兵主程序
- `src/sentry_minipc.cpp`
  - 相机 → YOLO → Tracker → Aimer/Shooter → CDC 下发。
  - 1Hz 日志：`imu/q`、`armors/targets/state`、`detect/fire`、`cmd_yaw/pitch`、`dist`、`spin`、`sel(straight/spin)`、`pyaw(选中板 yaw)`、`type/name`、`cam(x,y,z)`、`aim(x,y,z)`、`aim_ok`。
  - 逐帧 CSV：`logs/aim.csv`（含 armor/aim/imu/cmd/dist/spin/sel/plate_yaw）。
  - Plotter UDP 目标可配置：`plotter_host` / `plotter_port`（默认 127.0.0.1:9870）。

### 3. 相机
- `io/hikrobot/hikrobot.{hpp,cpp}`、`io/camera.cpp`
  - 新增软件白平衡 `wb_gains: [b,g,r]`（raw Bayer 无硬件 WB，绿偏修正）。
  - 日志打印 wb_gains。
- 配置：`exposure_ms: 8`、`gain: 30`、`wb_gains: [1.13,0.85,1.05]`。
- 注意：帧率受 USB 带宽限制；换到 **USB3 口**后由 24Hz 提升到 ~115Hz。

### 4. 标定工具（新增/增强）
- `calibration/pattern.hpp`：棋盘格/圆点阵可配置（`pattern_type/cols/rows/spacing`）。
- `calibration/capture_minipc.cpp`：CDC 版采集（存 jpg + wxyz）。
- `calibration/record.cpp`：录视频 + 逐帧四元数（`every` 抽帧）。
- `calibration/extract_frames.cpp`：离线挑帧（检测成功 + 清晰度 + **云台静止 q 稳定**）。
- `calibration/calibrate_camera.cpp`、`calibrate_handeye.cpp`：新增 `--no-show` 批量模式；支持棋盘格。
- 标定板：8×11 内角点，方格 30mm。

### 5. Aimer
- `tasks/auto_aim/aimer.cpp`、`aimer.hpp`
  - 延时补偿由“只看自旋 vyaw”改成“**视在角速度**”：`omega_apparent = |中心方位角速度| + |vyaw|`，阈值 `apparent_speed_threshold`（默认 2.0 rad/s）。
  - 暴露 `select_mode`（none/straight/spin），供日志显示选板策略。
  - （`_v2` 原有：线性 `pitch_offset` near/far、`min_spin_speed`、前哨站 `|delta|` 最小 选板。）

### 6. 配置（configs/sentry.yaml）
- 内参：`camera_matrix`（fx≈1817，cx≈756，cy≈560）、`distort_coeffs`（重投影 ~0.39px；`configs/sentry.yaml` 注释写 0.1833px，两者待核对）。
- 外参：`R_camera2gimbal`（理想）、`t_camera2gimbal`（相机相对俯仰中心 P：0.190, 0.050, 0.000 m）。
- `bullet_speed_default: 20`（下位机未给弹速时）。
- 瞄准：`yaw_offset`、`pitch_offset`、`comming_angle/leaving_angle`。
- 延时：`high_speed_delay_time: 0.026`、`low_speed_delay_time: 0.015`、`apparent_speed_threshold: 2.0`。
- `plotter_host: 192.168.1.230`、`plotter_port: 9870`。

### 7. 系统/部署
- udev：`/etc/udev/rules.d/99-rmpp-cdc.rules` → `1209:0001` interface 00 → `/dev/c_board`（0666）。
- 脚本：`start.sh` / `stop.sh` / `watchdog.sh` / `autostart.sh`。
- 关闭：`NetworkManager-wait-online`、`fwupd`（mask）；NoMachine `EnableAudio 0`（关麦克风）。

### 8. 另一台机（potential-i5-1235U, 192.168.1.155）
- 装依赖、OpenVINO 2024.6、MVS(~mvs412)、libceres-dev、intel-opencl-icd。
- 同步工程并编译 `sentry_minipc` 及标定工具。
- **注意**：该机标定需按本机相机/安装重做（当前配置来自 jellysentry）。

## 已知问题 / 待办
- 高速小陀螺：云台跟随带宽不足（`imu-cmd` 在 50–100°/s 约 -3.6°），主要受下位机云台环/带宽限制。
- 选板可能选到偏/侧棱的板（受击面小）：可改为“命中时刻真实受击面最大”的选择。
- 弹速目前默认 20；最好由下位机发真实弹速。

## 2026-11-23 ~ 25（补充）

> 综合记录见 `docs/ai_changes.md`。

- **手眼**：handeye3–10 重采；修正曝光/增益（`gain 30` 无效），剔除窄姿态；采用 handeye9（17 帧，R 偏差 yaw −0.34°/pitch +2.95°/roll −0.29°，`t=[0.19272,0.06053,0.00981]`）。相机与炮口同高，`t_z` 与“弹从原点”互相抵消，单独补 `t_z` 会打高。
- **Aimer**：隔项差/超前/`yaw_scale`/muzzle/MPC 实验后回退 baseline（`a92bbdc`），`use_mpc: false`。
- **调参**：yaw −0.7、pitch −1.0、左右 0（`cc82e3b` → `1997121`）；曝光 8 / 增益 10。
- **白平衡**：去掉白平衡——删除软件 `wb_gains` 逐通道乘法（`io/hikrobot`、`io/camera`、`configs/sentry.yaml`），硬件 `BalanceWhiteAuto` 改 `OFF`。原因为固定软件增益有 CPU/延迟成本且与相机自动 WB 叠加。
- **相位/延迟**：75rpm 相位 ≈ −75° → 等效延迟 ≈160ms；停稳 104Hz 跟随正常（+0.11°）。需求：60rpm `τ≤48ms`（w/r=0.3）。见 `/home/singer/响应指标.md`。
- **协议**：新 A1 17B / A2 24B（CRC 含帧头、pitch 下正、四元数上行）在 `.155` 编译；`.154` 因板子仍旧 A5 已回退。板子实测仍发 `A5 5A`（384 帧校验，A2 0 帧）。
- **1235U**：NoMachine/Xorg 自动登录、WiFi 省电关闭、`stream_udp`/`recv_stream`、海康 udev/USB 复位；无板时虚拟串口检测-only。
- **仓库**：`sp_cdc`（公开）协议文档 + 全量源码（`ee46a84`、`d0d5c0e`）。

## 2026-11-25 Web 平台

- 自瞄后端仿真接入车端火控：合成灯条角点经 `Solver → Tracker → Aimer → Shooter`（新增 `web/sim/aim_backend.cpp`）得到跟踪、选板、云台指令和开火判定，取代简化 EKF；云台跟随 Aimer 指令，开火驱动仿真弹丸并统计命中。后端参数侧栏改为车端自瞄参数（跟踪器、选板、瞄准与延迟补偿、开火判定，键名单位同 `configs/sentry.yaml`）和虚拟云台动力学（新增固有频率、阻尼比），应用即重建对应模块；仿真参数单独维护在 `configs/sim_aim.yaml`（同 sentry.yaml 键名，保存保留注释，可从 sentry.yaml 导入草稿）；`serve.py` 端口���占用时提示查看占用进程。新增「开火诊断」曲线、火控事件、发射机构仿真参数（弹速、拨弹频率、散布、枪管偏差）。去掉合成回放选板 / 标记 / 评分三组占位参数。
- 仿真和实车共用时间轴旁的 10 / 30 / 60 s 控件，按数据源分别记忆；仿真启动与应用参数独立。
- 后端侧栏可编辑虚拟云台延迟、角加速度；支持草稿、应用、保存、重载和启动默认文件。相机高亮、时间轴事件与曲线共用选帧，回放调节独立于跟随控制。
- 后端参数分组折叠，桌面位于回放时间轴和两张曲线左侧，窄屏排在曲线上方。观测配置分开手动应用、写入文件和从文件重载，保留仿真参数和回放的独立状态。
- 快捷台四个云台方向使用相同字号、字重；偏航和俯仰读数可单轴就地输入，留空或取消时保持原位。「跟随自瞄」移至快捷台。
- 快捷台的平移速度与旋转速度直接生效，云台用四向摇杆和独立的 rad/s 转速；指定绝对角度时可留空一个轴。运动预测左轴为米，右轴为 rad/s，两轴可独立缩放。
- 仿真参数固定在设置页，限当前会话；相机集中设置画幅、视场、采样帧率（默认 249.1 fps）和角点噪声，云台姿态噪声由数值启停。
- 新增 WSL 离线场地回放、云台响应页与本地 C++ 仿真后端、视觉观测页（合成相机装甲板标记、3D 场地、EKF 示意图同步回放）。

## 2026-11-26（web-sim 分支，AI 主导改造）

### C++ 重构（提交 e1251ac）
- 通信：删除 cboard/gimbal/mavlink/ros2/dm_imu/mindvision/socketcan，只保留 CDC（io/minipc）；串口未接时降级为警告，程序不退出
- 识别：统一 `auto_aim::YOLO`，自动识别深大 V5（25200×22）/ V8（21×6300）输出形状；居中 124 灰填充；`device: AUTO`（OpenVINO，有 GPU 则加速）
- 新增 `auto_aim::Backend` 共享火控类（Solver→Tracker→Aimer→Shooter），车端与仿真后端共用
- 新增 `tools::DebugLink`（127.0.0.1 TCP，单客户端，按需连接）
- `sentry_minipc.cpp` 完整改写：光流图像-IMU 对齐、云台测试、实时画面流、标定抓拍、热切换模型/配置
- 新增有效弹速区间（`bullet_speed_min/max/default`）；深大 V5n/V8n 模型已验证
- 删除多余 src/、tests/、assets/、configs/ 文件；能量机关保留但不编进主程序

### Python Web 服务（提交 a6119eb）
- `web/serve.py` 完整改写：双源（仿真 + 实车），/api/sim/* /api/live/* /api/params/* /api/calibration /api/system
- 新增 `web/live.py`：DebugLink 客户端，按需连接，会话状态断线重发
- 新增 `web/calibration.py`：棋盘格内参标定 + 手眼外参标定，写入配置文件
- 新增 `web/params.py` / `configs.py`：BACKEND/FRONTEND/SYSTEM_GROUPS 参数管理，热重载，默认配置指针
- 新增 `web/system.py`：systemd 服务状态、重启服务/小电脑
- 新增 `scripts/sp.sh` + systemd 服务（sp-aim + sp-web）
- 删除旧 web/aim_params.py、observation.py、observation_profiles.py 等

### 前端 JS/CSS（提交 206d03c ~ ee523e3）
- 新增「相机标定」选项卡（棋盘格抓拍→内参→手眼→写入）
- 新增「系统设置」选项卡（模型/设备/串口参数，系统状态，重启按钮）
- 识别参数侧栏（detector/ROI/相机）+ 配置文件选择 / 设为默认
- 自瞄参数面板动态构建（服务端 schema），import 车端配置
- 实车画面轮询（/api/live/image → canvas）
- 仿真设置补全相机安装偏移、弹丸物理字段；弹丸改为绿色
- 云台测试 UI（阶跃/正弦，仿真 + 实车双源）
- 快捷台命中散点画布 + 累计统计；批准开火按钮状态样式
- 拨弹频率、上报弹速移入快捷台；参数分组默认收起；数据源选择器醒目化
- 回看窗口改 10/30/60 s；运动预测默认勾选转速（spin_rad_s）
- 删除旧 calibration/ 命令行工具（网页标定替代）

### 文档与构建（提交 f75befe）
- `web/build.py` 补充 `observation_calibration.js`、`observation_system.js`、`observation_frontend_profile.js` 到复制列表，修复构建后三文件缺失导致页面 404 的问题
- README 更新「脚本管理」和「自启动」节为 `scripts/sp.sh` 用法，删除已不存在的 `start.sh`/`watchdog.sh`/`autostart.sh` 描述；「直接运行」节替换为 DebugLink 说明；删除旧 UDP 遥测联调节；修正 `observation_sim.yaml` → `sim_settings.yaml`、回看窗口 5/15/30 → 10/30/60 s、probe 脚本路径
- `docs/deployment_notes.md` §1 和 §5 更新为 `scripts/sp.sh install` systemd 方案
