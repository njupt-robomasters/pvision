# AI 工作区

本目录供 AI 使用，存放调研记录、脚本、测试程序和临时产物。通用规则见根目录 `AGENTS.md`。

## 用户需求理解

- 用户从调自瞄的同学手里接手本项目，对代码细节还不熟；项目以后主要交给 AI 开发
- 用户靠 AI 的汇报决定方向：汇报要说清进度、实测结果和下一步，少给免责声明
- 近期两条线：比赛线（当前哨兵继续调参 + 适配第二台车）和平台线（Web 调试 + 仿真，all in web）
- 用户有时没有机器人在手边，仿真要与 Web 同步推进；仿真和实车共用的 Web 页面尽量一致，仿真尽量复用车上代码
- 小电脑性能有限，Web 按需占用；需要支持手机、Windows + Ubuntu、Docker、GPU
- 回答和文档使用中文

## 目录结构

```text
agents/
├── README.md          本说明与任务索引
├── TODO.md            跨对话的已确认决定、待确认问题和待办
├── docs/              长期项目知识，索引见下文
├── tasks/
│   └── NN-名称/       一类任务一个目录，NN 从 00 起两位递增，名称用 snake_case
└── tmp/               临时输出，按 tmp/<任务名>/ 存放；不入库，随时可能被清空
```

- 开始任务前先查任务索引，相似任务复用已有目录
- 任务目录放 `README.md`，记录目标、复现命令、结论和遗留问题；也可以放脚本和测试源码
- 临时产物（编译中间件、抓包、截图、分析数据）只写到 `agents/tmp/<任务名>/`，任务目录里不放大文件
- 帮用户编译或运行项目时，用项目约定的 `build/`、`logs/`、`records/`
- `docs/` 是长期知识，改代码时同步修正；`tasks/` 是过程记录，结论稳定后提炼进 `docs/`

## 文档索引

- 自瞄链路、关键代码位置、坐标与时间约定：`docs/pipeline.md`
- 小陀螺转速估计波动分析（老版本对照、帧率与延迟的定量结论）：`docs/spin_tracking.md`
- 平台与环境（Windows / WSL / Docker 的取舍和移植点）：`docs/platform.md`
- 人看的文档：根目录 `README.md`、`CHANGELOG.md`；`docs/protocol.md`、`docs/roadmap.md`、`docs/deployment_notes.md`、`docs/ai_changes.md`
- 上游原版：<https://github.com/TongjiSuperPower/sp_vision_25>（对比基线 `bd9f5e7`）

## 任务索引

- `00-onboarding_docs/`：接手梳理；README 重写与命令核对、CHANGELOG 核对、与上游 sp_vision_25 的逐文件对比
- `01-web_sim_platform/`：Web 调试 + 仿真平台的需求、现状调研和规划；正式规划在 `docs/roadmap.md`
