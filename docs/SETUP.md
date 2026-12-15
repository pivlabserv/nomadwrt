# Setup

End-to-end setup for a portable OpenWrt x86 router with the nomadwrt panel.

## 1. Flash OpenWrt (x86/64)

1. Download the OpenWrt **x86/64** image (combined, `squashfs` or `ext4`) for a
   recent release (developed against 25.x / apk).
2. Write it to the mini-PC's disk (e.g. with `dd` from a live USB).
3. Boot. Default LAN is `192.168.1.1`; connect a cable and browse to it.

## 2. First login + packages

```sh
ssh root@192.168.1.1          # set a root password first via LuCI or passwd
apk update
apk add $(sed 's/#.*//' packages/base.txt)
```

> Flashing firmware **wipes** installed packages. Re-run the `apk add` after any
> sysupgrade. Config on the keep-list survives; packages do not.

## 3. Fill in secrets

```sh
cp secrets.example secrets.local
vi secrets.local
```

Fill every `CHANGE_ME` you intend to use. At minimum for the full bring-up:
LAN, AP SSID/key, Wi-Fi uplink SSID/key, the WireGuard (VPN) block, and — if you
use it — the break-glass adapter MAC. `secrets.local` is git-ignored.

Also set the **device profile** (interface names) to match your hardware. Check
with:

```sh
ip -br link
uci show network
uci show wireless
```

and update `IFACE_WIFI/IFACE_ETH/IFACE_LTE`, `DEV_WIFI/DEV_ETH/DEV_LTE`,
`STA_WIFI_SECTION`, `VPN_IFACE` accordingly.

## 4a. Install just the panel (quickest path to a working panel)

Safe on a router that already works — it changes nothing but the panel:

```sh
scp -r nomadwrt root@<router>:/root/
ssh root@<router>
cd /root/nomadwrt && sh provision/install-panel.sh
```

Open **`http://<LAN-IP>:8080`**. Verify:

```sh
curl -s "http://<LAN-IP>:8080/cgi-bin/nomadwrt-api?action=status"
logread -e nomadwrt | tail
/etc/init.d/nomadwrt-rollbackd status
```

## 4b. Full bring-up (clean box)

Review `provision/provision-x86.sh` against your hardware first. It sets up the
lifeline and break-glass **before** the VPN killswitch on purpose — installing
the WireGuard proto restarts netifd and can bounce the AP radios.

```sh
cd /root/nomadwrt && sh provision/provision-x86.sh
```

## 5. Break-glass (always-on wired recovery)

A dedicated USB-Ethernet adapter on the router (`192.168.9.0/31`), pinned to one
MAC, in an isolated zone (SSH/LuCI in, no internet out). On the laptop side, set
its USB-Ethernet adapter to a static `192.168.9.1/31`, bound by MAC:

```ini
# /etc/systemd/network/10-breakglass.network
[Match]
MACAddress=AA:BB:CC:DD:EE:FF
[Network]
Address=192.168.9.1/31
```

Test: unplug the uplink / disable Wi-Fi — SSH to `192.168.9.0` must still work.
That is the whole point of a break-glass port.

## 6. After every firmware flash

```sh
apk add $(sed 's/#.*//' packages/base.txt)   # packages are wiped by flash
# re-run install-panel.sh if the panel files were not on the keep-list
```

## Troubleshooting

- **Panel 500 "lib missing"** — `panel-lib.sh` not at `/usr/lib/nomadwrt/`.
  Re-run `install-panel.sh`.
- **Panel unreachable** — the uhttpd `nomadwrt` instance binds to the LAN IP;
  confirm `uci show uhttpd.nomadwrt` and that `PANEL_PORT` is free.
- **Shebang / `\r` errors** — files checked out with CRLF. `install-panel.sh`
  strips them; otherwise `sed -i 's/\r$//' <file>`.
- **A switch stranded me** — wait out the rollback countdown; `nomadwrt-rollbackd`
  restores the last-good config. Break-glass is the ultimate fallback.
