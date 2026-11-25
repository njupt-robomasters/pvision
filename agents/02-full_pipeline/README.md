# 02 全流程：实车 + 仿真自瞄（2026-11-26 起）

用户原始需求较长，按条目整理在下方「需求清单」。基线提交 `ccc011c`（改动前的仿真火控工作）。
上下文被压缩后，从「进度」一节继续，不必重读整个仓库。

## 已确认的决定（2026-11-26 用户答复）

- 相机：保留海康 MVS + USB 免驱相机；删除迈德威视
- 通信：只留 CDC（`io/minipc`，协议见 `users/minipc_protocol.md`）；两台车都走 CDC；删除 cboard/gimbal/mavlink/ros2/dm_imu/socketcan 及原作者全部其他主程序
- 能量机关 `tasks/auto_buff`：保留代码和模型，不编进主程序（库与 auto_buff_test 仍编译）
- 识别：只保留 yolov5 解析器 + 传统灯条修正；另新增深大 V8（21 通道）解析器（用户追加要求）
- 推理设备：配置 `device` 默认 `AUTO`（OpenVINO 自动选 GPU，无则 CPU），设置页可手动 CPU/GPU
- 新增「系统设置」选项卡：模型切换、串口设置、重启服务、重启小电脑
- 用户要求省 token：规划写在本文件，阶段完成即更新

## 深大模型核对结论

- 来源：<https://github.com/SZURPVision/26_NNDeployment_Lib_and_Detection_Models>（MIT）
- `assets/szu_v5n.{xml,bin}` 与深大 `Infantry-v5n-Release-20260725` md5 完全相同，已在用
- V5：输入 1×3×640×640，输出 25200×22：0-7 四点 xy、8 目标置信度（logit，需 sigmoid）、9-12 颜色（蓝红白紫，已 sigmoid）、13-21 九类（已 sigmoid）
- V8：输入 1×3×480×640（H×W），输出 1×21×6300（按列）：0-3 颜色、4-12 类别、13-20 四点；置信度 = 最大类别分；无 5 号步兵、无紫色
- 四点顺序：左上、左下、右下、右上；车端 Armor 需要 左上、右上、右下、左下（yolov5.cpp 已按 0,3,2,1 重排）
- 预处理：等比缩放、居中填充 BGR(124,124,124)、BGR→RGB、/255
- 类别：0 哨兵 1 英雄 2 工程 3/4/5 步兵 6 前哨站 7 基地底部 8 基地顶部（车端 8 → not_armor）
- 颜色差异：旧记录中「0526 模型」是 红蓝灰紫；深大 2025/2026 两个模型都是 蓝红白紫。配置 `color_order` 按模型写

## 架构

- 车端 C++ `sentry_minipc`：主循环 + `DebugLink`（127.0.0.1 TCP，单客户端；无人连接时不编码、不发送）
  - 上行：每帧 JSON 遥测；按需 JPEG 画面（限帧率）；标定抓拍原图 + 四元数
  - 下行：重载参数（与仿真后端同一 `config <path> <rebuild>` 机制）、敌方颜色覆盖、云台测试信号、抓拍
- 火控链路抽成共享类（`tasks/auto_aim/backend`），仿真 `web/sim/aim_backend.cpp` 与车端共用；含 MPC 可选
- Python `web/serve.py`：仿真源 + 实车源（连 DebugLink，5 s 无人轮询即断开）；参数状态在服务端，换浏览器保留，重启恢复文件值
- 默认配置指针：`configs/default_config`（一行路径），启动脚本和网页「设为默认」共用
- 启停：`scripts/sp.sh {build|start|stop|status|install|uninstall}`，systemd 两个服务（自瞄、调试台）

## 需求清单与进度

状态：☐ 未做 ◐ 进行中 ☑ 完成

### 一、仿真优化
- ☑ 弹丸绿色；17 mm 弹丸参数（质量、直径、阻力系数、空气密度）放仿真设置，含空气阻力（提交 0ac37a1）
- ☑ 「车体与装甲安装」移到仿真设置右栏（提交 f3d5c42）
- ☑ 后端参数里属于仿真的（虚拟云台）移到仿真设置（rig_* 在 rig-fields，已是正确位置）
- ☑ 快捷台「跟随自瞄」美化 + 「批准开火」按钮（提交 3351fd0）
- ☑ 快捷台命中位置渲染（板面散点）+ 命中率统计（累计，可清零）（提交 d1e4c5e）
- ☑ 所有参数分组默认收起（提交 68968e6）
- ☑ 诊断/后端不放仿真特有数据（命中、脱靶已在快捷台散点，fire-plot 仍在但记录非仿真特有的瞄准误差）
- ☑ 回看时冻结时间轴；窗口 10/30/60 s，默认 30 s，服务端最多存 60 s（提交 2f80fbc）
- ☑ 运动预测默认勾选转速（spin_rad_s；提交 2f80fbc）
- ☑ 拨弹频率、上报弹速移到快捷台（提交 ee523e3；物理弹速在 aim.py 已实现）
- ☑ 相机安装偏移（xyz + yaw/pitch/roll）进仿真设置；extrinsic_from_truth 开关
- ☑ MPC 在仿真可配置（参数面板 mpc 分组已含 use_mpc，仿真与实车共用 Backend）

