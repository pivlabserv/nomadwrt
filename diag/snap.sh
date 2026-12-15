#!/bin/sh
# nomad-health snapshot: one line per run; self-rotating. Writes to USB (/root).
DIR=/root/nomad
OUT=$DIR/health.log
MAX=2097152
mkdir -p "$DIR"
sz=0; [ -f "$OUT" ] && sz=$(wc -c < "$OUT" 2>/dev/null)
[ "${sz:-0}" -gt "$MAX" ] 2>/dev/null && mv "$OUT" "$OUT.1" 2>/dev/null
up=$(cut -d' ' -f1 /proc/uptime 2>/dev/null)
read l1 l5 l15 rest < /proc/loadavg 2>/dev/null
memav=$(awk '/^MemAvailable/{print $2}' /proc/meminfo 2>/dev/null)
memfr=$(awk '/^MemFree/{print $2}' /proc/meminfo 2>/dev/null)
temp=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null)
wifi=$(iwinfo 2>/dev/null | grep -c ESSID)
dns=$(pgrep dnsmasq 2>/dev/null | wc -l)
cgi=$(ps w 2>/dev/null | grep -c '[n]omadwrt-api')
procs=$(ps w 2>/dev/null | wc -l)
usberr=$(dmesg 2>/dev/null | grep -icE 'reset high|i/o error|timed out|ext4-fs error')
rootp=$(df / 2>/dev/null | awk 'NR==2{print $5}')
printf '%s up=%ss load=%s/%s/%s memavKB=%s memfrKB=%s temp=%s wifi=%s dns=%s cgi=%s procs=%s usberr=%s root=%s\n' "$(date '+%F %T')" "$up" "$l1" "$l5" "$l15" "$memav" "$memfr" "$temp" "$wifi" "$dns" "$cgi" "$procs" "$usberr" "$rootp" >> "$OUT" 2>/dev/null