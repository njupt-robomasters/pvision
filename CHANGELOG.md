# Changelog

本文件记录项目的所有重要改动。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 页面拆分为自瞄后端、自瞄前端、仿真设置、标定与测试、系统设置五个工作区，页头统一切换数据源。
- 仿真控制台常驻浮窗：目标车辆驾驶、虚拟云台、发射机构与弹道散布，可拖动与缩放。
- 弹道散布面板：命中与脱靶按板面坐标落点，随时间淡出，附累计发射 / 命中 / 脱靶与命中率统计。
- 虚拟云台响应模型：纯延迟 + 两轴最大角加速度 + 二阶响应，默认延迟 0、最大角加速度 125 rad/s²。
- `/api/live/image` 返回 `X-Frame-Time` 与 `X-Frame-Scale`，画面与遥测按时间戳对齐。

### Changed

- 仿真推理进程改由 CMake 产出 `pvision_sim`，与实车 `pvision` 链接同一份 `tasks/auto_aim` 与 `tools`。
- 偏航与俯仰补偿统一为两点标定：各给近点、远点距离与补偿量，按目标水平距离线性插值。
- 弹速有效区间改为 20 ~ 25 m/s，备用弹速 23 m/s。
- 相机安装参数并入「相机」分组，「装甲板安装」独立成组。
- 文档重写：README 改为项目介绍，CHANGELOG 改用 Keep a Changelog 结构。

### Fixed

- 队列阻塞取帧导致无相机时 Ctrl+C 无法退出，改用限时取帧并在信号处理后正常析构。
- 参数接口尾部斜杠返回 500、仿真字段描述契约不一致导致页面完全不渲染。
- 仿真页 3D 场地预览首帧空白，需滚轮后才绘制。

### Removed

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
