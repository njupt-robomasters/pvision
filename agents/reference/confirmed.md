# 已确认的事实与固定结论

这里放**已经确认、不用再讨论**的结论，供接手的 AI 直接引用。待办在 `TODO.md`，已完成的记录在 `DONE.md`。
新增结论写在这里，不再往 `TODO.md` 里堆。

## 硬件与部署

- 小电脑：`192.168.1.155`，用户名 / 密码都是 `potential`，工程目录 `~/pvision`
- 自瞄：`build/pvision configs/real.yaml`；调试台：`python3 web/serve.py`，监听 `0.0.0.0:8765`
- 网页目录是 `build/web`，由 `python3 web/build.py` 从 `web/` 收集（自动收集全部 `.js` / `.css` / `.png`）；
  **新增前端模块不用改清单**，漏了会让 ES 模块图整页加载失败
- 重启调试台：按端口杀进程再起，别用 `pkill -f 'web/serve.py'`——SSH 命令自身的命令行含这串字符，会把执行命令的 shell 一起杀掉：
  `pid=$(ss -ltnpH 'sport = :8765' | grep -o 'pid=[0-9]*' | cut -d= -f2); kill $pid; nohup python3 web/serve.py > logs/web.out 2>&1 &`
- 部署脚本：`python agents/tmp/deploy/deploy.py <文件...>` 上传，`... run "<命令>"` 远程执行。
  **二进制必须原样传**：早期版本对所有文件做 CRLF→LF，把 `logo.png` 里的 `0x0D 0x0A` 删掉，
  页头图片变成破图；现在按扩展名区分，`.png/.jpg/.onnx/.bin/.zip/...` 走原字节。
  校验办法：`curl -o x.png http://192.168.1.155:8765/logo.png` 后与 `web/logo.png` 逐字节比对
- 分支：只在 `main` 上开发；`web-sim` 已删除

## 自瞄行为

- 未亮装甲板（`extinguish`）**不参与自瞄**：`Tracker` 只处理敌方颜色（红/蓝）的板。
  识别画面（自瞄前端）按颜色显示未亮板为灰色；自瞄后端的叠加只画参与自瞄的板
- 颜色覆盖（`enemy_override`）只在网页侧生效，用来在调试时强行指定敌方颜色
- `image_delay_s`：图像比 IMU 晚到的时延（s，正值 = 图像晚到），由「云台响应测试」页的延迟标定写入，
  在 `Aimer` 里叠加到 `high_speed_delay_time` / `low_speed_delay_time` 之上参与外推。
  写入后服务端下发 `config` 重建 `Aimer`，不必重启 pvision；重启也不会丢（已写进 yaml）
- 实车帧率约 100+ fps，瓶颈在推理而不是相机（海康 DA0213802，1440×1080，曝光 8 ms）。
  `Target::predict` 的 Q 用分段白噪模型（`dt⁴/4`、`dt³/2`、`dt²`），随 dt 自动缩放，
  帧率变化不需重调 `v1`/`v2`；`R_dig` 是每次观测的方差，与帧率无关。
  按帧计的门限（`min_detect_count` 5、`max_temp_lost_count` 25/75）换帧率时按毫秒折算（100 fps 下分别为 50 / 250 / 750 ms）
- `infer_ms` 只计 `request_.infer()`（OpenVINO 净推理），不含 letterbox、解码、NMS、传统角点修正与 PnP；
  100 fps 下由 `pvision.cpp` 的 fps 与各段耗时共同决定实际延迟
- 推流上限 60 fps：车端 `pvision.cpp` clamp、`system.py` 校验、设置页选项三处一致；服务端推送节流 `PUSH_S = 0.012`
- 画面带宽用**目标码率**（kbps）而不是质量：车端按每帧字节预算在 JPEG 质量 30~95 之间自适应，网页只设想要的带宽。
  缩放单独保留：分辨率按平方影响 CPU 与流量，0.5 缩放 + 2 Mbps 是 WiFi 下的稳妥组合
- 曲线两种状态：实时跟随最新帧；暂停后窗口钉在暂停时刻、可自由缩放。拖动=回看，滚轮=回实时，暂停中滚轮才缩放。
  Y 轴按当前可见 X 范围自适应，两侧刻度区滚轮单独缩 Y；通道互斥（运动预测单选、云台追踪分偏航/俯仰两条）
- 日志统一在 `logs/`，只有三份、格式一致：
  `pvision.log`（spdlog 固定文件名，8 MB × 5 份滚动，`[YYYY-MM-DD HH:MM:SS.mmm] [级别] 内容`）、
  `web.log`（调试台，`[YYYY-MM-DD HH:MM:SS] [web] 内容`）、`service.log`（启动器输出，手动与 systemd 同一处）。
  `PVISION_LOG_STDOUT=0` 让 info 只进 pvision.log，控制台只留告警，同一行不会落进两个文件
- 诊断包 `logs/diag-*.zip`：`frames.jsonl`（每行一帧遥测）+ `images/`（约 10 fps、最多 200 张）+ `meta.json`（参数快照、
  页面上下文与用户备注），按「导出总量上限」回收。5 s 窗口实测约 0.6 MB

## 标定

- 内参与手眼共用同一批抓拍：内参要求**棋盘格动、相机不动**；手眼要求**棋盘格固定、云台带动相机**转多个偏航 / 俯仰
- 当前内参：相机 DA0213802，1440×1080；11×8 / 15 mm 棋盘 24 张，RMS 0.31 px（旧注释里的 0.1833 px 是另一组数据）

## 参数与网页

- 参数文件统一放 `configs/`：`real.yaml` 与 `sim.yaml` 都是完整配置，默认项登记在 `configs/system.yaml` 的 `default` 段；`configs/` 不入库（每台机器自己标定、自己调参），仓库只放 `configs.default/` 模板
- 页内不再单独提供应用 / 保存入口，统一走页头的「应用到内存 / 保存到文件 / 重新加载 / 设为默认」
- 实车页面的参数改动即改即生效：前端分区连带重建识别网络，相机参数变化会重开相机
- 网页帧字段由 `web/frames.py` 统一生成，实车与仿真共用同一套通道含义
- 页签支持 URL hash：`http://<ip>:8765/#camera-cal` 直接打开相机标定页（可截图、可分享）

## 上车验证清单（用户自测，不由 AI 代劳）

- 静止靶三个距离各打一组，确定 pitch 近点 / 远点补偿
- 小陀螺只自转跑 10 s，对比朝向观测门控前后的转速读数与命中
- 云台阶跃 / 扫频辨识，替换虚拟云台演示参数
- IMU 与视觉延迟标定，相关系数可信后写入 `image_delay_s`
- 实车画面传输参数（`scale` / `quality` / `fps`）按 WiFi 实测定值
- 串口候选与下位机固件版本核对（旧 A5 / 新 A1、A2）
