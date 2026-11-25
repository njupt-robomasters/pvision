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

- `/observation.html` 用同一帧索引驱动 704 × 400 像素固定相机、10 × 8 m 示例平地和 EKF 三个视图，默认 120 Hz 持续运行。可见装甲板角点由仿真几何投影生成。
- 仿真只把相机输出的装甲板角点交给复用的 `tools::ExtendedKalmanFilter` 和角度工具；车体真值不进入观测器。观测缺失时，示意图继续显示 EKF 预测。仿真参数只写本地 YAML。
- 实车只读使用 Plotter UDP。`sentry_minipc` 可显示装甲板数量与坐标、自旋和追踪状态。带有 `x y z a r l h` 的四装甲板调试数据可显示模型。目前的 UDP 不含图像和像素框。
- 当时回归使用 Node + `playwright-core` 环境，实时仿真沿用同一测试入口。
- 2026-11-25：WSL 编译和 Windows Chrome 三页回归通过。默认场景第 75–99 帧（3.00–3.96 s）无标注，EKF 继续预测，第 100 帧（4.00 s）恢复观测更新。保存后重载、1280 与 390 像素宽视口、UDP 仿包接收和 1 s 超时均已测。实车尚未接入；当前开发机未持有 `configs/sentry.yaml` 中已有的 UDP 接收地址。

## 持续仿真与接入边界

`web/sim/world.py` 按车体尺寸、装甲板半径、偏移和下边缘高度生成目标车外形与合成装甲角点，并可叠加像素噪声。`measurement_from_detections()` 从角点反算紧凑位姿观测，再交给 `web/sim/observation.cpp` 维护的 C++ EKF；观测器不读取场景真值。`web/sim/session.py` 以所设频率推进（默认 120 Hz），记录最近 30 s、最多 16384 帧；回看使用采样时的真值、估计和诊断数据。控制接口只作用于仿真目标车。实车数据继续由只读 UDP 适配器接收，识别结果沿用源端现有输出。

参考 `wheel_leg_lab` 的 MuJoCo 会话、Three.js 视角和 `terrain.py` 地图契约（本地提交 `3d0f77d`）。本轮的目标为平移、自旋和视觉观测，平地插件以运动学推进；地图与机器人采用相同的米制前、左、上坐标。后续接 3V3 / 7V7 时，场地插件读取 `arenas/` 的 `[material, color, points, faces?]` 数据，渲染与碰撞按同一份几何实现。届时可用 Three.js 渲染该网格，用 MuJoCo 增加碰撞或坡面运动。

在 WSL 启动 `python3 -B web/serve.py --port 8767 --telemetry-port 19870` 后，运行 `node agents/tasks/01-web_sim_platform/observation_smoke.cjs`。`NODE_PATH` 指向 `playwright-core` 安装目录，`CHROME_PATH` 指向 Chrome。

WSL 编译和 Windows Chrome 回归通过，覆盖按键与摇杆、组合旋转、自动模式独立开关、松手与指令超时归零、复位、时间轴与曲线选时、配置重载、只读 UDP 断流。持续运行至 34.64 s 后，后端保留 4.64–34.64 s 共 751 帧。云台响应页回归通过。

## 共享观测台与仿真浮窗

基线提交 `1006a34`。首页按相机主视图、状态与 EKF 侧栏、预测时间序列布局。两种数据源共用预测图、模型和时间轴。`prediction.{x_m,y_m,z_m}` 取本帧更新前的预测，初始化帧留空；`model` 取可用的状态估计。车端当前上报的后验坐标可供模型显示。仿真场地、真值和目标车操控由可收起的浮窗提供，浮窗支持跟车近景和全场视角。

`observation_smoke.cjs` 已在 WSL 后端及 Windows Chrome 上通过，覆盖先验与后验数值区分、按键与摇杆、速度设置、往复换向、配置重载、收起后继续运行、跨源浮窗、视角复位、两个数据源的历史选时、缺字段和断流。实车数据用本机 UDP 测试包验证。桌面 1280 × 900 和手机 390 × 844 截图保存在 `agents/tmp/web_sim/workbench-*.png`。另以 `--telemetry-only` 验证只读模式的进程、页面和服务接口。

## 可移动浮窗与 SI 运动诊断

