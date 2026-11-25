#!/usr/bin/env bash
# sp.sh — sp_cdc 自瞄启停与系统服务管理
# 用法：scripts/sp.sh {build|start|stop|status|install|uninstall}
#   build      编译 C++ 目标和 Web 仿真
#   start      前台启动自瞄（Ctrl+C 停止）
#   start-web  前台启动调试台（Ctrl+C 停止）
#   stop       停止后台自瞄和调试台
#   status     查看运行状态
#   install    注册 systemd 服务和 sudo 规则
#   uninstall  删除 systemd 服务和 sudo 规则

set -euo pipefail

SCRIPT="$(realpath "${BASH_SOURCE[0]}")"
ROOT="$(realpath "$(dirname "$SCRIPT")/..")"
LOG_DIR="$ROOT/logs"
BUILD="$ROOT/build"

AIM_BIN="$BUILD/sentry_minipc"
AIM_CFG="$ROOT/configs/sentry.yaml"
WEB_SERVE="$ROOT/web/serve.py"

AIM_SERVICE="sp-aim"
WEB_SERVICE="sp-web"
SUDOERS="/etc/sudoers.d/sp-vision"
AIM_UNIT="/etc/systemd/system/$AIM_SERVICE.service"
WEB_UNIT="/etc/systemd/system/$WEB_SERVICE.service"

# 自动从 default_config 读取当前选用的配置
get_default_config() {
    local ptr="$ROOT/configs/default_config"
    if [[ -f "$ptr" ]]; then
        cat "$ptr"
    else
        echo "configs/sentry.yaml"
    fi
}

cmd_build() {
    echo "[build] 编译 C++ 目标..."
    mkdir -p "$BUILD"
    cmake -S "$ROOT" -B "$BUILD" \
        ${OpenVINO_DIR:+-DOpenVINO_DIR="$OpenVINO_DIR"} -DCMAKE_BUILD_TYPE=Release -q
    cmake --build "$BUILD" -j"$(nproc)" --target sentry_minipc
    echo "[build] 构建 Web 仿真..."
    python3 "$ROOT/web/build.py"
    echo "[build] 完成"
}

cmd_start() {
    local cfg="$ROOT/$(get_default_config)"
    echo "[start] 自瞄进程（$cfg）"
    mkdir -p "$LOG_DIR"
    exec "$AIM_BIN" "$cfg"
}

cmd_start_web() {
    echo "[start-web] 调试台"
    mkdir -p "$LOG_DIR"
    exec python3 "$WEB_SERVE"
}

cmd_stop() {
    pkill -x sentry_minipc 2>/dev/null && echo "[stop] sentry_minipc 已停止" || echo "[stop] sentry_minipc 未运行"
    pkill -f "web/serve.py" 2>/dev/null && echo "[stop] serve.py 已停止" || echo "[stop] serve.py 未运行"
}

cmd_status() {
    if command -v systemctl &>/dev/null && systemctl list-units --no-legend "$AIM_SERVICE.service" "$WEB_SERVICE.service" 2>/dev/null | grep -q .; then
        systemctl status "$AIM_SERVICE" "$WEB_SERVICE" --no-pager || true
    else
        echo "--- sentry_minipc ---"
        pgrep -a sentry_minipc || echo "未运行"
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
    echo "[install] 注册 systemd 服务（用户 $USER_NAME）"
    # 自瞄服务
    sudo tee "$AIM_UNIT" > /dev/null <<UNIT
[Unit]
Description=sp_cdc 哨兵自瞄
After=network.target

[Service]
Type=simple
User=$USER_NAME
WorkingDirectory=$ROOT
ExecStart=$SCRIPT start
Restart=always
RestartSec=2
StandardOutput=append:$LOG_DIR/aim.log
StandardError=append:$LOG_DIR/aim.log

[Install]
WantedBy=multi-user.target
UNIT
    # 调试台服务（有连接才占用 CPU，无连接时 serve.py 本身很轻量）
    sudo tee "$WEB_UNIT" > /dev/null <<UNIT
[Unit]
Description=sp_cdc Web 调试台
After=network.target $AIM_SERVICE.service

[Service]
Type=simple
User=$USER_NAME
WorkingDirectory=$ROOT
ExecStart=$SCRIPT start-web
Restart=always
RestartSec=3
StandardOutput=append:$LOG_DIR/web.log
StandardError=append:$LOG_DIR/web.log

[Install]
WantedBy=multi-user.target
UNIT
    # sudo 规则（只放行服务重启与重启整机）
    sudo tee "$SUDOERS" > /dev/null <<RULES
# sp_cdc 网页调试台维护命令
$USER_NAME ALL=(ALL) NOPASSWD: /bin/systemctl restart $AIM_SERVICE
$USER_NAME ALL=(ALL) NOPASSWD: /bin/systemctl restart $WEB_SERVICE
$USER_NAME ALL=(ALL) NOPASSWD: /bin/systemctl reboot
RULES
    sudo chmod 440 "$SUDOERS"
    sudo systemctl daemon-reload
    sudo systemctl enable --now "$AIM_SERVICE" "$WEB_SERVICE"
    echo "[install] 完成：$AIM_SERVICE 和 $WEB_SERVICE 已启动并设为开机自启"
}

cmd_uninstall() {
    if ! command -v systemctl &>/dev/null; then
        echo "[uninstall] 没有 systemd，仅删除日志目录"
        return
    fi
    sudo systemctl stop "$AIM_SERVICE" "$WEB_SERVICE" 2>/dev/null || true
    sudo systemctl disable "$AIM_SERVICE" "$WEB_SERVICE" 2>/dev/null || true
    sudo rm -f "$AIM_UNIT" "$WEB_UNIT" "$SUDOERS"
    sudo systemctl daemon-reload
    echo "[uninstall] 完成"
}

case "${1:-}" in
    build)       cmd_build ;;
    start)       cmd_start ;;
    start-web)   cmd_start_web ;;
    stop)        cmd_stop ;;
    status)      cmd_status ;;
    install)     cmd_install ;;
    uninstall)   cmd_uninstall ;;
    *)
        echo "用法: $0 {build|start|stop|status|install|uninstall}"
        echo "  build       编译 C++ 和 Web 仿真"
        echo "  start       前台启动自瞄（配置取 configs/default_config，默认 sentry.yaml）"
        echo "  start-web   前台启动调试台（http://127.0.0.1:8766/）"
        echo "  stop        停止所有后台进程"
        echo "  status      查看运行状态"
        echo "  install     注册 systemd 服务和 sudo 规则（需要 sudo）"
        echo "  uninstall   删除服务和 sudo 规则"
        exit 1 ;;
esac
