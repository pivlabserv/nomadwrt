# nomadwrt

A portable **OpenWrt travel router on bare-metal x86** (a mini-PC) with its own
lightweight **web management panel** — one page you open by IP that shows status
and lets you switch uplink safely, with **automatic rollback** of any change that
could cut you off.

Built for field use: a single trusted LAN (Wi-Fi), a hardened fail-closed VPN
path for clients, an out-of-band lifeline, and a wired break-glass port — so you
can always get back in.

> **Status:** v0.2.0 — deployed and running on an x86 box (Intel DN2800); panel,
> provisioning, and a diagnostics / auto-recovery layer. See [Roadmap](#roadmap).

---

## Screenshot

![nomadwrt panel — live status, topology, uplink switching, Wi-Fi management](docs/panel.png)

*Rendered with placeholder data — no real IPs, SSIDs or keys. One page: live topology,
status tiles, security checks (DNS-leak / kill-switch / IPv6), per-band Wi-Fi management,
mesh & P2P links, uplink switching, and Panic.*

---

## Why

Ready-made "companion app" panels for travel routers are tied to specific ARM
boards or to a single vendor's firmware. On a generic x86 mini-PC running stock
OpenWrt there is no simple, self-hosted panel for the one job you actually do in
the field: **pick the uplink and join a new Wi-Fi — without locking yourself
out.** nomadwrt is that panel, plus the provisioning to stand the box up.

## Features

- **Panel** — a dependency-free page served by uhttpd, polled live:
  - a clickable **topology diagram** (uplink sources → router → your APs) that
    lights up what is actually connected;
  - **status tiles**: active **uplink** (+ signal), **VPN**, **TOR** (onion),
    **clients**;
  - three big **uplink** buttons — **Wi-Fi / Ethernet / LTE** — plus **Scan
    Wi-Fi** and join;
  - **auto-rollback**: every risky change is applied behind a countdown; if you
    do not confirm you are still connected, it reverts to the last-good config;
  - **Security & network**: exit-IP check, **DNS-leak test**, encrypted-DNS
    status, IPv6 state, and a **kill-switch test** (fail-closed assertions);
  - **Mesh & P2P**: NetBird + Tailscale lifelines and a direct **WireGuard** link
    to the lab;
  - **"Connect to a public network"** (hotel / airport / café) captive-portal
    helper, **uplink-MAC randomisation**, **VPN reconnect**, and a **Panic**
    (cut-all-uplinks) button.
  - **installable PWA** — add it to an Android (or desktop) home screen for a
    full-screen, offline-ready app shell; live data is still fetched fresh from
    the router, never cached. See [Install on Android](#install-on-android).
- **Diagnostics & auto-recovery** — reboot-safe persistent logging, a 60-second
  health snapshot, and a hardware **watchdog** that reboots the box if it hangs.
  See [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).
- **Provisioning** — a generic, secret-free x86 bring-up script: fail-closed
  WireGuard killswitch (policy-routing table + blackhole + nftables), IPv6 off,
  DNS-lock, out-of-band lifeline, and a MAC-pinned wired **break-glass** port.
- **Pentest profile (optional)** — a clearly-scoped package list for
  **authorized testing only** (see [docs/AUTHORIZED-TESTING.md](docs/AUTHORIZED-TESTING.md)).
- **No secrets in the repo** — everything real lives in a git-ignored
  `secrets.local`; `secrets.example` is the template.

## Hardware

Any x86 mini-PC that runs an OpenWrt x86/64 image, with at least:
- one Ethernet port (wired WAN / LAN),
- a Wi-Fi radio that supports AP + STA (repeater uplink),
- optional LTE modem (ModemManager) and a USB-Ethernet adapter for break-glass.

Developed against OpenWrt 25.x (apk package manager).

## Repo layout

```
panel/        the web panel — UI + CGI backend + rollback daemon
  www/nomadwrt/   index.html, style.css, app.js
  cgi-bin/         nomadwrt-api         (ash CGI dispatcher)
  lib/             panel-lib.sh          (status, uplink, wifi, rollback engine)
  init.d/          nomadwrt-rollbackd   (procd rollback daemon)
diag/         diagnostics + auto-recovery: snap.sh (health), logcap.sh (rotate),
              nomad-logger + nomad-watchdog (init scripts)
config/       generic /etc/config templates (placeholders, NO secrets)
packages/     apk package lists: base.txt + pentest.txt
provision/    install-panel.sh (panel) · install-diag.sh (logging + watchdog)
              · provision-x86.sh (full bring-up)
docs/         SETUP · ARCHITECTURE · DIAGNOSTICS · AUTHORIZED-TESTING · ONION
secrets.example   template -> copy to secrets.local (git-ignored) and fill
```

## Quick start

### 1. Just the panel (on a router that already works)

```sh
# on your workstation
scp -r nomadwrt root@<router>:/root/
# on the router
cd /root/nomadwrt
sh provision/install-panel.sh
```

Open **`http://<router-LAN-IP>:8080`**. The installer touches nothing but the
panel (no network/firewall/VPN changes) and is safe to re-run.

Optional, recommended on flaky hardware — add the diagnostics + watchdog layer:

```sh
sh provision/install-diag.sh
```

See [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).

### 2. Full bring-up (a clean x86 box)

```sh
cp secrets.example secrets.local   # fill in your real values
# review provision/provision-x86.sh against your hardware, then:
sh provision/provision-x86.sh
```

See [docs/SETUP.md](docs/SETUP.md) for the full walkthrough.

## Install on Android

The panel is an installable **PWA** (Progressive Web App): add it to your phone's
home screen and it launches full-screen like a native app, with an offline-ready
app shell. Live status (exit IP, Wi-Fi, VPN, …) is always fetched fresh from the
router and is **never** served from the cache, so what you see is real.

1. Open the panel in **Chrome** on Android: `https://<router-LAN-IP>:<port>`.
2. Menu **⋮ → Add to Home screen** (Chrome usually offers an **Install** prompt
   on its own).
3. Launch **nomadwrt** from the home screen — standalone, dark-themed, with a
   maskable icon.

> **Prerequisite — the panel must be served over HTTPS.**
> Service workers (what makes the panel installable and offline-capable) only run
> in a *secure context*: **HTTPS**, or `localhost` / `127.0.0.1`. The router
> currently serves the panel over **plain HTTP on the LAN IP**, where the browser
> refuses to register the service worker — so on-device install first needs
> uhttpd to serve the `nomadwrt` instance over HTTPS with a **self-signed**
> certificate. On OpenWrt that is the uhttpd TLS module plus `px5g` (the exact
> package names depend on your build — e.g. `uhttpd-mod-tls` + `px5g-wolfssl`):
>
> ```sh
> # on the router (OpenWrt, apk)
> apk add uhttpd-mod-tls px5g-wolfssl
> # self-signed cert/key for the panel
> px5g selfsigned -days 3650 -newkey rsa:2048 \
>   -keyout /etc/nomadwrt/panel.key -out /etc/nomadwrt/panel.crt -subj /CN=nomadwrt
> # point the nomadwrt uhttpd instance at it and add an HTTPS listener
> uci add_list uhttpd.nomadwrt.listen_https="<LAN_IP>:<https-port>"
> uci set uhttpd.nomadwrt.cert="/etc/nomadwrt/panel.crt"
> uci set uhttpd.nomadwrt.key="/etc/nomadwrt/panel.key"
> uci commit uhttpd && /etc/init.d/uhttpd restart
> ```
>
> A self-signed cert triggers a one-time browser trust warning on the LAN — accept
> it. This HTTPS step overlaps with the planned **panel login + self-signed
> HTTPS** hardening (see [Roadmap](#roadmap)) and is **deferred** for now. Until
> then you can still try the PWA from a desktop by serving the
> `panel/www/nomadwrt/` folder over `http://127.0.0.1:<port>`.

## Secrets

The repo is generic by construction. Real keys, SSIDs, MACs, IPs and endpoints
live **only** in `secrets.local`, which `.gitignore` excludes. Never commit it.
Copy `secrets.example`, fill it, keep it local.

## Security model (minimal: no auth yet)

- The panel binds to the **LAN address only** and runs as root (uhttpd CGI).
  Access control is "reachable only from the trusted LAN"; there is no login yet.
- A **token/login** in front of the panel is the first hardening step before
  exposing it any wider — see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Request input is never passed to a shell `eval`; values flow into `uci set`.

## Roadmap

- [x] Tor (onion routing) on/off toggle in the panel.
- [x] Diagnostics + hardware watchdog (persistent logs, health snapshots, auto-reboot).
- [ ] Token/login + CSRF on the panel.
- [x] Wi-Fi management (rename SSID, password, channel, enable/disable) from the panel — behind auto-rollback.
- [ ] Lighten the status poll (don't shell out to `logread` on every 3 s tick).
- [ ] onion-over-VPN / obfs4 bridges so the onion path works on hostile uplinks.
- [ ] Replace the shell backend with a small **Go daemon** (same JSON contract).
- [ ] A native **LuCI app** variant of the panel (Lua), for admins who want it
      inside the OpenWrt admin UI.
- [ ] Persist the rollback deadline across reboot.

## License

MIT - see [LICENSE](LICENSE).

---

Use responsibly. The pentest profile is for systems you own or are authorized to
test. See [docs/AUTHORIZED-TESTING.md](docs/AUTHORIZED-TESTING.md).
