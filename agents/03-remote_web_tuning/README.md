# 远端网页调试台调优（2026-11-27）交接

这份文档给接手的 AI：小主机 `192.168.1.155`（用户 `potential`，密码 `potential`）上的 `~/pvision` 正跑着自瞄 + 网页调试台，本轮改动已全部部署到那台机器，本文记录现状、已完成、待做与坑。

## 1. 现在跑着什么

- 自瞄：`build/pvision configs/real.yaml`，OpenVINO `device=GPU`，实测 115–124 fps，单帧推理 6.2–7.2 ms
- 网页：`web/serve.py` 监听 `0.0.0.0:8765`，访问 `http://192.168.1.155:8765/`
- 启动方式：`cd ~/pvision && setsid nohup bash pvision.sh run > logs/run.out 2>&1 < /dev/null &`（手动运行，未注册 systemd，机器重启后不会自动起）
- 状态核对：`pgrep -af 'build/pvision|web/serve.py'`、`ss -ltnp | grep 8765`、`tail -n 3 logs/run.out`

## 2. 本轮已完成并验证

| 事项 | 验证方式 |
|------|----------|
| 推理设备上报真实执行设备（GPU 编译失败降级 CPU 时网页显示 CPU） | 提交 `b9964ad`，日志 `device=GPU` |
| `install-deps` 补 `libopenvino-intel-gpu-plugin`，并把用户加入 `render`/`video` 组 | GPU 编译从报 `Context was not initialized` 到正常 |
| 网页叠加信息从画面左上角移到卡片标题右侧（帧率 / 推理 / 环路 / 分辨率 / 设备） | 页面刷新可见 |
| 页头「链路」右侧新增「画面」徽标：浏览器到达帧率 + 端到端延迟，分级配色（<10 fps 红、10–20 fps 黄、其余绿） | 页面刷新可见 |
| 推流默认帧率 10 → 30 fps（`web/live.py` 会话默认值），解决画面卡顿主因 | 画面明显跟手 |
| 前人内参迁入 `configs/real.yaml` 与 `sim.yaml` | 相机 DA0213802，1440×1080，24 张 11×8/15 mm 棋盘，RMS 0.31 px；`camera_hfov_deg` 改 43.60 |
| 系统设置页新增「画面与日志」卡：推流帧率 / 缩放 / 画质、日志级别、保留天数、总量上限 | 应用后下发车端（`cmd=stream` / `cmd=log`），参数存 `configs/system.yaml` |
| 仿真/实车切换与仿真控制台只在「自瞄后端」页显示 | 切页签可见 |
| 串口改纯手输 + 下方可点填入（去掉 datalist 下拉） | 下位机通信页可见 |
| 系统设置硬盘改显示「已用 / 共」 | 页面可见 |
| `pvision.sh build` 补 `camera_rig` 目标 | 仿真报 `build/libcamera_rig.so: cannot open shared object file` 的根因 |
| 车端新增 `log` 命令（`src/pvision.cpp`），网页可改 spdlog 级别 | 启动日志与设置页 |
| **相机参数（曝光 / 增益 / 设备名 / 分辨率）应用后立刻重开相机** | `src/pvision.cpp` 用 `camera_signature()` 比对，`cmd=config` 变化即重建 `io::Camera`，日志打印 `[camera] 相机参数变化，已按新配置重开` |

## 3. 待做（按优先级与顺序，见 `agents/TODO.md` 的表）

P0

1. ~~曝光等相机参数应用即生效~~（本轮已改，**尚未在页面上实测**：改一次 `exposure_ms` 应用，确认日志出现 `[camera] 相机参数变化` 且画面亮度变化）
2. 自瞄后端画面渲染：目标装甲板框 + 整车预测框（现在只画了角点/文字，用户明确要框）
3. 自瞄前端画面渲染：传统方法灯条纠正框（`use_traditional` 的二次矫正结果）
4. IMU 姿态视图改从右后斜上方看：用户给的参考是 `+X 前` 朝左上、`+Y 左` 朝左下、`+Z 上` 朝上（`web/link.js` 的 `drawImu`）

P1

5. 系统设置 GPU 显示具体型号（`lspci` 已能读到 `Alder Lake-UP3 GT2 [Iris Xe Graphics]`），占用接 `intel_gpu_top`：工具已在远端装好（`intel-gpu-tools`），`pvision.sh install` 已加 sudoers 放行 `/usr/bin/intel_gpu_top`，但**远端还没执行 `pvision.sh install` 刷新 sudoers**，`system.py` 的 `gpu_info()` 也还没改
6. 延迟读数上车复核，必要时补图像链路分段延迟

P2

7. 日志回收与 systemd 托管日志统一参数
8. 「导出最近一段」遥测 / 曲线 / 参数到 `logs/`

不紧急：IMU 姿态拖动有卡顿感（用户 04:10 提到，明确说不急）

## 4. 操作手册

本地仓库是编辑面，改完覆盖到小主机编译验证：

```bash
# 传文件（自动转 LF）
python agents/tmp/deploy/deploy.py web/app.js configs/system.yaml src/pvision.cpp
# 在远端跑命令
python agents/tmp/deploy/deploy.py run "cd ~/pvision && cmake --build build -j\$(nproc) --target pvision pvision_sim camera_rig"
# 只重启前端资源
python agents/tmp/deploy/deploy.py run "cd ~/pvision && python3 web/build.py"
# 重启服务（自瞄 + 调试台）
python agents/tmp/deploy/deploy.py run "cd ~/pvision && setsid nohup bash pvision.sh run > logs/run.out 2>&1 < /dev/null & echo go"
```

提交节奏：解决一个问题提交 + 推送一次；`configs/real.yaml` 在小主机上是 `device: "GPU"`，覆盖后要 `sed` 回来。

## 5. 坑（踩过的，别再踩）

- **CRLF**：本地 Windows 文件直接 sftp 会把 `pvision.sh` 打坏（`$'\r': command not found`），已让 `deploy.py` 统一转 LF；手工传文件时记得 `sed -i 's/\r$//'`
- **重启会杀仿真**：`pvision.sh run` 开头 `pkill` 掉 serve.py，仿真会话随之结束；用户正在跑仿真时先问一句
- **`libcamera_rig.so`**：仿真用 ctypes 加载 `build/libcamera_rig.so`（虚拟云台二阶响应，`web/sim/rig_step.cpp`），`pvision.sh build` 不编它就报错，现已加进目标列表
- **`python3 web/build.py` 只搬前端资源**，C++ 目标必须 `cmake --build`
- **推流参数**：`src/pvision.cpp` 里 `stream_fps` 被 clamp 到 1–30，再想更高要改车端
- **端到端延迟**：`web/serve.py` 在图像头里带 `sent`（服务器墙上时钟），浏览器用 `op=ping` 往返估时钟偏差后相减，见 `web/stream.js` 的 `syncClock()`
- 小主机偶发重启：重启后服务不会自启，需要手动 `pvision.sh run`

## 6. 用户当前关注点

在按「一级级往后验证」做视觉标定，所以曝光这类相机参数能否立即生效直接影响他；接下来他会在标定页逐项验证。
