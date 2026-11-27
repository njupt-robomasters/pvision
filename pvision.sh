#!/usr/bin/env bash
# pvision.sh — 自瞄 + 调试台启停与系统服务管理
# 用法：pvision.sh {install-deps|build|run|start|stop|status|install|uninstall}
#   install-deps  安装系统依赖和 OpenVINO
#   build         编译 C++ 目标和 Web 仿真
#   run           前台同时启动自瞄和调试台（Ctrl+C 一起结束）
#   start         通过 systemd 启动
#   stop          通过 systemd 停止
#   status        查看运行状态
#   install       注册 systemd 服务和 sudo 规则
#   uninstall     删除 systemd 服务和 sudo 规则

set -euo pipefail

SCRIPT="$(realpath "${BASH_SOURCE[0]}")"
ROOT="$(realpath "$(dirname "$SCRIPT")")"
LOG_DIR="$ROOT/logs"
BUILD="$ROOT/build"

AIM_BIN="$BUILD/pvision"
WEB_SERVE="$ROOT/web/serve.py"

SERVICE="pvision"
SUDOERS="/etc/sudoers.d/$SERVICE"
UNIT="/etc/systemd/system/$SERVICE.service"
# 旧版本的服务名，注册新服务时顺手清掉，避免两个服务同时抢端口
LEGACY_SERVICE="aim"

get_default_config() {
    local registry="$ROOT/configs/system.yaml"
    local value=""
    if [[ -f "$registry" ]]; then
        value=$(sed -n '/^default:/{n;s/^[[:space:]]*real:[[:space:]]*//p;q}' "$registry" | head -1)
    fi
    echo "${value:-configs/real.yaml}"
}

# configs/ 不入库（每台机器自己标定、自己调参），缺文件时按仓库里的模板补一份
ensure_configs() {
    if compgen -G "$ROOT/configs/*.yaml" > /dev/null; then
        return
    fi
    echo "[configs] configs/ 为空，按 configs.default/ 复制一份"
    mkdir -p "$ROOT/configs"
    cp -n "$ROOT/configs.default/"*.yaml "$ROOT/configs/"
}

get_debug_socket() {
    local cfg="$1"
    local path=""
    if [[ -f "$cfg" ]]; then
        path=$(sed -n 's/^debug_socket:[[:space:]]*//p' "$cfg" | head -1 | tr -d "\"' ")
    fi
    echo "${path:-/tmp/pvision.sock}"
}

cmd_install_deps() {
    echo "[install-deps] 安装系统依赖..."
    sudo apt-get update -qq
    sudo apt-get install -y \
        build-essential cmake git ccache mold ninja-build \
        libopencv-dev libfmt-dev libeigen3-dev \
        libspdlog-dev libyaml-cpp-dev nlohmann-json3-dev \
        libceres-dev libusb-1.0-0-dev screen \
        intel-gpu-tools pciutils \
        pkg-config python3 python3-yaml python3-numpy python3-opencv wget gpg
    echo "[install-deps] 添加 Intel OpenVINO APT 源..."
    wget -qO- https://apt.repos.intel.com/intel-gpg-keys/GPG-PUB-KEY-INTEL-SW-PRODUCTS.PUB \
        | sudo gpg --dearmor -o /usr/share/keyrings/intel-openvino.gpg
    echo 'deb [signed-by=/usr/share/keyrings/intel-openvino.gpg] https://apt.repos.intel.com/openvino/2024 ubuntu22 main' \
        | sudo tee /etc/apt/sources.list.d/intel-openvino-2024.list > /dev/null
    sudo apt-get update -qq
    sudo apt-get install -y libopenvino-dev-2024.4.0 \
        libopenvino-intel-cpu-plugin-2024.4.0 \
        libopenvino-intel-gpu-plugin-2024.4.0 \
        libopenvino-auto-plugin-2024.4.0 \
        libopenvino-hetero-plugin-2024.4.0
    # 核显推理还要能打开 /dev/dri/renderD128：当前用户不在 render 组时 GPU 编译报
    # Context was not initialized 并降级 CPU；加组后重新登录才生效
    if ! id -nG | tr ' ' '\n' | grep -qx render; then
        sudo usermod -aG render,video "$(id -un)"
        echo "[install-deps] 已把 $(id -un) 加入 render/video 组，重新登录后 GPU 推理才可用"
    fi
    # 网页服务的 Python 依赖：标定要用 cv2，参数与仿真要用 numpy、yaml
    if python3 -c "import cv2, numpy, yaml" 2>/dev/null; then
        echo "[install-deps] Python 依赖就绪（cv2 / numpy / yaml）"
    else
        echo "[install-deps] Python 依赖仍缺失：用 python3 -c \"import cv2\" 查看是哪一项"
    fi
    echo "[install-deps] 完成"
    echo ""
    echo "── 相机 SDK 检测 ──────────────────────────────────────────────"
    if [[ -f /opt/MVS/include/MvCameraControl.h ]]; then
        echo "[ok] 海康 MVS SDK 已安装（/opt/MVS）"
    elif [[ -f "$ROOT/io/hikrobot/include/MvCameraControl.h" ]]; then
        echo "[ok] 海康 MVS SDK 使用仓库内备份（io/hikrobot/include/）"
    else
        echo "[!] 未检测到海康 MVS SDK"
        echo "    请从海康官网下载 MVS Linux deb 包并安装："
        echo "    https://www.hikrobotics.com/cn/machinevision/service/download"
        echo "    安装后应出现 /opt/MVS/include/MvCameraControl.h"
        echo "    （仅编译 C++ 主程序需要，Web 仿真不需要）"
    fi
    echo "────────────────────────────────────────────────────────────"
}

