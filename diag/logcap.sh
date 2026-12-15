#!/bin/sh
# cap persistent syslog on USB: rotate at MAX, keep one archive.
F=/root/nomad/syslog
MAX=4194304
sz=0; [ -f "$F" ] && sz=$(wc -c < "$F" 2>/dev/null)
if [ "${sz:-0}" -gt "$MAX" ] 2>/dev/null; then
  /etc/init.d/nomad-logger stop 2>/dev/null
  mv "$F" "$F.1" 2>/dev/null
  /etc/init.d/nomad-logger start 2>/dev/null
fi