# 与同济 sp_vision_25 原版的差异登记

本文件登记所有**改变原版行为**的地方：观测器（tracker / target / EKF）、解算（solver / 装甲模型）、
识别器（yolo / 分类网络）、瞄准与开火（aimer / shooter / planner）、通信与相机、进程结构与 Web。
结构重排、命名、注释这类不改变行为的整理不必登记，只在 `CHANGELOG.md` 记一条。

使用规则：

- 改动上述任一模块的行为时，同一次提交里在本文件补一条，写清**文件、改了什么、为什么、验证状态**。
- 每条带日期与提交号；验证状态写实测（附命令或数据）、仅编译、未验证三者之一。
- 与上游逐字节相同、只是「看起来不同」的（常量搬到新头文件、函数改名），单列在「无行为差异」段，避免反复核对。

对照基线：上游 <https://github.com/TongjiSuperPower/sp_vision_25> 的 `bd9f5e7`；
本地对照副本在 `agents/tmp/sp_vision_ref/`（临时目录，可能被清空，需要时重新 clone）。

## 观测器：EKF / tracker / target

### 无行为差异（2026-11-27 核对）

`tasks/auto_aim/target.cpp`、`tasks/auto_aim/tracker.cpp`（滤波部分）、`tools/extended_kalman_filter.*`、
`tools/math_tools.*` 与上游 `diff` 为空。状态量 `[x vx y vy z vz a w r l h]`、F/Q、`h_armor_xyz`、
`h_jacobian`、`R_dig` 前四项、状态机、发散与收敛判据全部沿用原版。

`tracker.cpp` 唯一删除的是全向感知分支（`omniperception::DetectionResult` 重载、`switching` 状态），
因为本车没有全向相机；主相机通路的滤波链路未动。

### 2026-11-27 朝向观测门控与侧视加权（`target.cpp`、`armor_model.hpp`）

- 改动（`Target::update_ypda`，`R_dig` 组装之后）：
  1. **门控**：`update_count_ > 3` 之后，观测朝向与预测朝向（`ekf_.x[6] + id·2π/armor_num_`）相差超过
     `YAW_OBSERVATION_GATE_RAD = 1.0 rad` 时，把 `R_dig[0]` 置 `1e6`，本次更新只信位置、不信 yaw。
  2. **侧视加权**：按「视线与板法线的夹角」连续放大朝向观测方差，`R_dig[0] /= max(0.04, cos²θ)`，
     其中 θ 用**预测朝向**与视线的夹角（观测本身可能是镜像解，用它判断会把权重算反）。
- 原因：装甲板接近侧视时朝向解不唯一，单帧观测会跳到镜像解。未改前仿真实测（6 rad/s、角点噪声 0.5 px、
  249 Hz）转速估计标准差 1.19，`w` 每隔约 0.7 s 从 6.2 掉到 0.7 再花约 0.3 s 爬回；同期 EKF 角度状态
  单帧跳变 1.2~3.1 rad，说明是观测跳变，位置状态本身没有错。
- 验证状态：仿真已实测（见下表），实车未验证。仿真数据来自 `agents/tmp/ekf_spin/` 的两个脚本。

| 条件（真值 / 角点噪声） | 改动前 均值 / 标准差 | 改动后 均值 / 标准差 |
|---|---|---|
| 3 rad/s / 0.5 px | 未测 | 2.998 / 0.236 |
| 6 rad/s / 0.5 px | 5.34 / 1.19 | 6.000 / 0.137 |
| 6 rad/s / 0 px | 6.000 / 0.123 | 6.000 / 0.123 |
| 8 rad/s / 1.0 px | 未测 | 8.001 / 0.134 |
| 10 rad/s / 0.5 px | 9.40 / 1.69 | 9.999 / 0.091 |

（统计窗口为收敛后 12 s，约 2700 帧；标准差为总体标准差。）

复现命令（WSL，仓库根目录）：

```bash
python3 -X utf8 agents/tmp/ekf_spin/spin_measure.py 12 6 0.5   # 秒 真值rad/s 角点噪声px
python3 -X utf8 agents/tmp/ekf_spin/spin_dump.py 10 6 0.5 /tmp/spin.csv
```

同一套脚本可对比门控前后：改 `armor_model.hpp` 里的门限或在 `target.cpp` 注释掉那三行，重编 `pvision_sim` 即可。

## 解算：solver / armor_model

- `tasks/auto_aim/armor_model.hpp`（新增）：装甲板 PnP 尺寸常量（灯条长 56 mm、大板宽 230 mm、
  小板宽 135 mm、15° 后仰）从 `solver.cpp` 搬到这里，供解算与仿真合成检测共用。
  `solver.cpp` 相应改为引用常量，**数值与行为不变**。
