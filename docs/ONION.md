# onion — the onion-routing transport

nomadwrt treats onion routing (Tor) as an optional, **pluggable component behind
a tiny interface**, so the panel and provisioning never hard-code a specific
package or daemon.

## The interface

Two things, both supplied by the operator:

1. **A package** that provides onion routing (for example the `tor` package).
   You name it in `secrets.local` as `ONION_PKG` and install it with
   `apk add "$ONION_PKG"`. The repo never pins it.
2. **A wrapper command** — `onion` — on the router, exposing exactly three verbs:

   ```sh
   onion on       # clients -> onion-over-VPN (redirect TCP + DNS)
   onion off      # clients -> VPN directly   (default; reboot returns here)
   onion status   # prints the current mode and whether the transport is ready
   ```

That is the whole contract. The panel's **TOR** status tile simply runs
`onion status` (the command is configurable as `ONION_CMD` in
`/etc/nomadwrt/panel.conf`) and parses `on` / `off` / `ready`. If the wrapper is
absent, the tile shows `n/a` and nothing breaks.

## Why abstract it

- **Generic repo.** The project stays device- and package-agnostic, and free of
  identifiers tied to any one operator's setup.
- **Clean separation.** The onion toggle (a shell + nftables redirect) is its own
  component with a stable CLI. The panel depends on the *interface*, not the
  implementation — the same reason the web backend can later become a Go daemon.

## Design notes for a wrapper

- **onion-over-VPN:** bootstrap the onion transport **through** the VPN tunnel so
  the uplink only ever sees VPN traffic. Route the transport's egress into the
  fail-closed table so a tunnel drop cannot leak it.
- **Redirect, don't trust the client:** transparently redirect client TCP to the
  transparent-proxy port and DNS to its DNS port with nftables; block anything
  that is neither, so a misconfigured client cannot bypass it.
- **Default off, fail-closed:** `off` (VPN-direct) on boot; turning `on` must not
  open a path that leaks if the transport is not ready.

## Panel integration

The panel ships a one-line **on/off toggle** (the `onion` CGI action →
`onion_set`), next to the status tile. It is deliberately **not** wrapped in the
rollback engine: the wrapper only flips nftables redirects / the onion service
while the panel itself stays reachable on the LAN, so a bad toggle is one click
to undo rather than a connectivity cut that needs auto-revert.
