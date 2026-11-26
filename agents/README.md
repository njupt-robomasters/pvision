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
- 人看的文档：根目录 `README.md`、`CHANGELOG.md`；`agents/reference/protocol.md`、`agents/reference/roadmap.md`、`agents/reference/deployment_notes.md`、`agents/reference/ai_changes.md`
- 上游原版：<https://github.com/TongjiSuperPower/sp_vision_25>（对比基线 `bd9f5e7`）

## 任务索引

- `00-onboarding_docs/`：接手梳理；README 重写与命令核对、CHANGELOG 核对、与上游 sp_vision_25 的逐文件对比
- `01-web_sim_platform/`：Web 调试 + 仿真平台的需求、现状调研和规划；正式规划在 `agents/reference/roadmap.md`