- 同一文件新增 `YAW_OBSERVATION_GATE_RAD`，见上一节。
- `Solver::solve` 仍是 `cv::SOLVEPNP_IPPE` + `optimize_yaw` 全局搜索（140° 窗口、以云台朝向为中心），
  与原版一致。

## 识别器：yolo / 分类

- `tasks/auto_aim/yolo.cpp`、`yolo.hpp`（**重写**）：原版按 `yolo_name` 选 `yolos/yolov5|v8|11` 三套实现，
  现改为单文件 OpenVINO 推理，跑深大 RobotPilots 开源的装甲板四点模型：
  - 按输出形状自动区分契约：V5 输出 `N×22`（0-7 四点、8 目标置信度 logit、9-12 颜色、13-21 九类）；
    V8 输出 `21×N`（0-3 颜色、4-12 九类、13-20 四点），置信度取最大类别分。
  - 四点顺序统一为左上、左下、右下、右上；预处理居中 letterbox、填充 124、BGR→RGB、/255，与深大部署库一致。
  - `device` 支持 `AUTO|CPU|GPU`；`model_confidence`、`color_order`、`use_roi`、
    `use_traditional`（传统灯条二次修正角点）从 yaml 读取并在构造时校验。
  - 删除上游 `tasks/auto_aim/yolos/`（三套模型实现）与 `multithread/`（多线程调度，改由 `backend.cpp` 承担）。
- 分类：`classifier.cpp` 用 `assets/tiny_resnet.onnx` 做传统方法的数字分类（原版同路径，未改算法）。

## 瞄准与开火：aimer / shooter / planner

- `aimer.cpp` / `aimer.hpp`：
  - `yaw_offset` 改为与 `pitch_offset` 相同的 near/far 两点标定（按目标水平距离线性插值，超出取端点）；
    原版只有 pitch 是两点，yaw 是单标量。标量写法仍然兼容，行为与原版一致。
  - 删除原版的 `left_yaw_offset` / `right_yaw_offset`（左右枪口分别偏置）与对应分支。
  - 延迟补偿按「视在角速度 = 车心方位角速度 + |自旋|」选高速/低速两档，阈值可由
    `apparent_speed_threshold` 配置（缺省取 `decision_speed`）。原版用 `decision_speed` 与带符号的 `ω` 比较。
  - 选板：`comming_angle` / `leaving_angle` / `min_spin_speed` 与 `lock_id_` 逻辑为本地新增。
- `shooter.cpp`：去掉 `auto_fire` 开关，开火只看 `command.control` 与容差。
- `planner.cpp`：复用 `Aimer` 的两点补偿（`Aimer offsets_` 成员）；`plan()` 接收时间戳 `t` 而不是取 `now()`；
  删除弹速非法时静默改成 22 的分支。当前 `use_mpc: false`，MPC 不在实车通路上。

## 通信与相机

- `io/minipc/`（新增）：USB CDC 帧协议（A1/A2），替代原版 `io/cboard`（旧 A5）、`io/dm_imu`、
  `io/gimbal`、`io/mavlink`、`io/mindvision`、`io/ros2`、`io/socketcan`，上述目录均已删除。
  协议原文见 `agents/reference/protocol.md`。
- `io/hikrobot/`：关闭自动白平衡（原版 `CONTINUOUS`）并删除软件白平衡增益；`read()` 改为带超时返回 `bool`，
  无相机时主循环不会被堵死；重连等待 100 ms → 1 s。
- `io/usbcamera/`、`io/camera.*`：按项目需要保留/调整，用于免驱相机与录像回放。

## 进程结构与 Web

- `src/pvision.cpp` + `tasks/auto_aim/backend.*`（新增）：`Solver → Tracker → Aimer/Planner → Shooter` 收敛为一个
  `Backend` 类，车端与网页仿真共用同一份火控代码；原版 `tasks/auto_aim/multithread/` 的多线程编排不再使用。
- `web/`（全新）：调试台（自瞄前端、下位机通信、相机标定、自瞄后端、仿真设置、云台响应测试、系统设置），
  Python 只做网页服务与只读遥测，算法全在 C++。
- `web/sim/`：合成相机 + 虚拟云台 + 弹道，反向调用同一个 `Backend`。
- 仿真专用参数（弹丸物理、枪管角度/位置偏差、装甲安装尺寸等）只在 `configs/*.yaml` 的仿真段生效，
  车端按名取键，不读这一段。

## 待验证

- 朝向观测门控：仿真实测通过（见上），上车需在小陀螺上对比门控前后的转速读数与命中。
- 深大模型识别：`use_traditional` 的灯条修正、ROI 裁切坐标、颜色顺序需上车核对。
- hikrobot 关自动白平衡：`7281f43` 未上车验证。
