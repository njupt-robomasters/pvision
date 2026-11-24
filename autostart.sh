sleep 5
cd "$(dirname "$0")" || exit 1
mkdir -p logs
screen \
    -L \
    -Logfile "logs/$(date '+%Y-%m-%d_%H-%M-%S').screenlog" \
    -d \
    -m \
    bash -c "./watchdog.sh"
