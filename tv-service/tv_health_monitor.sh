#!/bin/sh
LOG_FILE="/tmp/tv_online_monitor.log"
MAX_LINES=3000

echo "=== Запуск онлайн-мониторинга TV [$(date "+%Y-%m-%d %H:%M:%S")] ===" > "$LOG_FILE"

while true; do
  DATE=$(date "+%H:%M:%S")

  # Память
  MEM=$(free -m 2>/dev/null | awk '/Mem:/ {printf "%dM free / %dM avail | %dM used / %dM total", $4, $7, $3, $2} /Swap:/ {printf " | swap: %dM used", $3}')

  # Процессы
  NODE_STAT=$(ps -eo pid,comm,rss,pcpu 2>/dev/null | awk '/node/ {printf "pid=%s rss=%dM cpu=%.1f%% ", $1, $3/1024, $4}')
  FF_STAT=$(ps -eo pid,comm,rss,pcpu 2>/dev/null | awk '/ffmpeg/ {printf "pid=%s rss=%dM cpu=%.1f%% ", $1, $3/1024, $4}')
  SMP_STAT=$(ps -eo pid,comm,rss,pcpu 2>/dev/null | awk '/starfish/ {printf "pid=%s rss=%dM cpu=%.1f%% ", $1, $3/1024, $4}')
  WEB_STAT=$(ps -eo pid,comm,rss,pcpu 2>/dev/null | awk '/WebAppMgr/ {printf "pid=%s rss=%dM cpu=%.1f%% ", $1, $3/1024, $4}')

  [ -z "$NODE_STAT" ] && NODE_STAT="DEAD / NOT RUNNING"
  [ -z "$FF_STAT" ] && FF_STAT="idle"
  [ -z "$SMP_STAT" ] && SMP_STAT="idle"

  # Данные стрима от сервиса
  POS=$(curl -s --max-time 2 http://127.0.0.1:7788/position 2>/dev/null | sed 's/[{}]//g')
  [ -z "$POS" ] && POS="service_http=OFFLINE"

  # Текущее активное приложение
  APP=$(luna-send -n 1 luna://com.webos.applicationManager/getForegroundAppInfo "{}" 2>/dev/null | grep -o '"appId":"[^"]*"' | cut -d: -f2 | tr -d '"')
  [ -z "$APP" ] && APP="unknown"

  # Системные алерты (memchute, autoReload, oom)
  WARN=$(tail -n 15 /var/log/messages 2>/dev/null | grep -E "memchute|autoReload|oom|SIGKILL|segfault" | tail -n 1)

  LINE="[$DATE] APP: $APP | MEM: $MEM | NODE: $NODE_STAT | FF: $FF_STAT | SMP: $SMP_STAT | WEB: $WEB_STAT | $POS"
  if [ -n "$WARN" ]; then
    LINE="$LINE | ALERT: $WARN"
  fi

  echo "$LINE" >> "$LOG_FILE"

  COUNT=$(wc -l < "$LOG_FILE" 2>/dev/null || echo 0)
  if [ "$COUNT" -gt "$MAX_LINES" ]; then
    tail -n 1500 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "$LOG_FILE"
  fi

  sleep 5
done
