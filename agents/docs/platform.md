# 平台与环境

依据 2026-11-25 读代码整理；Windows 原生编译还没有试过。

## 结论

- 实车：Ubuntu 原生（小电脑），保持现状
- 开发与仿真：Windows 上用 WSL2 Ubuntu，与车上同一套工具链和依赖
- 新写的代码（Web 网关、仿真）只用标准库和跨平台库，保留以后在 Windows 原生编译的可能；暂不维护 Windows 原生构建

## 现有代码里依赖 Linux 的地方

| 位置 | 依赖 | Windows 原生要做的事 |
|---|---|---|
| `tools/plotter.cpp` | `arpa/inet.h`、`sys/socket.h`、`unistd.h` | 改用 Winsock 或跨平台网络库 |
| `io/socketcan.hpp`、`io/cboard.*` | SocketCAN | Windows 没有对应实现；哨兵 CDC 链路用不到 |
| `io/hikrobot/hikrobot.cpp` | libusb 复位相机；CMake 链接 Linux 版 MVS 路径 | MVS 有 Windows 版，需要改 CMake 路径，libusb 复位要另写 |
| `io/CMakeLists.txt` | 无条件链接 `MVSDK`（迈德威视） | 同上，或清理时去掉 |
| `CMakeLists.txt:18` | OpenVINO 默认路径 `/opt/intel/...` | 用 `-DOpenVINO_DIR` 指定 |
| 7 个文件用 `M_PI` | MSVC 需要 `_USE_MATH_DEFINES` | 加编译定义 |
| `start.sh` 等脚本、udev | bash、`/dev/c_board` | Windows 下串口叫 `COMx` |
| `io/serial` | 已带 `win.cc` 实现 | 无需改动 |

## WSL2 的注意点

- USB 设备（相机、下位机 CDC）要用 `usbipd-win` 转发进 WSL；海康 USB3 相机经转发后的帧率和稳定性需要实测，实车调试仍在 Ubuntu 上做
- 网络：WSL 里的服务默认只能从 Windows 本机的 `localhost` 访问；手机要访问时，需要开 mirrored 网络模式（`.wslconfig` 里设 `networkingMode=mirrored`），或用 `netsh interface portproxy` 转发端口
- GPU：WSL2 支持 NVIDIA CUDA；Intel 核显跑 OpenVINO GPU 插件需要装 Intel compute runtime，需要实测
- 代码放在 WSL 自己的文件系统（`~/`）里编译，放在 `/mnt/e/` 下编译会慢很多
