#!/bin/sh
# ===========================================================================
# nomadwrt — enable-panel-https.sh
# Adds a self-signed TLS listener to the nomadwrt panel's uhttpd instance so
# the login password and session cookie are encrypted on the LAN (the panel
# runs as root — plaintext HTTP over an open AP is sniffable + replayable).
#
# Safe + idempotent:
#   - reuses an existing cert (only generates one if missing);
#   - KEEPS the plain-HTTP listener and does NOT force a redirect, so a bad
#     cert path can never lock you out of the panel;
#   - the private key is root-only (chmod 600); cert is DER/EC P-256, CN+SAN
#     = the LAN IP, valid 10 years (self-signed — accept the browser warning
#     once). Nothing here touches your network/firewall/VPN/killswitch.
#
# RUN ON THE ROUTER:  sh provision/enable-panel-https.sh
# ===========================================================================
set -e

TLS_DIR=/etc/nomadwrt/tls
CRT="$TLS_DIR/panel.crt"
KEY="$TLS_DIR/panel.key"
HTTPS_PORT="${PANEL_HTTPS_PORT:-8443}"

LAN_IP="$(uci -q get network.lan.ipaddr | cut -d/ -f1)"
[ -n "$LAN_IP" ] || LAN_IP="192.168.1.1"

echo "== nomadwrt panel HTTPS =="
echo "   bind: $LAN_IP:$HTTPS_PORT"

# 1) self-signed cert (DER, EC P-256, CN+SAN = LAN IP) — generated once
mkdir -p "$TLS_DIR"; chmod 700 "$TLS_DIR"
if [ ! -s "$CRT" ] || [ ! -s "$KEY" ]; then
	echo "   generating self-signed cert (CN=$LAN_IP, 10y)…"
	if command -v px5g >/dev/null 2>&1; then
		px5g selfsigned -der -days 3650 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
			-keyout "$KEY.new" -out "$CRT.new" \
			-subj "/C=ZZ/O=nomadwrt/CN=$LAN_IP" \
			-addext extendedKeyUsage=serverAuth -addext "subjectAltName=IP:$LAN_IP" \
		|| px5g selfsigned -der -days 3650 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
			-keyout "$KEY.new" -out "$CRT.new" -subj "/C=ZZ/O=nomadwrt/CN=$LAN_IP"
		mv "$KEY.new" "$KEY"; mv "$CRT.new" "$CRT"
	elif command -v openssl >/dev/null 2>&1; then
		openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -outform der \
			-days 3650 -keyout "$KEY" -out "$CRT" -subj "/C=ZZ/O=nomadwrt/CN=$LAN_IP"
	else
		echo "   !! no px5g or openssl available to make a cert — aborting HTTPS setup"; exit 1
	fi
	chmod 600 "$KEY"; chmod 644 "$CRT"
else
	echo "   cert already present — reusing $CRT"
fi

# 2) add the HTTPS listener + cert to the panel instance (keep HTTP; no forced redirect)
uci -q delete uhttpd.nomadwrt.listen_https 2>/dev/null || true
uci add_list uhttpd.nomadwrt.listen_https="$LAN_IP:$HTTPS_PORT"
uci set uhttpd.nomadwrt.cert="$CRT"
uci set uhttpd.nomadwrt.key="$KEY"
uci set uhttpd.nomadwrt.redirect_https='0'
uci commit uhttpd

# 3) keep the cert across sysupgrade (the uci config is already persisted)
for p in "$TLS_DIR" "$CRT" "$KEY"; do
	grep -qxF "$p" /etc/sysupgrade.conf 2>/dev/null || echo "$p" >> /etc/sysupgrade.conf
done

# 4) restart uhttpd to bring up the TLS listener
/etc/init.d/uhttpd restart 2>/dev/null || /etc/init.d/uhttpd start 2>/dev/null || true

echo "== done. Panel now also on:  https://$LAN_IP:$HTTPS_PORT"
echo "   (self-signed cert — your browser warns once; accept it. HTTP stays on $LAN_IP.)"
