#!/bin/sh
# ===========================================================================
# nomadwrt - install-diag.sh
# Installs the diagnostics + auto-recovery layer onto an EXISTING OpenWrt box:
#   * nomad-logger    - reboot-safe persistent syslog on local storage.
#                       (logread -f appender; OpenWrt's uci `log_file` is NOT
#                        used - it TRUNCATES on logd restart, so it would lose
#                        the pre-crash log after a reboot.)
#   * health snapshot - one line / 60 s (uptime, load, RAM, temp, wifi count,
#                       usb-errors, dns, procs, cgi, root%) so the last sample before a
#                       freeze shows the lead-up. Rotated.
#   * hardware watchdog - iTCO watchdog + a magic-close petter, so a full
#                         system hang auto-reboots the box instead of staying
#                         dark until someone pulls power.
#
# Safe: touches logging/cron/watchdog only - no network/firewall/VPN changes.
# Idempotent. RUN ON THE ROUTER, from a copy of this repo:
#   cd /root/nomadwrt && sh provision/install-diag.sh
# ===========================================================================
set -e

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NOMAD_DIR="/root/nomad"           # on x86/ext4 this is local storage (often a USB stick)
WDT_KMOD="kmod-itco-wdt"          # Intel TCO watchdog (NM10 / ICH family)

echo "== nomadwrt diagnostics install =="
[ -d /etc/init.d ] || { echo "!! not an OpenWrt box. Abort."; exit 1; }
mkdir -p "$NOMAD_DIR"

# --- scripts ---
cp "$REPO/diag/snap.sh"        "$NOMAD_DIR/snap.sh"
cp "$REPO/diag/logcap.sh"      "$NOMAD_DIR/logcap.sh"
cp "$REPO/diag/nomad-logger"   /etc/init.d/nomad-logger
cp "$REPO/diag/nomad-watchdog" /etc/init.d/nomad-watchdog
for f in "$NOMAD_DIR/snap.sh" "$NOMAD_DIR/logcap.sh" /etc/init.d/nomad-logger /etc/init.d/nomad-watchdog; do
	sed -i 's/\r$//' "$f" 2>/dev/null || true
	chmod +x "$f"
done

# --- reboot-safe persistent syslog (appender; NOT uci log_file - see header) ---
/etc/init.d/nomad-logger enable
/etc/init.d/nomad-logger restart 2>/dev/null || /etc/init.d/nomad-logger start

# --- 60s health snapshot + 5-min log rotation (cron) ---
touch /etc/crontabs/root
grep -v "$NOMAD_DIR/" /etc/crontabs/root > /tmp/nomad.cron 2>/dev/null || true
printf '%s\n' "* * * * * $NOMAD_DIR/snap.sh" "*/5 * * * * $NOMAD_DIR/logcap.sh" >> /tmp/nomad.cron
mv /tmp/nomad.cron /etc/crontabs/root
/etc/init.d/cron enable 2>/dev/null || true
/etc/init.d/cron restart 2>/dev/null || /etc/init.d/cron start

# --- hardware watchdog (auto-reboot on a full hang) ---
if [ ! -c /dev/watchdog ]; then
	echo "   installing $WDT_KMOD ..."
	apk add "$WDT_KMOD" 2>/dev/null || opkg install "$WDT_KMOD" 2>/dev/null || \
		echo "   !! could not install $WDT_KMOD (no internet?) - watchdog skipped"
	modprobe iTCO_vendor_support 2>/dev/null || true
	modprobe iTCO_wdt 2>/dev/null || true
fi
printf '%s\n' iTCO_vendor_support iTCO_wdt > /etc/modules.d/50-nomad-itco
if [ -c /dev/watchdog ]; then
	/etc/init.d/nomad-watchdog enable
	/etc/init.d/nomad-watchdog restart 2>/dev/null || /etc/init.d/nomad-watchdog start
	echo "   watchdog armed (petter feeds /dev/watchdog; clean stop disarms via magic-close)"
else
	echo "   note: /dev/watchdog absent - watchdog not armed (check: dmesg | grep iTCO)"
fi

# --- keep diag files across sysupgrade ---
for p in "$NOMAD_DIR/snap.sh" "$NOMAD_DIR/logcap.sh" \
         /etc/init.d/nomad-logger /etc/init.d/nomad-watchdog \
         /etc/modules.d/50-nomad-itco; do
	grep -qxF "$p" /etc/sysupgrade.conf 2>/dev/null || echo "$p" >> /etc/sysupgrade.conf
done

echo
echo "== done. After the next hang + reboot, read:"
echo "     tail -50 $NOMAD_DIR/health.log      # state in the 60 s before the freeze"
echo "     less     $NOMAD_DIR/syslog          # daemon / kernel messages"
echo "   watchdog:  ps w | grep '[d]ev/watchdog'   (petter present = armed)"