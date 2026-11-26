# 接手梳理：文档与上游对比

2026-11-25。用户接手本项目，要求梳理上手、调试方法，更新 README，核对 CHANGELOG，并弄清相对开源原版改了什么。

## 产出

- `README.md` 重写：环境安装、构建、运行/停止、自启动、调参、分步调试、已知问题
- `CHANGELOG.md`：补了“11/20 之前相对上游的移植改动”一节；标注 11/20 那节的“下行/上行”叫法与 `agents/reference/protocol.md` 相反；标出内参重投影误差两处数值不一致
- `autostart.sh`：路径从写死的 `~/Desktop/sp_vision_25/` 改为脚本所在目录
- `src/sentry_minipc.cpp` 顶部的协议注释从旧 A5 改为 A1/A2

均未编译（本机 Windows 缺依赖）。

## 与上游的对比方法

```bash
git clone --depth 1 https://github.com/TongjiSuperPower/sp_vision_25.git agents/tmp/upstream/sp_vision_25
diff -rq --strip-trailing-cr --exclude=.git agents/tmp/upstream/sp_vision_25 .
```

- 上游基线 `bd9f5e7`（2026-08-13）
- 不加 `--strip-trailing-cr` 时几乎所有文件都显示不同，原因是换行符；忽略行尾后有 45 个文件有实际改动
- 改动量最大的文件：`tasks/auto_aim/target.cpp`（前哨站布局）、`aimer.cpp`（pitch 两点插值、视在角速度、前哨站选板）、`armor.cpp`、`yolos/yolov5.cpp`（颜色顺序、ROI 校验）
- 结论已写进 `CHANGELOG.md` 开头一节

## 上一轮 README 里写错、本轮已改的命令

上一轮的写法凭推断，这次对照代码改正，后续写命令前要先读对应程序的 `keys`：

- `camera_test` 用 `-c` 指定配置，默认读 `configs/camera.yaml`
- `detector_video_test` 的视频是位置参数，配置用 `-c`
- `record` 按位置参数读取：配置、视频、四元数文件、抽帧间隔、秒数
- `minipc_send_test` 直接读 `argv[1]`
- 串口库已内置在 `io/serial`，不需要 `libserial-dev`
- 迈德威视 SDK 必须提供（`io/CMakeLists.txt` 无条件链接 `MVSDK`）

## 遗留

- 内参重投影误差 0.39 px 还是 0.1833 px，需要找原始标定输出确认
- `agents/reference/ai_changes.md` 里 `.154` 的提交号（`cc82e3b` 等）不在本仓库的历史里，无法在这里复核
