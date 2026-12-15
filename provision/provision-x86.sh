#!/bin/sh
# ===========================================================================
# nomadwrt - provision-x86.sh
# Generic bring-up of a portable OpenWrt x86 travel router on a CLEAN box.
# A secret-free REFERENCE design (standard VPN-router best practice, not a
# drop-in config). Review and ADAPT every section to your hardware / threat model.
#
# WHAT IT DOES (in a deliberately safe order):
#   lifeline + break-glass FIRST, THEN the VPN killswitch. (Installing the
#   WireGuard proto restarts netifd, which can bounce the AP radios; without a
#   lifeline that means lockout, so do not reorder.)
#
#   [0] load + validate secrets      [7]  IPv6 fully off
#   [1] sanity / detect uplink       [8]  nftables killswitch (L2) + TTL
#   [2] backup current config        [9]  break-glass mgmt port (pinned by MAC)
#   [3] NetBird lifeline             [10] web panel install
#   [4] WireGuard VPN (wgvpn)        [11] onion note (onion transport)
#   [5] policy routing tab100        [12] keep-list -> sysupgrade.conf
#   [6] firewall + DNS-lock          [13] apply (foreground) + verify
#
# RUN ON THE ROUTER, from a copy of this repo, AFTER filling secrets.local:
#   cp secrets.example secrets.local && vi secrets.local
#   scp -r nomadwrt root@<router>:/root/ ; ssh root@<router>
#   cd /root/nomadwrt && sh provision/provision-x86.sh
#
# Idempotent. Review every section against your hardware before first run.
# AUTHORIZED USE ONLY - your own device / lab.
# ===========================================================================
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SECRETS="$REPO/secrets.local"

echo "== nomadwrt provision (x86) =="

# ---------------------------------------------------------------------------
# [0] load + validate secrets
# ---------------------------------------------------------------------------
[ -f "$SECRETS" ] || { echo "!! secrets.local missing. cp secrets.example secrets.local and fill it."; exit 1; }
# shellcheck disable=SC1090
. "$SECRETS"

stop(){ echo "!! STOP: $1"; exit 1; }
case "${VPN_PRIVKEY:-}"      in ''|CHANGE_ME*) stop "VPN_PRIVKEY not set (secrets.local)";; esac
case "${VPN_PEER_PUBKEY:-}"  in ''|CHANGE_ME*) stop "VPN_PEER_PUBKEY not set";; esac
case "${VPN_ENDPOINT_HOST:-}" in ''|CHANGE_ME*) stop "VPN_ENDPOINT_HOST not set";; esac
case "${LAN_IP:-}"           in '') stop "LAN_IP not set";; esac
case "${BREAKGLASS_MAC:-}"   in ''|00:00:00:00:00:00) echo "   WARN: BREAKGLASS_MAC unset - break-glass section will be skipped";; esac

# defaults
VPN_IFACE="${VPN_IFACE:-wgvpn}"
VPN_ENDPOINT_PORT="${VPN_ENDPOINT_PORT:-51820}"
VPN_DNS="${VPN_DNS:-10.2.0.1}"
DEV_WIFI="${DEV_WIFI:-phy1-sta0}"; DEV_ETH="${DEV_ETH:-eth0}"; DEV_LTE="${DEV_LTE:-wwan0}"
PANEL_PORT="${PANEL_PORT:-8080}"

# ---------------------------------------------------------------------------
# [1] sanity / detect uplink
# ---------------------------------------------------------------------------
echo "-- [1] sanity"
grep -qiE 'x86' /etc/openwrt_release 2>/dev/null || echo "   note: /etc/openwrt_release doesn't say x86 - continuing anyway"
echo "   $(grep -o 'OpenWrt [0-9.]*' /etc/openwrt_release 2>/dev/null | head -1)  lan=$LAN_IP"
UP="$(ip route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)"
echo "   current uplink dev: ${UP:-none}   killswitch devs: {$DEV_WIFI,$DEV_ETH,$DEV_LTE}"

