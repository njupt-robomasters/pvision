# Changelog

本文件记录项目的所有重要改动。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 工作区分为自瞄前端、下位机通信、自瞄后端（默认）、仿真设置、云台响应测试、系统设置，页头统一切换数据源与参数文件。
- 页头参数栏：选择参数文件、应用到内存、保存到文件、重新加载、设为默认；没有新改动时对应按钮置灰。
- 下位机通信页：串口设备与弹速区间、IMU 三维姿态（可拖动旋转、视角复位）、下位机上报四项与接收频率。
- 云台响应测试：指令角与实际角曲线；阶跃给出延迟、上升时间、超调、稳态误差，正弦给出幅值比、相位差与等效延迟，扫频按五个频点给出幅值比与相位差。
- 云台响应测试合格线：阶跃的上升时间、超调、稳态误差各给上限，超限标红；改上限立即重判，不必重测。
- 串口设备候选列表按 `/dev/c_board`、`/dev/ttyACM*`、`/dev/ttyUSB*`、`/dev/serial/by-id/*` 枚举，可点选也可手输。
- 仿真控制台常驻浮窗：目标车辆驾驶、虚拟云台、发射机构与弹道散布，可拖动与缩放。
- 弹道散布面板：命中与脱靶按板面坐标落点，随时间淡出，附累计发射 / 命中 / 脱靶与命中率统计。
- 虚拟云台响应模型：纯延迟 + 两轴最大角加速度 + 二阶响应，默认延迟 0、最大角加速度 125 rad/s²。
- `/api/live/image` 返回 `X-Frame-Time` 与 `X-Frame-Scale`，画面与遥测按时间戳对齐。
- 回看历史由网页端记录：打开网页、切换数据源、点「回到实时」都从当前时刻开始记录，不再整段拉取服务端历史。
- `debug_link_test`：DebugLink 的 Unix 套接字自检（命令上行、遥测下行、路径占用与残留清理），不需要车端硬件。
- 网页实时通道 `/ws`：一条 WebSocket 承担仿真帧、实车遥测与实车画面的推送，以及仿真 / 实车实时命令的上行；服务端按订阅定时推送，网页不再轮询。

### Changed

- `tools::DebugLink` 改为 Unix 域套接字（配置项 `debug_port` → `debug_socket`，默认 `/tmp/pvision.sock`），车端不再监听 9871 端口；`web/serve.py` 的 `--car-port` 相应改为 `--car-socket`。
- 遥测改为服务端推送：`/api/sim/session`、`/api/live/telemetry`、`/api/live/image` 不再由网页轮询，仿真命令与实车命令也从 WebSocket 上行；参数文件、标定、系统操作仍是 HTTP 接口。
- 旧命名清理：注释与文档里的 `sentry_minipc`、`sentry.yaml` 改为现行文件名 `pvision`、`configs/real.yaml`。
- 仿真辅助目标 `libcamera_rig.so` 改由 CMake 产出，`web/build.py` 只搬前端资源，不再直接调用 g++。
- 装甲板 PnP 尺寸（灯条长 56 mm、大小装甲板宽、后仰 15°）收进 `tasks/auto_aim/armor_model.hpp`，`Solver` 与仿真合成检测共用一份；仿真通过 `pvision_sim` 的 `model` 命令读取，不再在 `web/sim/world.py` 另抄。
- 仿真推理进程改由 CMake 产出 `pvision_sim`，与实车 `pvision` 链接同一份 `tasks/auto_aim` 与 `tools`。
- 偏航与俯仰补偿统一为两点标定：各给近点、远点距离与补偿量，按目标水平距离线性插值。
- 弹速只保留有效区间 20 ~ 25 m/s，上报值超限按端点钳位，取消备用弹速。
- 相机安装参数并入「相机」分组，「装甲板安装」独立成组。
- 识别模型并入「识别网络」分组，自瞄前端顺序为 相机 → 识别网络。
- 仿真参数与车端参数合到同一个文件：仿真源的文件（默认 `configs/sim.yaml`）末尾多一段仿真环境参数，实车文件不含这些键；网页参数下拉按数据源分别列出。
- 仿真参数的「应用 / 保存到文件 / 重新加载」并入页头参数栏，仿真设置页不再有自己的按钮和状态位。
- 参数文件统一放 `configs/`，默认项登记 `configs/system.yaml`。
- 前端脚本由 `web/observation*` 改为 `web/pvision*`。
- 回看期间网页停止记录新帧，时间轴与进度条固定；点「回到实时」清空缓冲重新记录，进度条从零开始。
- 文档重写：README 改为项目介绍，CHANGELOG 改用 Keep a Changelog 结构。

