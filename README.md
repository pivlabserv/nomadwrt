# nomadwrt

A portable **OpenWrt travel router on bare-metal x86** (a mini-PC) with its own
lightweight **web management panel** — one page you open by IP that shows status
and lets you switch uplink safely, with **automatic rollback** of any change that
could cut you off.

Built for field use: a single trusted LAN (Wi-Fi), a hardened fail-closed VPN
path for clients, an out-of-band lifeline, and a wired break-glass port — so you
can always get back in.

> **Status:** MVP. Panel + provisioning skeleton. See [Roadmap](#roadmap).

---

## Why

Ready-made "companion app" panels for travel routers are tied to specific ARM
boards or to a single vendor's firmware. On a generic x86 mini-PC running stock
OpenWrt there is no simple, self-hosted panel for the one job you actually do in
the field: **pick the uplink and join a new Wi-Fi — without locking yourself
out.** nomadwrt is that panel, plus the provisioning to stand the box up.

## Features

- **Panel (MVP)** — a dependency-free page served by uhttpd:
  - status tiles: active **uplink**, **VPN** state, **cebulka** (onion) state;
  - three big buttons: **Wi-Fi / Ethernet / LTE**;
  - **Scan Wi-Fi** and join a new network;
  - **auto-rollback**: every risky change is applied behind a countdown; if you
    do not confirm you are still connected, it reverts to the last-good config.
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
  init.d/          nomadwrt-rollbackd   (procd watchdog)
config/       generic /etc/config templates (placeholders, NO secrets)
packages/     apk package lists: base.txt + pentest.txt
provision/    install-panel.sh (panel only) · provision-x86.sh (full bring-up)
docs/         SETUP · ARCHITECTURE · AUTHORIZED-TESTING · CEBULKA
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

### 2. Full bring-up (a clean x86 box)

```sh
cp secrets.example secrets.local   # fill in your real values
# review provision/provision-x86.sh against your hardware, then:
sh provision/provision-x86.sh
```

See [docs/SETUP.md](docs/SETUP.md) for the full walkthrough.

## Secrets

The repo is generic by construction. Real keys, SSIDs, MACs, IPs and endpoints
live **only** in `secrets.local`, which `.gitignore` excludes. Never commit it.
Copy `secrets.example`, fill it, keep it local.

## Security model (MVP)

- The panel binds to the **LAN address only** and runs as root (uhttpd CGI).
  Access control in the MVP is "reachable only from the trusted LAN".
- A **token/login** in front of the panel is the first hardening step before
  exposing it any wider — see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Request input is never passed to a shell `eval`; values flow into `uci set`.

## Roadmap

- [ ] Token/login + CSRF on the panel.
- [ ] cebulka (onion) on/off toggle in the panel (CLI already exists).
- [ ] Replace the shell backend with a small **Go daemon** (same JSON contract).
- [ ] A native **LuCI app** variant of the panel (Lua), for admins who want it
      inside the OpenWrt admin UI.
- [ ] Persist the rollback deadline across reboot.

## License

TBD (add before publishing).

---

Use responsibly. The pentest profile is for systems you own or are authorized to
test. See [docs/AUTHORIZED-TESTING.md](docs/AUTHORIZED-TESTING.md).