# ---------------------------------------------------------------------------
# [2] backup
# ---------------------------------------------------------------------------
TS="$(date +%Y%m%d-%H%M%S)"
for f in network firewall dhcp system wireless uhttpd; do
	[ -f "/etc/config/$f" ] && cp "/etc/config/$f" "/etc/config/$f.bak-preprov-$TS"
done
echo "-- [2] backup: /etc/config/*.bak-preprov-$TS"

# ---------------------------------------------------------------------------
# [3] NetBird lifeline FIRST (out-of-band access before we touch the network)
# ---------------------------------------------------------------------------
echo "-- [3] NetBird lifeline"
if command -v netbird >/dev/null 2>&1; then
	case "${NETBIRD_SETUP_KEY:-}" in
		''|CHANGE_ME*) echo "   netbird present but NETBIRD_SETUP_KEY unset - run 'netbird up' manually";;
		*) netbird up --management-url "$NETBIRD_MGMT_URL" --setup-key "$NETBIRD_SETUP_KEY" || echo "   netbird up failed - check key/url";;
	esac
else
	echo "   netbird not installed. apk add netbird (or vendor package), then 'netbird up'."
fi

# ---------------------------------------------------------------------------
# [4] WireGuard VPN interface (carries the tunnel; name kept generic: wgvpn)
# ---------------------------------------------------------------------------
echo "-- [4] WireGuard ($VPN_IFACE)"
uci -q delete network.$VPN_IFACE
uci set network.$VPN_IFACE='interface'
uci set network.$VPN_IFACE.proto='wireguard'
uci set network.$VPN_IFACE.mtu='1280'
uci set network.$VPN_IFACE.private_key="$VPN_PRIVKEY"
uci set network.$VPN_IFACE.addresses="$VPN_ADDRESS"
uci set network.$VPN_IFACE.dns="$VPN_DNS"
uci -q delete network.vpn_peer
uci set network.vpn_peer="wireguard_$VPN_IFACE"
uci set network.vpn_peer.public_key="$VPN_PEER_PUBKEY"
uci set network.vpn_peer.endpoint_host="$VPN_ENDPOINT_HOST"
uci set network.vpn_peer.endpoint_port="$VPN_ENDPOINT_PORT"
uci set network.vpn_peer.persistent_keepalive='25'
uci set network.vpn_peer.route_allowed_ips='1'
uci -q delete network.vpn_peer.allowed_ips
uci add_list network.vpn_peer.allowed_ips='0.0.0.0/0'

# ---------------------------------------------------------------------------
# [5] policy routing - fail-closed table 100 (LAN clients -> tunnel or blackhole)
# ---------------------------------------------------------------------------
echo "-- [5] policy routing (tab100 fail-closed)"
uci -q delete network.rule_lan100
uci set network.rule_lan100='rule'
uci set network.rule_lan100.in='lan'
uci set network.rule_lan100.lookup='100'
uci set network.rule_lan100.priority='1500'

uci -q delete network.rt_vpn100
uci set network.rt_vpn100='route'
uci set network.rt_vpn100.interface="$VPN_IFACE"
uci set network.rt_vpn100.target='0.0.0.0/0'
uci set network.rt_vpn100.table='100'
uci set network.rt_vpn100.metric='0'

uci -q delete network.rt_blackhole100
uci set network.rt_blackhole100='route'
uci set network.rt_blackhole100.interface='loopback'
uci set network.rt_blackhole100.type='blackhole'
uci set network.rt_blackhole100.target='0.0.0.0/0'
uci set network.rt_blackhole100.table='100'
uci set network.rt_blackhole100.metric='1000'

uci -q delete network.rule_dns100
uci set network.rule_dns100='rule'
uci set network.rule_dns100.lookup='100'
uci set network.rule_dns100.priority='1400'
uci set network.rule_dns100.dest="$VPN_DNS/32"
uci commit network

# ---------------------------------------------------------------------------
# [6] firewall: vpn zone + forwarding + IPv6 block + DNS-lock
# ---------------------------------------------------------------------------
echo "-- [6] firewall + DNS-lock"
uci -q delete firewall.vpn_zone
uci set firewall.vpn_zone='zone'
uci set firewall.vpn_zone.name='vpn'
uci set firewall.vpn_zone.network="$VPN_IFACE"
uci set firewall.vpn_zone.input='REJECT'
uci set firewall.vpn_zone.output='ACCEPT'
uci set firewall.vpn_zone.forward='REJECT'
uci set firewall.vpn_zone.masq='1'