上一版观测台基线为 `c377fae`。本轮的速度和转速预测从 C++ 仿真 EKF 的 `predict` 后、`update` 前采样。平面速率由同帧 `vx_m_s`、`vy_m_s` 合成。实车原有 `spin_rpm` 是更新后的估计（`src/sentry_minipc.cpp:111`），接收层换算为 rad/s，在状态栏展示。Web 新参数只写仿真 YAML，历史四字段和七字段配置按旧单位读取，保存时迁移到 SI。

复测命令：`python3 -B agents/tasks/01-web_sim_platform/observation_settings_test.py`、`node agents/tasks/01-web_sim_platform/observation_smoke.cjs` 和 `node agents/tasks/01-web_sim_platform/rig_smoke.cjs`。WSL C++ 构建、4 项配置与观测单测、桌面和手机尺寸 Chrome 检查通过。浮窗测试覆盖鼠标/触屏拖动、方向键、收起与重载、位置归位和窗口缩小；UDP 测试覆盖负转速、平面速率和缺失预测值。

## 数据源与安装预览

资料提交 `bb06a54`。安装尺寸预览固定为步兵、哨兵伸展态，按制作规范 V1.0.0 表 2-7、2-8 的 800 mm 上限检查总长和总宽。§3.6.1 S120 的朝向取名义轴向，按 S121 共用同轴板的横向偏移并约束在 ±50 mm，按 S124/S125 校验下边缘正高度、400 mm 上限和 100 mm 高差。俯视图及高度图为独立检查工具。相机按每帧检测自动画框和编号，浏览器保留回看窗口偏好。所有仿真选项都只应用到当前服务会话；服务重启从版本库的默认 YAML 初始化。

默认仿真按可见性产生检测列表，像素噪声只作用于角点；不按时间产生空检测。车体尺寸、两组装甲半径、安装偏移和下边缘高度同时参与 3D 外形、角点合成及位姿反算。Web 会话里 `truth` 用于渲染，`model` 和 `prediction` 来自角点观测驱动的 C++ EKF。实车 UDP 继续显示遥测已有的观测器输出。

数据源默认 120 Hz，接受正整数，高负载时按经过的时间推进并跳过错过的采样。运行中改频不清空回看；历史保留最近 30 s、最多 16384 帧。Chrome 回归覆盖 120 → 240 Hz、红 → 蓝、安装参数错误提示、会话内刷新与主屏显示偏好。WSL 单测覆盖历史混合频率、极端速度、高频暂停、会话隔离与规则边界。

## 虚拟云台验收

- 相机观测和整车 EKF 保持原输入。独立响应实验复用 `web/sim/camera_axis.hpp` 的二阶积分，最大步长 1 ms，在指令生效时刻切分步长。复位清除参考、速度、延迟队列、采样时钟及独立噪声随机状态。
- 参考 `rmpp/agents/docs/imu.md:65` 的 Q/R 语义以及 `rmpp/agents/docs/imu.md:117` 的主机验证：含零偏组合运动 RMS 为 1.026°，未找到硬件静置输出逐轴标准差。选择小角度演示扰动 σ=0.01 rad（约 0.57°），默认关闭；这个值不作为硬件测量结果。Web 四元数自描述为 `q_wxyz`，不使用 USB 字节顺序。反馈角优先从单位四元数计算。
- 曲线交互参考 `wheel_leg_lab/web/chart.js:35`：通道按钮、分量独立开关和时间选样。首页、响应页和设置页通过 URL 保留来源，实车遥测模式没有控制入口。保存目的地由服务器固定；来源切换和浏览器请求不提供文件路径。
- 同一 0.5 rad 偏航阶跃，指令延迟 0.10 s，在 0.15 s 采样：角加速度上限 10 / 1 rad/s² 时分别得到 0.01275 / 0.00127 rad；上限 10 rad/s²、延迟 0 s 得到 0.11325 rad（`rig_profile_test.py`）。
- 构建后在 WSL 运行 `python3 -B agents/tasks/01-web_sim_platform/rig_profile_test.py`，覆盖无噪四元数、模型限幅、延迟起动、真实服务重启及只读模式。浏览器验收使用独立测试服务 `python3 -B agents/tasks/01-web_sim_platform/preview_fixture.py --port 8775 --telemetry-port 19875`；运行 `observation_smoke.cjs` 和 `rig_smoke.cjs` 时设置 `SIM_URL`、`TELEMETRY_PORT`、`NODE_PATH`、`CHROME_PATH`。只在临时配置服务上设置 `TEST_TEMP_PROFILE=1` 以启用保存按钮检查。

