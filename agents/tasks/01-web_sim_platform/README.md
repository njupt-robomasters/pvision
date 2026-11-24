# Web 调试 + 仿真平台

2026-11-25 建立。正式规划在 `docs/roadmap.md`（人看）；本文件记录需求原话、调研结论和开工前要确认的事项。

## 用户需求（按原话整理）

- 仿真 + 实车 all in web；不再依赖 ROS 和弹窗 GUI
- 仿真地形：平地、RoboMaster 3v3、7v7 场地，带简单的底盘操作；场地有视觉渲染；仿真尽量真
- 云台：电机串级 PID（速度环 PI 串位置环 P）、力矩上限、转动惯量、阻尼；Web 调 PID 页面，配曲线和 3D 显示
- 尝试 MPC 等高阶控制
- Web 分层级逐一核对：标定（标定板或手填参数）、通信协议对齐与收发可视化（四元数 3D 方向）、图像与 IMU 对齐（光流曲线，自动 + 手动）、静止靶 offset（两点或曲线标定）、大小陀螺与云台响应分析、coming/leaving angle 与开火窗口、装甲板旋转模型
- 所有参数热更新，无需重启
- 回放最后 N 秒的图像和曲线；显示我方和对方的位置
- 系统占用诊断、重启等维护功能；按需占用资源，小电脑性能不强
- 手机适配，多选项卡便于维护
- Windows + Ubuntu；Docker；GPU 加速
- 以后考虑前哨站、能量机关
- 清理项目，只保留核心功能
- 用户有时没有机器人，仿真同步做；与实车共用的页面尽量一致；尽量用车上的代码
- 先从识别这一层开始调整

## 调研结论（读代码）

- MPC 已有：`tasks/auto_aim/planner/`（tinympc，100 步 × 0.01 s），`use_mpc: false`；实测高速不开火，怀疑 `fire_thresh: 0.003` 过严
- 现有遥测：每帧 JSON 经 UDP 发出（`tools/plotter.cpp`），可以作为 Web 网关的第一个数据源
- 参数只在构造时读，热更新需要把参数改成每帧读取的快照
- 主循环单线程，没有分段计时；图像与 IMU 没有按时间戳对齐（见 `agents/docs/pipeline.md`）
- 平台相关的移植点见 `agents/docs/platform.md`

## 关键取舍（已写进 roadmap）

- `sp_core`（实时环路）与 `sp_web`（网关）分两个进程，Web 崩溃不影响自瞄
- 仿真图像分三级：S1 几何投影（不需要 GPU，先做）、S2 后端合成图像、S3 回放实拍；three.js 只做给人看的显示
- 云台物理在 C++ 里按 1 kHz 固定步长运行；用实车扫频辨识参数，验收标准是复现 75 rpm 时约 −75° 的相位

## 首个界面检查点（2026-11-25）

平台线从 `main` 的 `3ebf837` 创建 `web-sim` 分支。运行 README 的 WSL 预览命令可复现。`web/build.py` 生成 25 Hz、16 s 的确定性场景，含起止时刻共 401 帧。每帧记录场地 X、Y（m）和底盘朝向（deg，从 +X 向 +Y 为正）。预览运行于本机回环地址，使用 Python 标准库和浏览器 Canvas。

当时在 WSL 构建静态资源，Windows Chrome 在 1280 × 800 和 390 × 844 视口实测时间轴、轨迹与网格图层、窄屏和坏数据反馈。该页面和对应回归已由实时仿真台取代。

## 双轴相机响应检查点（2026-11-25）

用户认可 UI 后保存基线 `f872c91`，并将后端仿真排在场地渲染前面。新页面 `/rig.html` 使用 C++ 后端从零位计算手动阶跃，浏览器渲染支架和相机。每轴独立设角度、固有频率和阻尼比。内部以 rad、1 ms 步长积分，5 s 内每 20 ms 输出一次姿态。旋转矩阵直接调用 `tools::rotation_matrix`，以行序传给浏览器，pitch 正方向向下。

按根 README 启动 WSL 服务。在首版测试相同的 Node 和 Chrome 环境中运行 `node agents/tasks/01-web_sim_platform/rig_smoke.cjs`。相同参数的逐帧结果一致。偏航 40°、固有频率 1.2 Hz 时，阻尼比 0.55 和 1.00 的采样峰值分别为 45.02° 和 40.00°。用例还覆盖参数校验、两轴独立性、网页改参重算、视角切换、姿态回放和窄屏显示。

## 视觉观测工作台

- `/observation.html` 用同一帧索引驱动 704 × 400 像素固定相机、10 × 8 m 示例平地和 EKF 三个视图，25 Hz 共 201 帧。可见装甲板角点由 C++ 几何投影生成。
- 复用 `tools::ExtendedKalmanFilter` 和角度工具。仿真用简化的中心位置与朝向观测模型，`r/l/h` 使用合成固定尺寸。观测缺失时，示意图继续显示 EKF 预测。仿真参数只写本地 YAML。
- 实车只读使用 Plotter UDP。`sentry_minipc` 可显示装甲板数量与坐标、自旋和追踪状态。带有 `x y z a r l h` 的四装甲板调试数据可显示模型。目前的 UDP 不含图像和像素框。
- 当时回归使用 Node + `playwright-core` 环境，实时仿真沿用同一测试入口。
- 2026-11-25：WSL 编译和 Windows Chrome 三页回归通过。默认场景第 75–99 帧（3.00–3.96 s）无标注，EKF 继续预测，第 100 帧（4.00 s）恢复观测更新。保存后重载、1280 与 390 像素宽视口、UDP 仿包接收和 1 s 超时均已测。实车尚未接入；当前开发机未持有 `configs/sentry.yaml` 中已有的 UDP 接收地址。