### 二、实车适配
- ☑ 项目清理（C++）
- ☑ 统一 `auto_aim::YOLO`（深大 V5/V8 自动识别）；居中 124 填充；`device: AUTO`；配置键 `model_path`、`color_order`、`model_confidence`
- ☑ io::Camera：海康 + USB + `video`（录像回放）
- ☑ 共享 `auto_aim::Backend`；`tools::DebugLink`；sentry_minipc 改造；弹速有效区间 `bullet_speed_min/max`；串口未接不退出
- ☑ WSL 实测：真实 sentry_minipc + 深大视频，V5/V8 识别、链路、画面流、颜色覆盖、热切换模型均通过；ctest 7/7
- ☑ serve.py 完整重写：仿真 + 实车双源，/api/sim/* /api/live/* /api/params/* /api/calibration /api/system
- ☑ Python 层标定（web/calibration.py）：棋盘格内参 + 手眼外参，一键写入所选配置
- ☑ 参数管理（web/params.py + configs.py）：backend/frontend/system 分组，应用→内存，保存→文件，hot-reload，默认配置指针
- ☑ 实车链路（web/live.py）：按需连接 DebugLink，断开重连并重发会话状态
- ◐ 自瞄前端 JS
  - ☑ workbench.js 路由从 /api/observation/ → /api/sim|live/；API 结构与 sources 字段名对齐
  - ☑ observation.js 全部路由切换，加批准开火/清零统计按钮，实车状态文本更新
  - ☑ observation_aim_profile.js 切到 /api/params/sim/backend，动态构建字段，import 操作读 car 配置
  - ☑ index.html 加「批准开火」「清零统计」按钮
  - ☑ observation_settings.js 加 muzzle_speed_m_s 字段
  - ☑ 系统设置选项卡 UI（observation_system.js：模型/设备/颜色顺序/串口，系统状态，重启自瞄/调试台/小电脑；提交 125f6e1）
  - ☑ 标定选项卡 UI（observation_calibration.js：棋盘格抓拍、内参标定、手眼标定、写入配置；提交 4ed03ef）
  - ☑ 参数选项卡 JS（observation_frontend_profile.js：config 文件选择 + 设为默认 + frontend 分组；旧 UDP 遥测面板移除；提交 03cc32d）
  - ☑ 实车画面轮询（observation.js fetchLiveImage：/api/live/image → createImageBitmap → camera canvas；提交 125f6e1）
- ☑ 诊断选项卡 JS（云台测试 UI 加到 #aim 曲线区底部，提交 b3550d1；光流对齐曲线暂不做）
- ☑ system.py：systemd 状态、重启服务、重启小电脑；scripts/sp.sh：build/start/stop/install
- ☑ 数据源切换醒目化，按钮放大（提交 68968e6）
- ☑ scripts/sp.sh + systemd（sp-aim + sp-web + sudoers）
- ☑ README、CHANGELOG、docs 更新；删除 calibration/（提交 9c239d8）

## 已完成的清理（已提交）

- 删除：io/{cboard,gimbal,mavlink,ros2,dm_imu,mindvision,socketcan.hpp}、tasks/omniperception、tasks/auto_aim/multithread、yolov8/yolo11 旧解析器、多余模型与配置、旧启停脚本、PlotJuggler 布局、src 下除 sentry_minipc 外全部、相关 tests
- Tracker 删全向感知重载与 switching 状态；Aimer 删左右枪偏航；io::Command 删 horizon_distance/ShootMode

## DebugLink 协议（车端 ↔ serve.py，一行一个 JSON，附件跟在含 "bytes" 的行后）

- 下行 cmd：`stream{image,fps,scale,quality,flow}`、`config{path,rebuild}`、`detector{path,camera}`、`enemy_color{value:red|blue|null}`、`capture{id}`、`gimbal_test{mode:step|sine|off,axis,amplitude_deg,frequency_hz,duration_s}`；每条回 `ack{cmd,id,ok,error?}`
- 上行：`frame`（t、fps、infer_ms、loop_ms、image_size、device、config_path、protocol_connected、is_red、bullet_speed_reported、enemy_color、color_source、q_wxyz、gimbal_ypr_deg、armors[]、backend、sent、test、flow_rad?）；`image`（JPEG）；`capture`（PNG + q_wxyz）
- Backend debug：state、select_mode、mpc、gimbal、bullet_speed(_reported/_valid)、observed、command、prediction(11 维)、aim_point、target{x,name,jumped,converged,armors,omega_apparent,threshold,delay_s,distance_m,tolerance_deg,yaw_error_deg?}

## 验证环境

- WSL Ubuntu：有 OpenCV 4.6、Eigen、yaml-cpp、spdlog、fmt、python3 + cv2；无 OpenVINO、无 MVS SDK、无 sudo
- Windows：node 24 + playwright-core + Chrome，用于网页冒烟测试
- WSL 完整编译：`MSYS_NO_PATHCONV=1 wsl -e bash /mnt/e/rm/code/potential/sp_cdc/agents/tmp/refactor/wsl_cmake.sh`（官方 OpenVINO 归档 ~/l_openvino*、海康 SDK 桩 agents/tmp/mvs_stub、nlohmann 头 build/probe-include）；产物 agents/tmp/build-wsl
- 端到端：`agents/tmp/szu/video.yaml`（camera_name: video，深大 armor.mp4）+ `probe_link.py`
- 仿真构建需 `PKG_CONFIG_PATH=$PWD/agents/tmp/pc`（nlohmann_json.pc）
- 脚本在 Git Bash 里没有 python3，用 `wsl -e bash -lc 'cd /mnt/e/rm/code/potential/sp_cdc && …'`
