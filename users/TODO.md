# 待办

已完成的见 [DONE.md](DONE.md)。按 1→6 推进，7 先记录，8 比赛线随时插队（要上车）。

## 1 参数与配置文件

目标：`configs/real.yaml` 一份装齐车端前后端参数、相机内外参、仿真环境参数；仿真源能直接读它。

- [ ] `configs/real.yaml` 末尾补仿真环境参数段（内容取 `configs/sim.yaml` 从「仿真环境参数」注释那一行到文件末尾），两份文件键集一致。车端 `tools::load` 按名取键（`src/pvision.cpp:110`），多出的仿真段不影响实车。
- [ ] `web/configs.py:84` 的 `list_configs()` 判据改为「含 `model_path`、`camera_matrix` 与仿真段」，去掉 `sim_files` 与下拉里的「（无仿真参数）」标灰：完整配置都带仿真段，选中即能用。
- [ ] `configs/calibration.yaml` 没有任何代码引用（只有 `README.md:108` 提到），删掉并同步 README 配置表；棋盘格参数留在 `web/calibration.py` 的默认值，`R_gimbal2imubody` 已在 `real.yaml`。已确认无引用，按你的授权执行。
- [ ] `configs/camera.yaml` 是 `tests/camera_test.cpp:11` 的局部配置（只有相机几个键），不进参数下拉，README 里注明用途。
- [ ] 默认项登记在 `configs/system.yaml`（`real` / `sim` 两行，已可用）：定下仿真源默认是 `real.yaml` 还是 `sim.yaml`，定完只需改这一行。
- [ ] `configs/real.yaml:50` 的 `com_port` 仍是 `/dev/c_board`；串口候选改实测后，这里的默认值是保留 udev 软链还是改成真实节点，一并定。

## 2 串口候选（`web/serve.py` 的 `serial_ports()`）

- [ ] 不再列 `/dev/c_board` 和凭空造的 `/dev/ttyACM0~3`、`/dev/ttyUSB0~3`。
- [ ] 只列真串口：遍历 `/sys/class/tty/*`，`device/driver` 指向 `cdc_acm`、`usbserial`、`ch341-uart`、`cp210x`、`ftdi_sio` 的算；`/dev/serial/by-id/*` 有对应软链的取可读名作显示。
- [ ] 探测为空时列表为空，输入框照常手输，按前缀筛选。

## 3 仿真页预览

- [ ] 点「开始」之前，仿真页的相机预览与 3D 场景预览也要有画面：订阅首帧（`since is None`，`web/serve.py:458` 一带）时返回当前这一帧，页面只拿来画预览、不计入回看缓冲。

## 4 云台响应测试页重做（`#calibration`，`web/pvision_gimbal_test.js`）

- [ ] 曲线常驻：复用自瞄后端那套图表（`web/pvision_chart.js`），拖动查看历史、悬停读数、切页签不清空，进页面就有最近窗口。
- [ ] 布局对齐：表单、按钮、曲线、结果统一按卡片 16 px 内缩，标题与说明同宽；现在是卡片里各块各缩各的。
- [ ] 分析单独成块：阶跃给延迟、上升时间、超调、稳态误差与合格判定；正弦给幅值比、相位差、等效延迟；扫频五个频点一张小表；判定结论与建议写成一句话。
- [ ] 页签存废：把「IMU 与视觉延迟」并进这一页，两卡并排，单卡页签的问题随之解决；页内不再加二级选项卡，轴与模式保持两个下拉。

## 5 IMU 与视觉延迟标定（与第 4 节同页）

- [ ] 位置：云台响应测试页第二张卡。同一次正弦摆动既是响应测试的激励，也是图像—IMU 时延的激励，曲线、记录、写盘都在这一页，不必另开页签，也不占相机标定页。
- [ ] 后端算：`web/live.py` 已有图像与 `q_wxyz` 历史，取正弦段做相位差或互相关，给出偏移量与拟合残差；网页只做开始、停止、出结果、写入。
- [ ] 结果写进 `configs/real.yaml` 新键（如 `image_delay_s`，并加中文注释说明正负方向），车端由 `MinipcIO` 的四元数队列 `imu_at(t)` 消费（见 8 节）。要上车才能验证。

## 6 相机标定（参考 sp_vision）

- [ ] 拉 https://github.com/yangmoulalala/sp_vision.git 到 `agents/tmp/` 读实现（不入库），取角点提取、内参、手眼、每张重投影误差、失败判据、结果落盘的做法。
- [ ] 按现有三卡布局重做交互：每张抓拍给评分与误差、可单独删除；标定前提示张数与角度覆盖；结果与旧值并排对比，写入前显示新旧差。
- [ ] 数学沿用 `web/calibration.py`（`cv2.calibrateHandEye`、`euler_yxz_deg`），只改交互与呈现。

## 7 观察项（先记录，暂不查）

- 仿真点「开始」后，追踪车的画面有卡顿感；实测满帧 249 Hz、帧间隔稳定 4 ms，推理不是瓶颈。怀疑在网页渲染侧（相机预览与 3D 场地同时刷新），与第 3 节一并看。

## 8 比赛线

- [ ] 编译并上车验证去白平衡改动（`7281f43`，尚未编译）。
- [ ] 前端推理耗时在实车上显示「未上报」：链路 `tasks/auto_aim/yolo.cpp:153` → `src/pvision.cpp:272` → `web/live.py:240` → `web/pvision.js` 是通的，上车确认是否真为空；空就补 `pvision.cpp` 的分段计时。
- [ ] `MinipcIO` 增加四元数队列与 `imu_at(t)`，解算用图像时刻的姿态；时延初值取第 5 节标定结果。
- [ ] 主循环分段计时，确认推理、解算、通信各占多少。
- [ ] 静止靶三个距离各打一组，确定 pitch 近点、远点补偿。
- [ ] 核对内参重投影误差：CHANGELOG 写 0.39 px，`configs/real.yaml` 注释写 0.1833 px。
- [ ] 小陀螺转速波动：按 `agents/docs/spin_tracking.md` 上车实测，再决定是否把 `R_dig[0]` 与角加速度方差提成参数。
- [ ] 云台响应测试上车辨识：用阶跃与扫频结果替换虚拟云台的演示参数。