## 首版整改：根页、相机与跟踪曲线

- 根地址 `/` 共用一次轮询和历史缓存，旧页面地址跳回根页。云台曲线读 `frames[].rig`，显示同帧期望、实际姿态、控制模式及误差；手动角度和键盘命令直接改变相机姿态，跟随复用 C++ 二阶模型。
- `frames[].camera` 记录当帧宽高、焦距和相机基向量。角点投影、反算和浏览器绘制均使用这一相机模型；相机参数切换后历史帧按各自参数重绘。C++ 整车 EKF 源码保持不变。
- 正式服务默认保存到 `configs/observation_workbench.local.yaml`。浏览器回归仍使用 `preview_fixture.py` 的临时 YAML。实车 UDP 缺少图像，方向键作用于浏览器模型预览；未连接实车。
- 在 WSL 执行 `python3 -B web/build.py`、`python3 -B -m unittest discover -s agents/tasks/01-web_sim_platform -p '*_test.py'`，14 项通过。Windows Chrome 通过 `rig_smoke.cjs`、`observation_smoke.cjs`；覆盖 640 × 480 px 画布、水平视场角 90° / 25° 可见性变化、控制停止、跟随切换、曲线持续采集、保存重载、UDP 断流及 390 px 宽布局。

## 第二版：回看、快捷台与会话设置

- 首版基线 `0b584f6`。根页保留两个工作区；两图复用 `historyPlot`，选帧由 `seek` 统一提交，悬停只改变本图的临时光标。不同量纲独立纵轴；云台图读取期望角，缺少独立目标角的样本留空。
- 快捷台复用单个 DOM 实例。仿真设置页停靠、跨页浮动；切源、失焦或退出手动输入会清理按键。实车源隐藏控制台与参数面板。
- 移除本地配置文件的加载和写接口，旧文件不动。恢复默认值一次应用全部参数；刷新页面保留当前服务会话，服务重启恢复仓库默认值。
- WSL 构建和 14 项单测通过。Chrome 两组回归覆盖双图多选、同帧读数、悬停保留相机帧、浮窗跨页、移动缩放、390 px 宽布局、实车只读、会话默认值。运行测试使用 `web/serve.py --port 8775 --telemetry-port 19875`；浏览器脚本的 `SIM_URL` 和 `TELEMETRY_PORT` 指向该服务。实车、EKF 和协议源码均未修改。

## 第三版：分源配置与角度回看

- 基线 `ca3cfab`。相机全幅 1440 × 1080 px；水平 43.23° 为标定焦距按全幅的估算。相机规格、标定假设与配置读写位置见根 README。不同服务可指定测试配置目录。旧配置缺少 Q/E 请求转速时继承旧手动角速度。
- 曲线来源审查：旧目标角字段无生产者，旧期望角为观测层输出。现按轴显示 `rig.setpoint_rad` 和仿真 `rig.pose_rad`；UDP 读取有效指令与 IMU 反馈，同帧缺失分量显示无数据。完整表和快捷台共用车辆手动参数，自动运动参数在独立组。跟随开关保留原入口。
- WSL 编译，15 项 Python 测试通过。一次关闭云台跟随的持续旋转回放采到 97 帧，96 帧同时有检测、`prediction.spin_rad_s` 和真值，首帧用于初始化。运动预测图读更新前的预测。测试检查回放字段，不评估自动跟踪或预测精度；整车 EKF 源码未改。
- 两组 Chrome 回归覆盖手动参数双向同步、键盘松开/失焦、手动设角、同帧回看、单页导航、390 px 浮窗及 UDP 指令和反馈缺项。服务集成测试覆盖分别保存、真实重启、旧配置加载和实车参数隔离。

## 第四版：会话设置与跨页操控

- 验收基线 `391417b`。仿真参数表固定在仿真设置页，车体安装折叠在场地预览下方；快捷台单实例，阵营、驾驶模式和云台操作跨页可用。分组应用在服务端锁内合并，互不提交草稿。
- 相机型号与规格出处见根 README：彩色款全幅 Bayer RG 8 最高 249.1 fps。默认采样可用小数，角点和姿态噪声用各自的标准差启停。服务仅持久化实车观测窗口。
- WSL 构建及 15 项 Python 测试通过；启动隔离服务（`--port 8775 --telemetry-port 19875`）后按上一版环境运行两组 Chrome 回归。覆盖分组应用、阵营回看、四通道共图、键盘和按钮释放、跨页浮窗、390 px 布局及服务重启。测试不涉及实车控制。

