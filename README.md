# pvision

RoboMaster 哨兵机器人自瞄视觉系统：C++ 实时自瞄 + 浏览器调试台 + 与实车共用算法的仿真环境。

基于同济 SuperPower 开源的 [sp_vision_25](https://github.com/TongjiSuperPower/sp_vision_25)（MIT）改造，视觉与下位机通过 USB CDC 通信。

---

## 特性

- **完整的自瞄链路**：相机采集 → YOLO 装甲板识别 → PnP 位姿解算 → EKF 状态估计 → 弹道解算与瞄准 → 开火判定 → CDC 下发。
- **小陀螺与多板目标**：按来板角 / 离板角选板，EKF 估计车心、转速与双半径，支持前哨站三块装甲的高度布局识别。
- **MPC 轨迹规划**：可选的小型 MPC 替代指令直通，规划云台轨迹并给出开火时机。
- **仿真与实车同一套算法**：`pvision`（实车）与 `pvision_sim`（仿真）链接同一份 `tasks/auto_aim`，改一处两边同时生效。
- **单端口调试台**：一个 `http://<主机>:8765/` 提供页面、REST 接口与实时画面，不需要额外端口。
- **可在线调参**：识别、跟踪、瞄准、开火、相机等参数按分组建模，支持范围校验、差分高亮、应用到内存与写回文件。
- **仿真回放与诊断**：合成场景、虚拟云台（延迟 + 最大角加速度 + 二阶响应）、弹道积分与命中散布，配合曲线回放定位问题。

---

## 工作原理

```
相机 ──► YOLO 识别 ──► Solver（PnP）──► Tracker（EKF）
                                              │
                                              ▼
                            Aimer / Planner（弹道解算、延迟补偿）
                                              │
                                              ▼
                                     Shooter（开火判定）
                                              │
                                              ▼
                                    CDC 串口 ──► 下位机
```

跟踪器维护目标车心位置、速度、朝向、自旋角速度与双半径；瞄准环节按目标水平距离做两点补偿标定，
并按视在角速度选择高 / 低速延迟外推；开火判定要求云台实际角度与指令的偏差落在容差内。

仿真链路把合成装甲的灯条角点直接送入同一个后端，由 `web/sim` 的 Python 世界模型负责场景、虚拟云台和弹丸积分，
算法侧不做任何仿真专用分支。

---

## 快速开始

目标平台 Ubuntu 22.04（x86_64），需要 OpenVINO 2024.4 与海康 MVS SDK。

```bash
# 1. 安装系统依赖与 OpenVINO（需要 sudo）
bash pvision.sh install-deps

# 2. 编译 C++ 主程序、仿真推理进程与 Web 前端
source /opt/intel/openvino_2024.4.0/setupvars.sh
bash pvision.sh build

# 3. 前台启动自瞄与调试台，Ctrl+C 一起结束
bash pvision.sh run
```

浏览器打开 `http://127.0.0.1:8765/`（启动日志会逐块网卡打印地址，手机同网段用局域网地址访问）。
没有相机时可以只跑仿真：在页头切换到「仿真」并开始仿真；仿真只在自瞄后端与仿真设置两页有数据。

注册为开机自启的系统服务：

```bash
bash pvision.sh install    # 注册 systemd 服务与 sudo 规则
bash pvision.sh status
bash pvision.sh stop
```

| 命令 | 作用 |
|---|---|
| `install-deps` | 安装系统依赖、OpenVINO，并检测相机 SDK |
| `build` | 编译 C++ 目标与 Web 前端 |
| `run` | 前台启动自瞄 + 调试台 |
| `start` / `stop` / `status` | 通过 systemd 管理服务 |
| `install` / `uninstall` | 注册 / 删除 systemd 服务与 sudo 规则 |

---

## Web 调试台

调试台是 Python 服务加静态前端，只负责页面与仿真世界的推进；识别、跟踪、瞄准、开火全部走 C++。

| 页面 | 内容 |
|---|---|
| 自瞄后端 | 数据状态、EKF 模型、运动预测与云台追踪曲线、车端参数 |
| 自瞄前端 | 识别与 ROI 参数、相机参数、装甲板安装、内外参标定 |
| 仿真设置 | 场景与相机、虚拟云台、发射机构、弹丸物理、开火诊断 |
| 相机标定 | 棋盘格抓拍、内参、手眼外参，新旧值并排 |
| 云台响应测试 | 阶跃 / 正弦 / 扫频响应曲线，IMU 与视觉延迟标定 |
| 系统设置 | 串口与识别配置、运行状态与重启操作 |

页头可切换数据源（实车 / 仿真）并呼出仿真控制台；控制台控制目标车辆、虚拟云台与发射机构。

### 参数管理

实车与仿真共用一套配置格式：`real.yaml`、`sim.yaml` 都是完整配置，默认项登记在 `configs/system.yaml` 的 `default` 段。
页面「应用到内存」把参数交给对应对象重新构造，「保存到文件」才写回 yaml 并保留注释。

---

## 配置

| 文件 | 用途 |
|---|---|
| `configs/system.yaml` | 系统设置（推流、日志、诊断包），外加 `default` 段：实车、仿真各指向一个配置文件 |
| `configs/real.yaml` | 实车参数：识别、跟踪、瞄准、开火、相机标定、串口，外加仿真环境参数（实车不读） |
| `configs/sim.yaml` | 仿真源默认参数：与 `real.yaml` 同构，可单独调仿真 |


`configs/` 不入版本库：相机内外参、云台安装矩阵这类参数每台机器自己标定，调参结果也只对一台车有效。
仓库里只放 `configs.default/` 模板，`configs/` 为空时 `pvision.sh build / run / start` 会自动复制一份；
模板本身要跟着代码一起改，改完同步到各车。

两份完整配置都带仿真环境参数（场景、相机安装、虚拟云台、弹丸物理），车端按名取键、不读这一段；
网页参数下拉列出 `configs/` 下所有完整配置，默认项登记在 `configs/system.yaml`。相机单独调试（`camera_test`）直接读 `configs/real.yaml`，没有单独的相机配置。

启动时校验参数范围，非法值直接抛异常退出，不会带着错参数跑。

---

## 目录结构

| 目录 | 内容 |
|---|---|
| `src/` | 主程序 `pvision` |
| `tasks/` | 识别、追踪、弹道、瞄准、MPC、能量机关 |
| `io/` | 相机（海康 / USB / 录像）、CDC 串口驱动 |
| `tools/` | 日志、EKF、PID、弹道积分、DebugLink |
| `web/` | 调试台服务、前端页面、仿真世界与推理进程 |
| `configs/` | 运行配置 |
| `tests/` | 离线测试（不需要相机与串口） |
| `assets/` | OpenVINO 模型 |
| `agents/reference/` | 协议原文、部署说明、路线图、上游对照 |

---

## 测试

```bash
ctest --test-dir build --output-on-failure
```

覆盖选板、两点补偿插值、前哨站布局、分辨率缩放、命令安全与手眼变换，均不需要硬件。

---

## 文档

- [agents/reference/protocol.md](agents/reference/protocol.md)：与下位机的 CDC 协议
- [agents/reference/deployment_notes.md](agents/reference/deployment_notes.md)：上车检查清单
- [agents/reference/roadmap.md](agents/reference/roadmap.md)：Web 与仿真规划
- [CHANGELOG.md](CHANGELOG.md)：改动记录

---

## 许可与致谢

MIT，见 [LICENSE](LICENSE)。上游项目为同济 SuperPower 的 [sp_vision_25](https://github.com/TongjiSuperPower/sp_vision_25)。

