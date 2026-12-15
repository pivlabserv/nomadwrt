# cebulka — the onion transport abstraction

**cebulka** ("little onion") is this project's name for the optional
onion-routing transport. nomadwrt treats it as a **pluggable component behind a
tiny interface**, so the panel and provisioning never hard-code a specific
package.

## The interface

Two things, both supplied by the operator:

1. **A package** that provides the onion router. You name it in `secrets.local`
   as `CEBULKA_PKG` and install it with `apk add "$CEBULKA_PKG"`. The repo never
   pins it.
2. **A wrapper command** — `cebulka` — on the router, exposing exactly three
   verbs:

   ```sh
   cebulka on       # clients -> onion-over-VPN (redirect TCP + DNS)
   cebulka off      # clients -> VPN directly   (default; reboot returns here)
   cebulka status   # prints the current mode and whether the router is ready
   ```

That is the whole contract. The panel's **Cebulka** status tile simply runs
`cebulka status` (the command is configurable as `CEBULKA_CMD` in
`/etc/nomadwrt/panel.conf`) and parses `on` / `off` / `ready`. If the wrapper
is absent, the tile shows `n/a` and nothing breaks.

## Why abstract it

- **Generic repo.** The project stays device- and package-agnostic, and free of
  identifiers tied to any one operator's setup.
- **Clean separation.** The onion toggle (a shell + nftables redirect) is its own
  component with a stable CLI. The panel depends on the *interface*, not the
  implementation — the same reason the web backend can later become a Go daemon.

## Design notes for a wrapper

- **onion-over-VPN:** bootstrap the onion router **through** the VPN tunnel so
  the uplink only ever sees VPN traffic. Route the onion process's egress into
  the fail-closed table so a tunnel drop cannot leak it.
- **Redirect, don't trust the client:** transparently redirect client TCP to the
  onion transparent port and DNS to its DNS port with nftables; block anything
  that is neither, so a misconfigured client cannot bypass it.
- **Default off, fail-closed:** `off` (VPN-direct) on boot; turning `on` must not
  open a path that leaks if the onion router is not ready.

## Panel integration

The panel ships a one-line **cebulka on/off toggle** (the `cebulka` CGI action →
`cebulka_set`), next to the status tile. It is deliberately **not** wrapped in
the rollback engine: the wrapper only flips nftables redirects / the onion
service while the panel itself stays reachable on the LAN, so a bad toggle is one
click to undo rather than a connectivity cut that needs auto-revert.
