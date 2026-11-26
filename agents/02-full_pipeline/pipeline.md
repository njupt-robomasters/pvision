# 自瞄链路与关键约定

依据 2026-11-25 的 `main`（`7281f43` + 未提交的文档修改）读代码整理。

## 主程序 `pvision`

单线程循环，`src/pvision.cpp:140` 起：

1. `camera.read(img, t)`：海康取图线程打时间戳 `now()`（`io/hikrobot/hikrobot.cpp:119`），晚于曝光时刻
2. `minipc.q()`：取最新四元数，**没有按 `t` 插值**（对比上游 `src/standard.cpp:59` 的 `cboard.imu_at(t - 1ms)`）
3. `solver.set_R_gimbal2world(q)`
4. `tracker.set_enemy_color(...)`：由下位机 `is_red` 决定，己方红则打蓝
5. `yolo.detect(img)` → `tracker.track(armors, t)`
6. 弹速为 0 时用 `bullet_speed_default`
7. `use_mpc` 时走 `Planner::plan`，否则 `Aimer::aim` + `Shooter::shoot`
8. `minipc.send_auto_aim(control, yaw°, pitch°, shoot, distance)` 发 A1
9. 遥测：每帧 JSON 经 UDP 发到 `plotter_host:plotter_port`（PlotJuggler）；逐帧写 `logs/aim.csv`；1 Hz 日志

## 模块与参数位置

| 模块 | 文件 | 关键参数（`configs/real.yaml`） |
|---|---|---|
| 相机 | `io/camera.cpp`、`io/hikrobot/` | `exposure_ms`、`gain`、`rotate_180`；白平衡固定 OFF |
| 通信 | `io/minipc/`，协议 `agents/reference/protocol.md` | `com_port`；超时 100 ms 判断 `conn` |
| 识别 | `tasks/auto_aim/yolo.cpp`、`yolos/yolov5.cpp` | `yolo_name`、`yolov5_model_path`、`yolov5_color_order`、`device`、`min_confidence`、ROI |
| 解算 | `tasks/auto_aim/solver.cpp` | 内参、`R/t_camera2gimbal`、`R_gimbal2imubody` |
| 追踪 | `tasks/auto_aim/tracker.cpp`、`target.cpp` | `min_detect_count`、`max_temp_lost_count`、`outpost_max_temp_lost_count` |
| 瞄准 | `tasks/auto_aim/aimer.cpp` | `yaw_offset`、`pitch_offset`（标量或 near/far）、`comming/leaving_angle`、延时补偿、`min_spin_speed`、`apparent_speed_threshold` |
| 开火 | `tasks/auto_aim/shooter.cpp` | `first/second_tolerance`、`judge_distance`、`auto_fire` |
| MPC | `tasks/auto_aim/planner/`（tinympc，100 步 × 0.01 s） | `use_mpc`、`fire_thresh`、`max_*_acc`、`Q/R` |

## 约定

- EKF 状态：`x vx y vy z vz a w r l h`（`tasks/auto_aim/target.cpp:51`），`ekf_x[7]` 是自旋角速度 rad/s
- 参数只在构造时读一次；改参数需要重启（热更新属于平台线 Phase 1）
- 内部角度用 rad；协议和日志用 deg。A1 的 pitch 向下为正，与视觉内部一致，直接发送
- 前哨站 leaving 角写死为 30°（`tasks/auto_aim/aimer.cpp:286`）；`OUTPOST_RADIUS = 0.2765`（`target.hpp:19`）
- 外参：相机与炮口同高，单独补 `t_z` 会打高（`agents/reference/ai_changes.md` 2026-11-23）