cmd_build() {
    echo "[build] 编译 C++ 目标..."
    ensure_configs
    mkdir -p "$BUILD"
    # 切换到 Ninja 时旧的 Makefile build 目录需要清理
    if [[ -f "$BUILD/Makefile" && ! -f "$BUILD/build.ninja" ]]; then
        echo "[build] 检测到旧 Makefile 构建目录，清理后切换到 Ninja..."
        rm -rf "$BUILD"
        mkdir -p "$BUILD"
    fi
    cmake -S "$ROOT" -B "$BUILD" \
        ${OpenVINO_DIR:+-DOpenVINO_DIR="$OpenVINO_DIR"} \
        -DCMAKE_BUILD_TYPE=Release \
        -G Ninja
    local jobs
    jobs="$(nproc)"
    echo "[build] 并行编译 -j$jobs（$jobs 个核心）"
    cmake --build "$BUILD" -j"$jobs" --target pvision pvision_sim camera_rig
    echo "[build] 构建 Web 仿真..."
    python3 "$ROOT/web/build.py"
    echo "[build] 完成"
    echo "[build] 二进制：$BUILD/pvision、$BUILD/pvision_sim、$BUILD/libcamera_rig.so"
}

cmd_run() {
    ensure_configs
    local cfg="$ROOT/$(get_default_config)"
    mkdir -p "$LOG_DIR"

    # 清理残留进程，避免 DebugLink/Web 端口冲突
    pkill -x pvision 2>/dev/null || true
    pkill -f "web/serve.py" 2>/dev/null || true
    # 等进程真正退出（pvision 有多个线程 join，需要时间），再清掉可能残留的套接字文件
    local wait_secs=0
    while pgrep -x pvision >/dev/null 2>&1 && [[ $wait_secs -lt 8 ]]; do
        sleep 0.5
        (( wait_secs++ )) || true
    done
    pkill -9 -x pvision 2>/dev/null || true
    rm -f "$(get_debug_socket "$cfg")"

    local ts; ts="$(date '+%Y-%m-%d %H:%M:%S')"
    echo "[$ts] [pvision] 启动自瞄 + 调试台（Ctrl+C 停止）"
    echo "[$ts] [pvision] 配置文件：$cfg"
    # 调试台的访问地址由 serve.py 绑定端口后逐块网卡打印
    # 自瞄进程：崩溃时打印简洁错误，不输出 core dump 路径
    # 日志：自瞄自己写 logs/pvision.log（固定名 + 按大小滚动），调试台写 logs/web.log。
    # 这里不再重定向自瞄输出，避免同一行日志写进两处
    # PVISION_LOG_STDOUT=0：info 只走 logs/pvision.log，控制台只留告警，避免同一行落进两个文件
    (ulimit -c 0; PVISION_LOG_STDOUT=0 exec "$AIM_BIN" "$cfg") &
    AIM_PID=$!
    python3 "$WEB_SERVE" >> "$LOG_DIR/web.log" 2>&1 &
    WEB_PID=$!
    echo "[pvision] 日志：$LOG_DIR/pvision.log、$LOG_DIR/web.log" 
    # 先解除 trap，避免第二次 Ctrl+C 重入导致反复打印；子进程有 3 s 时间正常退出，否则强杀
    cleanup() {
        trap - INT TERM
        echo
        echo "[pvision] 停止..."
        kill "$AIM_PID" "$WEB_PID" 2>/dev/null || true
        for _ in $(seq 30); do
            kill -0 "$AIM_PID" 2>/dev/null || break
            sleep 0.1
        done
        kill -9 "$AIM_PID" "$WEB_PID" 2>/dev/null || true
        wait "$AIM_PID" "$WEB_PID" 2>/dev/null || true
        exit 130
    }
    trap cleanup INT TERM
    wait $AIM_PID
    code=$?
    if [[ $code -ne 0 && $code -ne 130 && $code -ne 143 ]]; then
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] [pvision] 自瞄进程退出（code=$code），调试台继续运行"
    fi
    wait $WEB_PID 2>/dev/null || true
}