## 第五版：手动操控与独立刻度

- 基线 `dd074e8`。快调参数按字段顺序写入会话；车辆共用一个旋转速度，手动相机摇杆按位移比例转动。绝对角度允许单轴输入；另一轴在服务端取当前姿态。
- 预测图左侧 m、右侧 rad/s 分别定标和缩放，m/s 使用独立区域。浏览器测试直接比较两轴实际绘制的刻度，检查调整其中一轴时另一轴及回放时间保持不动。
- WSL 构建、16 项 Python 测试及两组 Chrome 回归通过。手动浮窗在 1280、390、320 px 视口下的两只摇杆均为 78 × 78 px，同排速度框等高对齐，浮窗无横向溢出。

## 第六版：就地设角和观测配置

- 上一版基线 `26fd641`。快捷台保留一个跟随开关；手动设角只提交当前轴。角度输入框用最新反馈作占位读数，输入值独立于轮询；回车、失焦和鼠标移出共用一次提交，Esc 与留空保留原位。
- `src/sentry_minipc.cpp` 发出的 `select_mode` 随帧保存，回放区分 `none`、`straight`、`spin`、`mpc` 和缺项。全向感知的 `mode` 与此字段分开。仿真沿用原观测器，没有接入实车选板。
- `LiveProfile` 从 `configs/sentry.yaml` 读取 UDP 地址的初始值，以 `observation_live.local.yaml` 保存观测专用字段。发送端可用 `--plotter-config` 指定同格式文件，选板、发射、规划和相机配置均未接入网页写入接口。
- WSL Web 构建、17 项 Python 单测及两组 Chrome 回归通过。单独编译 `plotter_probe.cpp` 与 `tools/plotter.cpp`，用临时观测配置发送 JSON 到回环 UDP 并收到原包。`sentry_minipc` 完整构建在 CMake 配置阶段缺少 `OpenVINOConfig.cmake`；本轮未连接硬件。

## 第七版：后端参数侧栏与手动应用

- 基线 `45353f6`。实车观测配置区分页面草稿、已应用值和磁盘值；「应用」只更新会话，「写入文件」保存已应用值，「从文件重载」只替换草稿。写入限 `window_s`、`plotter_host`、`plotter_port`。控制类参数保持只读索引，仿真参数继续在独立页管理。
- WSL Web 构建、18 项 Python 单测及两组 Chrome 回归通过。覆盖重启恢复、外部修改文件后重载、坏文件保留当前值、写入时跳过未应用草稿、1280 px 左右布局与 390 px 上下布局。截图在 `agents/tmp/web_sim/parameter-layout-*.png`。

## 第七版后续：独立调参与合成回放

- 基线 `27124b6`。时间轴旁共用 5 / 15 / 30 s 控件，浏览器按数据源记忆，旧实车 `window_s` 仅作初始值。UDP 发送配置入口限定于实车来源；服务按实车配置请求延迟读取，损坏的配置不影响仿真启动和会话应用。
- `rig_delay_s`、`rig_accel_rad_s2` 由虚拟云台消费；`review_plate_order`、`review_marker_offset_px`、`review_visible_frames` 只影响合成回放记录。选板结果与参考标记不进入云台跟随，跟随仍使用 EKF 中心。未实现发射状态机、弹丸、轨迹或装甲板碰撞。
- WSL 执行 `python3 -B web/build.py`、`python3 -B -m unittest discover -s agents/tasks/01-web_sim_platform -p '*_test.py'`，构建与 20 项回归通过。约 0.161 s 处，延迟 0 / 0.8 s 的虚拟俯仰为 0.02215 / 0 rad；延迟 0 s、角加速度上限从 12 降到 0.1 rad/s² 后为 0.00123 rad。
- `review_profile_smoke.cjs` 对同一合成场景检查草稿隔离与三次独立应用：A1 → A4，偏差 −81.016 → −105.016 px，可见性等待 → 通过。设 `TEST_TEMP_PROFILE=1`、`TEST_RIG_PROFILE_DIR` 指向预览服务的临时 `--rig-profile-dir`。验证坏文件保留草稿、保存只写当前值，并重启服务确认 `rig-local.yaml` 的五个值以及首帧输出恢复。截图在 `agents/tmp/web_sim/review-desktop.png` 和 `agents/tmp/web_sim/review-mobile.png`。
- 同一 WSL 构建通过 `observation_smoke.cjs` 与 `rig_smoke.cjs`：覆盖双源回看、UDP 断流、合成场景和虚拟云台原有操作。测试 UDP 只在本机回环使用。

