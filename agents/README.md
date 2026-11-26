# AI 工作区

本目录供 AI 使用，存放调研记录、脚本、测试程序和临时产物。通用规则见根目录 `AGENTS.md`。

## 用户需求理解

- 用户从调自瞄的同学手里接手本项目，对代码细节还不熟；项目以后主要交给 AI 开发
- 用户靠 AI 的汇报决定方向：汇报要说清进度、实测结果和下一步，少给免责声明
- 近期两条线：比赛线（当前哨兵继续调参 + 适配第二台车）和平台线（Web 调试 + 仿真，all in web）
- 用户有时没有机器人在手边，仿真要与 Web 同步推进；仿真和实车共用的 Web 页面尽量一致，仿真尽量复用车上代码
- 小电脑性能有限，Web 按需占用；需要支持手机、Windows + Ubuntu、Docker、GPU
- 回答和文档使用中文

## 已确认的决定

- 两条线并行：比赛线（当前哨兵调参 + 第二台车适配）优先；平台线（Web + 仿真）在 `web-sim` 分支推进
- 最终形态 all in web：调参、诊断、维护都在 Web 上完成，不再依赖 ROS 和弹窗 GUI
- 仿真与 Web 同步做（用户有时没有机器人）；仿真和实车共用页面，仿真尽量复用车上代码
- 实车运行沿用 C++；Python 只做网页服务、只读遥测适配和合成场景编排
- 进程分层（2026-11-26）：抽 `vision_core` 静态库，`pvision` 与 `pvision_sim` 各链一次；Web 只通过本地套接字只读订阅遥测，写参数走同一通道下发并由 C++ ack
- 参数文件（2026-11-27）：统一放 `configs/`，`real.yaml` 与 `sim.yaml` 都是完整配置；默认项登记 `configs/defaults.yaml`；页内不重复提供应用/保存入口，统一走页头参数栏
- 页面归属：页签顺序 自瞄前端 / 下位机通信 / 相机标定 / 自瞄后端 / 仿真设置 / 云台响应测试 / 系统设置；刷新后回到上次停留的页签，第一次打开落在自瞄前端
- 数据源（2026-11-27）：仿真只在自瞄后端与仿真设置两页有数据；其余页选仿真时页头下方提示「仿真暂不支持本页」并停用页内按钮
- 测试页（2026-11-27）：云台响应测试与延迟标定只走实车，未连上车端时按钮置灰、徽标显示「未连接」；测试期间云台指令覆盖自瞄输出，曲线以测试为准
- 命名：网页前端模块不带 `pvision_` 前缀；接口里的数据源叫 `real` / `sim`
- 调试台端口 8765，绑定 `0.0.0.0` 并逐块网卡打印地址；主机上 127.0.0.1 被别的程序占用时用打印出的 WSL / 局域网地址访问
- 节奏：比赛优先，先实现功能，卡顿与精度问题留到功能齐了再做
- 算法分工：识别与估计全在 C++，仿真物理留在 Python，回看历史放网页端；算法常量只在 `tasks/auto_aim/armor_model.hpp` 一处
- 构建：`pvision`、`pvision_sim`、`libcamera_rig.so` 由 CMake 产出，`web/build.py` 只搬前端资源

## 目录结构

```text
agents/
├── README.md            本说明与任务索引
├── TODO.md              跨对话的已确认决定、待确认问题与待验证项
├── DONE.md              已完成并实测的条目
├── reference/           外部原文与长期参考：协议、部署说明、路线图、上游对照
├── 2027规则/            赛规原文
├── 00-onboarding_docs/  接手梳理（任务目录）
├── 01-web_sim_platform/ Web 调试 + 仿真平台（任务目录）
├── 02-full_pipeline/    自瞄全链路（任务目录）
└── tmp/                 临时输出，按 tmp/<任务名>/ 存放；不入库，随时可能被清空
```

- 开始任务前先查任务索引，相似任务复用已有目录
- 任务目录放 `README.md`，记录目标、复现命令、结论和遗留问题；也可以放脚本和测试源码
- 临时产物（编译中间件、抓包、截图、分析数据）只写到 `agents/tmp/<任务名>/`，任务目录里不放大文件
- 帮用户编译或运行项目时，用项目约定的 `build/`、`logs/`、`records/`
- 结论写进对应任务目录；外部原文与长期参考放 `reference/`；不再有 `docs/` 与 `users/`

## 文档索引

- 自瞄链路、关键代码位置、坐标与时间约定：`02-full_pipeline/pipeline.md`
- 小陀螺转速估计波动分析（老版本对照、帧率与延迟的定量结论）：`02-full_pipeline/spin_tracking.md`
- 平台与环境（Windows / WSL / Docker 的取舍和移植点）：`01-web_sim_platform/platform.md`
- 与同济原版的行为差异登记（观测器、解算、识别器、瞄准开火、通信、Web）：`reference/upstream_diff.md`；改上游行为时必须同步这里
- 人看的文档：根目录 `README.md`、`CHANGELOG.md`；`agents/reference/protocol.md`、`agents/reference/roadmap.md`、`agents/reference/deployment_notes.md`、`agents/reference/ai_changes.md`
- 上游原版：<https://github.com/TongjiSuperPower/sp_vision_25>（对比基线 `bd9f5e7`）

## 任务索引

- `00-onboarding_docs/`：接手梳理；README 重写与命令核对、CHANGELOG 核对、与上游 sp_vision_25 的逐文件对比
- `01-web_sim_platform/`：Web 调试 + 仿真平台的需求、现状调研和规划；正式规划在 `agents/reference/roadmap.md`