### Fixed

- 页头参数文件下拉点开就收起、且始终显示列表第一项：接口返回的 `path` 改为仓库相对路径（原先与候选同表比较不上），展开下拉只重扫磁盘，选项集合不变时不重建、不禁用控件。
- 下位机串口的候选设备从未出现：datalist 在输入框尚未入文档时就挂载，挂载动作被丢弃；改为入文档后再挂，并在建字段时就取一次设备列表。
- 下位机通信的两个折叠组展开时箭头不旋转，补齐 `#link-parameters` 的旋转规则。
- 「云台响应测试」「系统设置」的卡片比页头参数栏右缩 16 px，去掉 `.settings-page` 的内缩。
- 仿真「复位」后仍在运行，改为复位即停止，时间轴归零。
- 页签切换不再写地址栏 hash，刷新也不再按 hash 跳页。
- 数值单位统一跟在数值后（`12.3 ms`、`0.75 m`、`1.283 rad`），不再放在名称所在的格子里。
- DebugLink 的客户端连接与断开改记 debug 级，只进日志文件；网页按需连接时空闲断连不再在控制台成对刷屏。
- 队列阻塞取帧导致无相机时 Ctrl+C 无法退出，改用限时取帧并在信号处理后正常析构。
- 参数接口尾部斜杠返回 500、仿真字段描述契约不一致导致页面完全不渲染。
- 仿真页 3D 场地预览首帧空白，需滚轮后才绘制。
- 下位机 100 ms 无上行帧时不再运行自瞄算法，只下发不控制、不开火的指令；串口设备改动后由读线程重开，不必重启服务。
- 实车遥测的 `latest` 与网页新增的最新帧字段重名，后者改为 `latest_id`，避免实车数据被顶掉。
- 仿真出膛速度只留一个均值：它同时作为下位机上报给视觉的弹速，`bullet_speed_sigma_m_s` 的随机量只作用于弹丸，不进上报值。
- 仿真参数标签不再标注「默认 X」：默认值随保存变化，相机分组改为列出 MV-CS016-10UC 的标称参数。

### Removed

- 仿真「外参取真值」开关：不再支持用配置文件外参练习手眼标定，外参一律取仿真安装真值。
- 快捷控制台的「上报弹速」输入，只保留拨弹频率与弹着点。
- `configs/sim_settings.yaml` 与 `web/serve.py --sim-settings`：仿真参数并入仿真源的配置文件。
- 「自瞄控制开火」开关：开火始终由 Shooter 的容差判定决定。
- 仿真页重复维护的仿真火控参数面板。
- 识别模型设置中的颜色顺序选项，颜色顺序在代码内固定。

## [0.2.0] - 2026-11-25

### Added

- CDC 通信：固定长度帧，CRC-16/MODBUS，100 ms 超时断连，串口默认 `/dev/c_board`。
- 哨兵主程序 `pvision`：相机 → YOLO → Tracker → Aimer/Shooter → CDC，1 Hz 日志与逐帧 CSV。
- Web 调试台：实车遥测、仿真场景、参数分组编辑、棋盘格与手眼标定。
- DebugLink 遥测通道，调试台未连接时车端自动跳过编码。
- 前哨站三块装甲的高度布局识别（6 种排列，每块观测满 3 次完成）。
- `io/command.hpp` 的 `sanitize()`：非有限值或「未控制却开火」一律替换为不控制、不开火。

### Changed

- 小陀螺判定改用 `|ekf_x[7]| <= min_spin_speed`，此前误用半径索引。
- 图像中心由写死的 1440×1080 改为归一化坐标。
- `pitch_offset` 支持标量或 `near`/`far` 两点，启动时校验并拒绝非法值。
- 构建切换 Ninja + ccache + mold，增量编译显著加速。

## [0.1.0] - 2026-11-20

### Added

- 从 [sp_vision_25](https://github.com/TongjiSuperPower/sp_vision_25) `bd9f5e7` 移植到哨兵车型。
- 相机驱动：海康 MVS、USB 相机、录像回放。
- 离线测试：选板、补偿插值、前哨站布局、分辨率缩放、命令安全、手眼变换。

[Unreleased]: https://github.com/TongjiSuperPower/sp_vision_25/compare/main...HEAD
[0.2.0]: https://github.com/TongjiSuperPower/sp_vision_25/releases/tag/v0.2.0
[0.1.0]: https://github.com/TongjiSuperPower/sp_vision_25/releases/tag/v0.1.0