uci -q delete firewall.lan_vpn
uci set firewall.lan_vpn='forwarding'
uci set firewall.lan_vpn.src='lan'
uci set firewall.lan_vpn.dest='vpn'

for fam in Block-IPv6-Forward:forward Block-IPv6-Input:input Block-IPv6-Output:output; do
	name="${fam%%:*}"; sec="$(echo "$name" | tr 'A-Z-' 'a-z_')"
	uci -q delete firewall.$sec
	uci set firewall.$sec='rule'
	uci set firewall.$sec.name="$name"
	uci set firewall.$sec.family='ipv6'
	uci set firewall.$sec.target='DROP'
	uci set firewall.$sec.src='*'
done
uci set firewall.block_ipv6_output.dest='*'
uci set firewall.block_ipv6_forward.dest='*'

uci -q delete firewall.dns_redirect
uci set firewall.dns_redirect='redirect'
uci set firewall.dns_redirect.name='Force-DNS-to-Router'
uci set firewall.dns_redirect.src='lan'
uci set firewall.dns_redirect.src_dport='53'
uci set firewall.dns_redirect.dest_port='53'
uci set firewall.dns_redirect.proto='tcp udp'
uci set firewall.dns_redirect.target='DNAT'
uci commit firewall

# dnsmasq DNS-lock (GOTCHA: 'server' must be a LIST, not option)
uci set dhcp.@dnsmasq[0].noresolv='1'
uci set dhcp.@dnsmasq[0].domainneeded='1'
uci set dhcp.@dnsmasq[0].boguspriv='1'
uci -q delete dhcp.@dnsmasq[0].server
uci add_list dhcp.@dnsmasq[0].server="$VPN_DNS"
uci set dhcp.@dnsmasq[0].filter_aaaa='1'
uci commit dhcp

# ---------------------------------------------------------------------------
# [7] IPv6 fully off (no IPv6 in the tunnel -> prevent leaks)
# ---------------------------------------------------------------------------
echo "-- [7] IPv6 off"
uci -q delete network.lan.ip6assign
uci set network.globals.ula_prefix='' 2>/dev/null || true
uci commit network
grep -q 'disable_ipv6' /etc/sysctl.conf 2>/dev/null || {
	echo 'net.ipv6.conf.all.disable_ipv6=1'     >> /etc/sysctl.conf
	echo 'net.ipv6.conf.default.disable_ipv6=1' >> /etc/sysctl.conf
}
/etc/init.d/odhcpd disable 2>/dev/null || true
/etc/init.d/odhcpd stop 2>/dev/null || true

# ---------------------------------------------------------------------------
# [8] nftables killswitch (L2 defense-in-depth) + TTL normalize
# ---------------------------------------------------------------------------
echo "-- [8] nftables killswitch + TTL"
mkdir -p /etc/nftables.d
cat > /etc/nftables.d/20-killswitch.nft <<NFT
# fail-closed: drop client traffic that would egress an uplink directly,
# bypassing the tunnel. 0 packets in normal operation = defense in depth.
chain pw_killswitch_fwd {
	type filter hook forward priority -1; policy accept;
	oifname { "$DEV_WIFI", "$DEV_ETH", "$DEV_LTE" } iifname { "br-lan" } counter drop comment "killswitch: block client leak -> uplink"
}
NFT
cat > /etc/nftables.d/10-ttl-normalize.nft <<NFT
# Normalize TTL/hoplimit on uplink egress (uniform fingerprint).
chain pw_mangle_ttl {
	type filter hook postrouting priority 300; policy accept;
	oifname { "$DEV_WIFI", "$DEV_ETH", "$DEV_LTE" } meta nfproto ipv4 ip ttl set 64
}
NFT