## 后续选型

- Phase 1 的范围，以及“先调整识别”具体指哪一项：识别页面（选项卡 4）先做，还是先改识别算法本身
- 前端框架选 Svelte 还是 Vue

## 第八版：车端火控接入与自瞄参数

- 基线 `27124b6`（加上一轮未提交改动）。`web/sim/aim_backend.cpp` 链接 `tasks/auto_aim` 的 armor/solver/target/tracker/aimer/shooter 与 `tools` 的 EKF、弹道，按 `src/sentry_minipc.cpp` 顺序处理合成角点；替换原 `web/sim/observation.cpp` 简化 EKF 和 `web/sim/review.py` 占位回放。日志改走 stderr（桥接内自定义 `tools::logger()`），stdout 只走 JSON。
- 坐标：车端世界系原点在云台中心，仿真相机位于转轴中心、离地 0.85 m，`sim/session.py` 加回高度换到场地系。相机外参取理想光学系 → 云台系，内参由仿真画幅和视场角生成，零畸变。
- 实测（`aim_backend_probe.py`，WSL，8 s，249.1 Hz，云台跟随）：sentry.yaml 原补偿（yaw −0.7°、pitch −1°）打 5.05 m 静止靶 1 / 58 发命中，补偿清零后 72 / 78；自旋 3 / 6 rad/s 命中 21 / 60、10 / 67，估计视在角速度 3.03 / 6.00 rad/s、半径 0.24 m。横移 1 m/s 时云台延迟 0 s、低速延迟 0.015 s 仅 4 / 61，低速延迟改 0.1 s 后 46 / 60；默认虚拟云台偏航 1.2 Hz、ζ 0.55 的斜坡滞后约 0.15 s，是延迟补偿需求的主因。
- 车端 Solver 对合成角点：位置误差 < 1 cm；正视 50° 内板朝向误差 < 0.03 rad，斜视板偏 7–13°，侧视出现一次 158° 翻转（`observation_settings_test.py`）。
- 回归：WSL `python3 -B web/build.py`、`python3 -B -m unittest discover -s agents/tasks/01-web_sim_platform -p '*_test.py'` 20 项通过。服务 `web/serve.py --port 8781 --telemetry-port 19881 --profile-dir <临时> --aim-profile-dir <临时>`，Windows Chrome 运行 `aim_profile_smoke.cjs`（`TEST_TEMP_PROFILE=1`、`TEST_AIM_PROFILE`）、`observation_smoke.cjs`、`rig_smoke.cjs` 均通过；`NODE_PATH` 为 `agents/tmp/web_sim/node_modules`。截图在 `agents/tmp/aim_sim/aim-desktop.png`、`aim-mobile.png`、`sidebar.png`。
- 未接入：MPC 规划（`use_mpc: false`）、左右枪偏航、全向感知；空气阻力；车端 `to_now=true` 的实时处理耗时。
- 参数文件（2026-11-25 用户确认）：仿真单独维护 `configs/sim_aim.yaml`（入库，车端自瞄参数 + 6 项虚拟云台参数，虚拟云台参数从 `observation_sim.yaml` 移入，`load_defaults` 合并）。替换原 `configs/web_aim_profiles/aim-*.yaml` 多文件与启动默认索引；网页动作为应用 / 保存（逐行替换值，保留注释与键序）/ 重新加载 / 导入车端（sentry.yaml 自瞄参数作草稿）。仓库值与 sentry.yaml 相同，yaw / pitch 补偿清零。`serve.py --aim-profile` 指定文件；端口被占用时提示 `ss -ltnp`。回归：WSL 单测 20 项通过（`aim_profiles_test.py` 改为单文件），Windows Chrome `aim_profile_smoke.cjs`（`TEST_AIM_PROFILE` 指向临时副本）、`observation_smoke.cjs`、`rig_smoke.cjs` 各在新起服务上通过；同一服务连续跑 `observation_smoke.cjs` 会因会话状态残留失败，需每次重启服务。