cmd_start() {
    if ! command -v systemctl &>/dev/null; then
        echo "[start] 没有 systemd，请用 pvision.sh run 前台运行"
        exit 1
    fi
    ensure_configs
    sudo systemctl start "$SERVICE"
    echo "[start] $SERVICE 已启动"
}

cmd_stop() {
    if command -v systemctl &>/dev/null && systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
        sudo systemctl stop "$SERVICE"
        echo "[stop] $SERVICE 已停止"
    else
        pkill -x pvision 2>/dev/null && echo "[stop] pvision 已停止" || echo "[stop] pvision 未运行"
        pkill -f "web/serve.py" 2>/dev/null && echo "[stop] serve.py 已停止" || echo "[stop] serve.py 未运行"
    fi
}

cmd_status() {
    if command -v systemctl &>/dev/null && systemctl list-units --no-legend "$SERVICE.service" 2>/dev/null | grep -q .; then
        systemctl status "$SERVICE" --no-pager || true
    else
        echo "--- pvision ---"
        pgrep -a pvision || echo "未运行"
        echo "--- serve.py ---"
        pgrep -fa "web/serve.py" || echo "未运行"
    fi
}

cmd_install() {
    if ! command -v systemctl &>/dev/null; then
        echo "[install] 此机器没有 systemd，跳过服务注册"
        return
    fi
    USER_NAME="$(id -un)"
    # 旧名 aim 的服务与 sudo 规则一并移除，否则它会继续开机自启用旧脚本抢同一套端口
    if [[ -f "/etc/systemd/system/$LEGACY_SERVICE.service" ]]; then
        echo "[install] 移除旧服务 $LEGACY_SERVICE（已改名为 $SERVICE）"
        sudo systemctl disable --now "$LEGACY_SERVICE" 2>/dev/null || true
        sudo rm -f "/etc/systemd/system/$LEGACY_SERVICE.service" "/etc/sudoers.d/$LEGACY_SERVICE"
    fi
    echo "[install] 注册 systemd 服务 $SERVICE（用户 $USER_NAME）"
    sudo tee "$UNIT" > /dev/null <<UNIT
[Unit]
Description=自瞄视觉 + Web 调试台
After=network.target
# 崩溃后无限次自动重启，不做启动次数限制
StartLimitIntervalSec=0

[Service]
Type=simple
User=$USER_NAME
WorkingDirectory=$ROOT
ExecStart=$SCRIPT run
Restart=always
RestartSec=3
# 自瞄与调试台是脚本的子进程，一起收掉，避免重启时残留占用端口
KillMode=mixed
TimeoutStopSec=10
# 自瞄日志由 spdlog 直接写 logs/pvision.log；托管模式下只把启动器与告警留在这里
Environment=PVISION_LOG_STDOUT=0
StandardOutput=append:$LOG_DIR/service.log
StandardError=append:$LOG_DIR/service.log

[Install]
WantedBy=multi-user.target
UNIT
    sudo tee "$SUDOERS" > /dev/null <<RULES
# sp_cdc 网页调试台维护命令
$USER_NAME ALL=(ALL) NOPASSWD: /bin/systemctl restart $SERVICE
$USER_NAME ALL=(ALL) NOPASSWD: /bin/systemctl reboot
RULES
    sudo chmod 440 "$SUDOERS"
    sudo systemctl daemon-reload
    sudo systemctl enable --now "$SERVICE"
    echo "[install] 完成：$SERVICE 已启动；崩溃自动重启、开机自启均已开启（systemctl status $SERVICE 查看）"
}

cmd_uninstall() {
    if ! command -v systemctl &>/dev/null; then
        echo "[uninstall] 没有 systemd"
        return
    fi
    sudo systemctl stop "$SERVICE" 2>/dev/null || true
    sudo systemctl disable "$SERVICE" 2>/dev/null || true
    sudo rm -f "$UNIT" "$SUDOERS"
    sudo systemctl daemon-reload
    echo "[uninstall] 完成"
}

case "${1:-}" in
    install-deps) cmd_install_deps ;;
    build)        cmd_build ;;
    run)          cmd_run ;;
    start)        cmd_start ;;
    stop)         cmd_stop ;;
    status)       cmd_status ;;
    install)      cmd_install ;;
    uninstall)    cmd_uninstall ;;
    *)
        echo "用法: $0 {install-deps|build|run|start|stop|status|install|uninstall}"
        echo "  install-deps  安装系统依赖和 OpenVINO 2024.4"
        echo "  build         编译 C++ 和 Web 仿真"
        echo "  run           前台同时启动自瞄和调试台（Ctrl+C 一起结束）"
        echo "  start         通过 systemd 启动（需已运行 pvision.sh install）"
        echo "  stop          通过 systemd 停止"
        echo "  status        查看运行状态"
        echo "  install       注册 systemd 服务和 sudo 规则（需要 sudo）"
        echo "  uninstall     删除服务和 sudo 规则"
        exit 1 ;;
esac