# ---------------------------------------------------------------------------
# [9] break-glass: isolated wired mgmt port, pinned to ONE USB-Ethernet MAC
# ---------------------------------------------------------------------------
case "${BREAKGLASS_MAC:-}" in
	''|00:00:00:00:00:00) echo "-- [9] break-glass skipped (no MAC)";;
	*)
		echo "-- [9] break-glass ($BREAKGLASS_IP/31, MAC $BREAKGLASS_MAC)"
		uci -q delete network.mgmt
		uci set network.mgmt='interface'
		uci set network.mgmt.proto='static'
		uci set network.mgmt.ipaddr="$BREAKGLASS_IP"
		uci set network.mgmt.netmask='255.255.255.254'
		uci commit network
		uci -q delete firewall.mgmt_zone
		uci set firewall.mgmt_zone='zone'
		uci set firewall.mgmt_zone.name='mgmt'
		uci set firewall.mgmt_zone.network='mgmt'
		uci set firewall.mgmt_zone.input='ACCEPT'
		uci set firewall.mgmt_zone.output='ACCEPT'
		uci set firewall.mgmt_zone.forward='REJECT'
		uci commit firewall
		mkdir -p /etc/hotplug.d/net
		cat > /etc/hotplug.d/net/30-breakglass <<HP
# Pin the break-glass mgmt interface to ONE USB-Ethernet adapter by MAC.
[ "\$ACTION" = add ] || exit 0
mac="\$(cat /sys/class/net/\$INTERFACE/address 2>/dev/null)"
[ "\$mac" = "$BREAKGLASS_MAC" ] || exit 0
uci -q set network.mgmt.device="\$INTERFACE"
uci -q commit network
ifup mgmt
logger -t nomadwrt "break-glass bound to \$INTERFACE (\$mac)"
HP
		chmod 755 /etc/hotplug.d/net/30-breakglass
		;;
esac

# ---------------------------------------------------------------------------
# [10] web panel
# ---------------------------------------------------------------------------
echo "-- [10] web panel"
sh "$REPO/provision/install-panel.sh" || echo "   panel install reported an issue - check output above"

# ---------------------------------------------------------------------------
# [11] onion (onion transport) - operator-supplied package; not shipped here
# ---------------------------------------------------------------------------
echo "-- [11] onion note"
case "${ONION_PKG:-}" in
	''|CHANGE_ME*) echo "   onion disabled (no ONION_PKG). The panel hides the tile.";;
	*) command -v "${ONION_CMD%% *}" >/dev/null 2>&1 \
		&& echo "   onion wrapper present." \
		|| echo "   install the onion package:  apk add $ONION_PKG   (then add your 'onion' on/off/status wrapper)";;
esac

# ---------------------------------------------------------------------------
# [12] keep-list -> survive sysupgrade (packages are NOT kept - reinstall)
# ---------------------------------------------------------------------------
echo "-- [12] keep-list"
for p in /etc/nftables.d/10-ttl-normalize.nft /etc/nftables.d/20-killswitch.nft \
         /etc/hotplug.d/net/30-breakglass /etc/sysctl.conf; do
	[ -e "$p" ] && { grep -qxF "$p" /etc/sysupgrade.conf 2>/dev/null || echo "$p" >> /etc/sysupgrade.conf; }
done

# ---------------------------------------------------------------------------
# [13] apply (foreground; network reload keeps br-lan -> SSH survives)
# ---------------------------------------------------------------------------
echo "-- [13] apply"
sysctl -p >/dev/null 2>&1 || true
/etc/init.d/network reload
sleep 6
ifup "$VPN_IFACE" 2>/dev/null || true
sleep 3
/etc/init.d/firewall restart >/dev/null 2>&1 || true
/etc/init.d/dnsmasq restart >/dev/null 2>&1 || true

echo
echo "== verify (enter fresh and check):"
echo "   wg show $VPN_IFACE | grep -v private"
echo "   ip route show table 100           # default dev $VPN_IFACE + blackhole metric 1000"
echo "   nft list chain inet fw4 pw_killswitch_fwd"
echo "   curl -4 -s --interface $VPN_IFACE https://ipinfo.io/json   # EXIT = VPN"
echo "   panel: http://$LAN_IP:$PANEL_PORT"
echo "PROVISION_DONE"