## 持续仿真与接入边界

`web/sim/world.py` 产生目标车真值、合成装甲板角点和带噪观测。`web/sim/observation.cpp` 独立维护 C++ EKF，只接收中心、朝向、观测状态和采样间隔。`web/sim/session.py` 以所设频率推进（默认 25 Hz），记录最近 30 s；回看使用采样时的真值、估计和诊断数据。控制接口只作用于仿真目标车。实车数据继续由只读 UDP 适配器接收，识别结果沿用源端现有输出。

参考 `wheel_leg_lab` 的 MuJoCo 会话、Three.js 视角和 `terrain.py` 地图契约（本地提交 `3d0f77d`）。本轮的目标为平移、自旋和视觉观测，平地插件以运动学推进；地图与机器人采用相同的米制前、左、上坐标。后续接 3V3 / 7V7 时，场地插件读取 `arenas/` 的 `[material, color, points, faces?]` 数据，渲染与碰撞按同一份几何实现。届时可用 Three.js 渲染该网格，用 MuJoCo 增加碰撞或坡面运动。

在 WSL 启动 `python3 -B web/serve.py --port 8767 --telemetry-port 19870 --observation-config agents/tmp/web_sim/observation_test.yaml` 后，运行 `node agents/tasks/01-web_sim_platform/observation_smoke.cjs`。临时配置目录需存在，`NODE_PATH` 指向 `playwright-core` 安装目录，`CHROME_PATH` 指向 Chrome。

WSL 编译和 Windows Chrome 回归通过，覆盖按键与摇杆、组合旋转、自动模式独立开关、松手与指令超时归零、复位、时间轴与曲线选时、配置重载、只读 UDP 断流。持续运行至 34.64 s 后，后端保留 4.64–34.64 s 共 751 帧。云台响应页回归通过。

## 共享观测台与仿真浮窗

基线提交 `1006a34`。首页按相机主视图、状态与 EKF 侧栏、预测时间序列布局。两种数据源共用预测图、模型和时间轴。`prediction.{x_m,y_m,z_m}` 取本帧更新前的预测，初始化帧留空；`model` 取可用的状态估计。车端当前上报的后验坐标可供模型显示。仿真场地、真值和目标车操控由可收起的浮窗提供，浮窗支持跟车近景和全场视角。

`observation_smoke.cjs` 已在 WSL 后端及 Windows Chrome 上通过，覆盖先验与后验数值区分、按键与摇杆、速度设置、往复换向、配置重载、收起后继续运行、跨源浮窗、视角复位、两个数据源的历史选时、缺字段和断流。实车数据用本机 UDP 测试包验证。桌面 1280 × 900 和手机 390 × 844 截图保存在 `agents/tmp/web_sim/workbench-*.png`。另以 `--telemetry-only` 验证只读模式的进程、页面和服务接口。

## 可移动浮窗与 SI 运动诊断

上一版观测台基线为 `c377fae`。本轮的速度和转速预测从 C++ 仿真 EKF 的 `predict` 后、`update` 前采样。平面速率由同帧 `vx_m_s`、`vy_m_s` 合成。实车原有 `spin_rpm` 是更新后的估计（`src/sentry_minipc.cpp:111`），接收层换算为 rad/s，在状态栏展示。Web 新参数只写仿真 YAML，历史四字段和七字段配置按旧单位读取，保存时迁移到 SI。

复测命令：`python3 -B agents/tasks/01-web_sim_platform/observation_settings_test.py`、`node agents/tasks/01-web_sim_platform/observation_smoke.cjs` 和 `node agents/tasks/01-web_sim_platform/rig_smoke.cjs`。WSL C++ 构建、4 项配置与观测单测、桌面和手机尺寸 Chrome 检查通过。浮窗测试覆盖鼠标/触屏拖动、方向键、收起与重载、位置归位和窗口缩小；UDP 测试覆盖负转速、平面速率和缺失预测值。

## 数据源与安装预览

资料提交 `bb06a54`；制作规范 V1.0.0 表 2-7、2-8：步兵、哨兵须存在长宽高各 ≤ 600 mm 的收纳状态，伸展状态各 ≤ 800 mm。预览针对所选形态检查长宽。§3.6.1 S120 的朝向取名义轴向；按 S121 共用同轴板的横向偏移并约束在 ±50 mm，按 S124/S125 校验下边缘正高度、400 mm 上限和 100 mm 高差。俯视图及高度图为独立检查工具；EKF 状态和合成识别沿用原来的简化模型。

实时采样间隔由数据源传到本地 C++ 仿真进程；历史按时间淘汰，运行中改频不清空已有帧。帧内保留灯色、采样频率。Chrome 回归覆盖 25 → 50 Hz（新帧间隔 0.020 s）、红 → 蓝、安装参数错误提示、保存重载、主屏显示偏好。WSL 单测覆盖历史混合频率、极端速度、旧配置与规则边界。

## 后续选型

- Phase 1 的范围，以及“先调整识别”具体指哪一项：识别页面（选项卡 4）先做，还是先改识别算法本身
- 前端框架选 Svelte 还是 Vue
