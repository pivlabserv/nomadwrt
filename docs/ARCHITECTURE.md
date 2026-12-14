# Architecture

## Overview

```
 browser (LAN client)
      │  http://<LAN-IP>:8080
      ▼
 uhttpd  (dedicated 'nomadwrt' instance, LAN-bound)
      │  /           -> /www/nomadwrt/{index.html,style.css,app.js}
      │  /cgi-bin/*  -> /www/nomadwrt/cgi-bin/nomadwrt-api
      ▼
 nomadwrt-api  (ash CGI)  ──sources──▶  /usr/lib/nomadwrt/panel-lib.sh
      │                                      status · uplink · wifi · rollback
      ▼
 uci / ip / wg / iwinfo / ifup           (the actual system changes)
      ▲
      │ enforces deadlines
 nomadwrt-rollbackd  (procd service, independent of uhttpd)
```

The panel is deliberately split into **UI**, a **thin CGI dispatcher**, and a
**library** that does the work. The CGI only parses the request and calls a
library function; nothing in the request is ever passed to `eval`.

## The rollback engine (confirm-or-revert)

Any change that could cut you off (switching uplink, joining a new Wi-Fi) goes
through the same safe-apply pattern:

1. **snapshot** `/etc/config/network` + `/etc/config/wireless` to `/tmp/nomadwrt/rollback/`;
2. **apply** the change (`uci commit` + `network reload` / `wifi reload`);
3. **arm** a deadline in `/tmp/nomadwrt/pending` (token + `deadline = now + ROLLBACK_TIMEOUT`);
4. the browser shows a **countdown**. You press **Keep connection** (→ `confirm`)
   only if you can still reach the panel. If the change stranded you, you press
   nothing;
5. **`nomadwrt-rollbackd`** — a small procd service running independently of the
   web server — notices the deadline pass and **restores the snapshot**, so
   connectivity returns to the last-good state.

Because the daemon is separate from uhttpd, it can recover even when the change
took the panel itself offline (e.g. an AP bounce on a shared radio).

**Known MVP limitation:** the pending marker lives on tmpfs. A reboot during the
countdown window loses it (the applied config stays). Persisting the deadline
across reboot is on the roadmap.

## JSON contract (the seam to a Go daemon)

The UI talks to one endpoint with a stable, tiny JSON contract:

| action        | method | params        | returns |
|---------------|--------|---------------|---------|
| `status`      | GET    | —             | `{uplink,vpn,cebulka,pending,...}` |
| `uplink`      | POST   | `mode`        | `{ok,token,timeout}` |
| `wifi_scan`   | GET    | —             | `{networks:[{ssid,signal,enc}]}` |
| `wifi_join`   | POST   | `ssid,key`    | `{ok,token,timeout}` |
| `confirm`     | POST   | `token`       | `{ok,confirmed}` |
| `rollback`    | POST   | `token`       | `{ok,reverted}` |

The shell backend implements this today. A Go daemon can replace `panel-lib.sh`
behind the exact same contract without touching the UI: point uhttpd's CGI (or a
reverse proxy) at the daemon, keep the endpoints, done.

## On-device file layout

```
/www/nomadwrt/              index.html, style.css, app.js
/www/nomadwrt/cgi-bin/      nomadwrt-api         (0755)
/usr/lib/nomadwrt/          panel-lib.sh          (0644)
/etc/nomadwrt/panel.conf    runtime config (interface names, port, timeout)
/etc/init.d/                 nomadwrt-rollbackd   (0755, procd)
/tmp/nomadwrt/              pending + rollback snapshots (tmpfs)
```

All of the persistent paths go on `/etc/sysupgrade.conf` so they survive a
firmware flash (packages do not — reinstall those).

## Security model (MVP) and hardening path

- **Binding:** the panel's uhttpd instance listens on the LAN address only.
  Never add an uplink/VPN listen address.
- **Privilege:** the CGI runs as root (it must reconfigure the network). There is
  no login in the MVP; the control is network reachability.
- **Input:** request values are URL-decoded and passed only to `uci set`
  (quoted) or to fixed commands — never to `eval`.
- **Next steps:** a session token or HTTP basic auth in front of the panel; a
  CSRF token on POSTs; optional bind behind the break-glass/mgmt zone only.
