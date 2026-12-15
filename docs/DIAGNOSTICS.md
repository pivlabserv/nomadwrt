# Diagnostics & auto-recovery

nomadwrt runs on cheap bare-metal x86 (the reference box is an Intel DN2800 with
OpenWrt on a USB stick). Old hardware plus an OS on a USB stick means the
occasional **hard hang**: the Wi-Fi keeps beaconing (so the SSID is still
visible) but the box stops serving DHCP and routing — *"I can see the network
but can't connect"*. On the next reboot the RAM log is gone, so there is nothing
left to diagnose from.

This layer leaves evidence behind **and** lets the box recover itself. Install it
with `provision/install-diag.sh`. Everything lives under `/root/nomad/` on the
box's local storage and every file is size-capped.

## 1. Reboot-safe persistent syslog — `nomad-logger`

`/etc/init.d/nomad-logger` runs `logread -f >> /root/nomad/syslog`: it **appends**
the live log stream to a file and never truncates it, so the log from *before* a
crash survives the reboot. `logcap.sh` (cron, every 5 min) rotates it at 4 MB and
keeps one `.1` archive, bounding it to ~8 MB.

> **Why not OpenWrt's built-in `log_file`?** Setting
> `system.@system[0].log_file` makes logd write to a file — but logd
> **truncates that file every time it (re)starts**, including on boot. We
> verified it: a marker written before a logd restart is gone afterwards. So the
> built-in option would wipe exactly the logs we want to keep across a reboot.
> The appender sidesteps that.

## 2. Health snapshot — `snap.sh`

Cron runs `snap.sh` every 60 s; it appends one line to `/root/nomad/health.log`:

```
2026-… up=…s load=…/…/… memavKB=… memfrKB=… temp=… wifi=3 dns=2 cgi=0 procs=156 usberr=1 root=10%
```

- **temp** — thermal zone (milli-°C); a climb before a freeze points at thermal.
- **wifi** — number of live Wi-Fi interfaces; a drop to 0 points at a radio wedge.
- **usberr** — count of USB / EXT4 reset/error lines in `dmesg`; a jump points at
  the USB rootfs stalling (the prime suspect on a USB-booted x86 box).
- **memav / memfr** — a steady fall points at a memory leak.
- **cgi** — concurrent panel CGI processes; a pile-up means the status poll is
  stacking up.
- **dns** — dnsmasq process count (DHCP/DNS alive); `0` means the resolver died.
- **root** — rootfs use %; a climb warns the USB stick is filling.

After a hang + reboot, the **last line before the gap** shows what the box was
doing in its final minute. `health.log` is rotated at 2 MB (keeps one `.1`).

## 3. Hardware watchdog — `nomad-watchdog`

`kmod-itco-wdt` drives the Intel TCO watchdog present on NM10 / ICH chipsets.
`/etc/init.d/nomad-watchdog` opens `/dev/watchdog` and feeds it every 8 s
(30 s hardware timeout). If the whole system hangs, feeding stops and the
**hardware reboots the box in ~30 s** — so in the field it recovers itself
instead of staying dark until someone pulls power.

- **Magic close** — a clean `nomad-watchdog stop` writes the magic `V` byte
  first, which disarms the watchdog, so stopping the service does **not** reboot
  the box.
- procd does not manage this watchdog (it decides "offline" at boot, before the
  module is loaded), so the petter owns `/dev/watchdog`. If a future boot has
  procd adopt the device first, the petter sees it online and steps aside.

> The reboot-on-hang path itself is **not** live-tested (you cannot safely force
> a real hang). What is verified: the module binds the chip, the petter holds and
> feeds `/dev/watchdog`, and a clean stop does not reboot.

## Reading it after a hang

```sh
tail -50 /root/nomad/health.log    # the lead-up: temp? wifi=0? usberr jump?
less     /root/nomad/syslog        # daemon / kernel messages up to the freeze
```

## Storage / wear

All writes are small and size-capped (~12 MB total). On the reference box that is
~1.4 % of the free root partition, so an 8 GB stick has room to spare — remote log
shipping is **not** needed for capacity. (It is only worth it for robustness: to
keep the final log lines off the very storage you suspect is stalling.) Rotation
keeps flash wear low.
