#!/bin/sh
# ===========================================================================
# nomadwrt — panel-lib.sh
# Shared backend logic for the web panel (CGI) and the rollback daemon.
# Pure busybox ash. No bashisms except `local` (supported by busybox ash).
# Runs as root (uhttpd CGI / procd service). NEVER eval()s request input.
# ===========================================================================

PW_CONF="${PW_CONF:-/etc/nomadwrt/panel.conf}"
[ -f "$PW_CONF" ] && . "$PW_CONF"

# ---- defaults (overridden by panel.conf) ----------------------------------
IFACE_WIFI="${IFACE_WIFI:-wwan}"
IFACE_ETH="${IFACE_ETH:-wan}"
IFACE_LTE="${IFACE_LTE:-wwan_lte}"
DEV_WIFI="${DEV_WIFI:-phy1-sta0}"
DEV_ETH="${DEV_ETH:-eth0}"
DEV_LTE="${DEV_LTE:-wwan0}"
DEV_TETHER="${DEV_TETHER:-usb0}"
IFACE_TETHER="${IFACE_TETHER:-tethering}"
STA_WIFI_SECTION="${STA_WIFI_SECTION:-wifinet_sta}"
VPN_IFACE="${VPN_IFACE:-wgvpn}"
ONION_CMD="${ONION_CMD:-onion}"
ROLLBACK_TIMEOUT="${ROLLBACK_TIMEOUT:-90}"
VPN_DNS="${VPN_DNS:-}"
AP_IFACE_24="${AP_IFACE_24:-}"
AP_IFACE_5="${AP_IFACE_5:-}"
KS_CHAIN="${KS_CHAIN:-pw_killswitch_fwd}"
IPCHECK_URL="${IPCHECK_URL:-https://ipinfo.io/json}"
DNSLEAK_HOST="${DNSLEAK_HOST:-o-o.myaddr.l.google.com}"
LIFELINE_IFACE="${LIFELINE_IFACE:-wt0}"
TS_IFACE="${TS_IFACE:-tailscale0}"
LAB_WG_IFACE="${LAB_WG_IFACE:-wg_lab}"
LAN_RULE_SECTION="${LAN_RULE_SECTION:-rule_lan100}"
PORTAL_CHECK_URL="${PORTAL_CHECK_URL:-http://connectivitycheck.gstatic.com/generate_204}"

STATE="${PW_STATE:-/tmp/nomadwrt}"
RB_DIR="$STATE/rollback"
PENDING="$STATE/pending"
LOGTAG="nomadwrt"

mkdir -p "$STATE" "$RB_DIR" 2>/dev/null

now() { date +%s; }
log() { logger -t "$LOGTAG" "$*" 2>/dev/null; }

gen_token() {
	local t
	t="$(head -c8 /dev/urandom 2>/dev/null | hexdump -e '8/1 "%02x"' 2>/dev/null)"
	[ -z "$t" ] && t="$(cat /proc/sys/kernel/random/uuid 2>/dev/null | tr -d - | cut -c1-16)"
	[ -z "$t" ] && t="t$(now)$$"
	echo "$t"
}

# JSON string escaper: strip ALL control bytes (0x00-0x1F) so a value can never
# inject a raw control char (e.g. an SSID with a newline) that would make the
# API emit invalid JSON and blind the panel; then escape backslash and quote.
json_escape() { tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
jstr() { printf '%s' "$1" | json_escape; }

# ---------------------------------------------------------------------------
# AUTH  (panel accounts: admin + self-service named users, sessions, roles)
# Each account's password hash lives in /etc/nomadwrt/users/<name> (chmod 600,
# root-only, NOT in the repo). The "admin" account may reset/remove other
# accounts; anyone may self-register a new name on first login (option B).
# Sessions are opaque random tokens in tmpfs ($STATE/sessions) carrying the
# account name, so they drop on reboot. Passwords reach the hasher via stdin,
# never argv (no `ps` leak); request input is NEVER eval'd, and usernames are
# charset-validated BEFORE they are ever used as a filename.
# ---------------------------------------------------------------------------
USERS_DIR="${USERS_DIR:-/etc/nomadwrt/users}"
ADMIN_USER="admin"
SESS_DIR="$STATE/sessions"
SESS_TTL="${SESS_TTL:-43200}"               # 12h sliding session
AUTH_S256_ROUNDS="${AUTH_S256_ROUNDS:-1000}"

# the ONLY guard before a name becomes a filename: reject '/', '..', spaces, etc.
auth_name_ok() {
	case "$1" in
		''|.|..) return 1 ;;
		.*) return 1 ;;            # no leading dot: ls-based enumeration skips dotfiles
		*.tmp.*) return 1 ;;       # reserved for atomic-writer temp files
		*[!a-z0-9._-]*) return 1 ;;
	esac
	[ "${#1}" -le 32 ]
}

auth_user_file() { printf '%s/%s' "$USERS_DIR" "$1"; }   # caller MUST auth_name_ok first
auth_user_exists() { auth_name_ok "$1" && [ -s "$USERS_DIR/$1" ]; }
auth_admin_exists() { auth_user_exists "$ADMIN_USER"; }

# list accounts as a JSON array. Uses `ls` (not a glob) because the CGI runs with
# `set -f`, which would stop a *-glob from expanding inside this sourced lib.
auth_users_json() {
	local first=1 n
	printf '['
	for n in $(ls -1 "$USERS_DIR" 2>/dev/null); do
		case "$n" in *.tmp.*) continue ;; esac
		auth_name_ok "$n" || continue
		[ -s "$USERS_DIR/$n" ] || continue
		[ "$first" = 1 ] || printf ','
		first=0
		printf '{"name":"%s","admin":%s}' "$(jstr "$n")" "$([ "$n" = "$ADMIN_USER" ] && echo true || echo false)"
	done
	printf ']'
}

# account count (excludes transient writer temp files) — caps self-registration
MAX_USERS="${MAX_USERS:-64}"
auth_user_count() { ls -1 "$USERS_DIR" 2>/dev/null | grep -vcE '\.tmp\.'; }

# salted SHA-256 fallback (only used when openssl is absent): s256$rounds$salt$hex
auth_s256() {
	local salt="$1" pw="$2" r="${3:-$AUTH_S256_ROUNDS}" h i=0
	h="$(printf '%s' "$salt:$pw" | sha256sum 2>/dev/null | cut -d' ' -f1)"
	[ -n "$h" ] || return 1
	while [ "$i" -lt "$r" ]; do
		h="$(printf '%s' "$h:$salt" | sha256sum 2>/dev/null | cut -d' ' -f1)"
		i=$((i+1))
	done
	printf 's256$%s$%s$%s' "$r" "$salt" "$h"
}

# hash a password -> scheme-tagged string ($6$... crypt when openssl is present)
auth_hash() {
	local pw="$1" salt
	salt="$(head -c6 /dev/urandom 2>/dev/null | hexdump -e '6/1 "%02x"' 2>/dev/null)"
	[ -n "$salt" ] || salt="s$(now)$$"
	if command -v openssl >/dev/null 2>&1; then
		printf '%s' "$pw" | openssl passwd -6 -salt "$salt" -stdin 2>/dev/null
	else
		auth_s256 "$salt" "$pw"
	fi
}

# verify a candidate password against a stored hash -> 0 ok, 1 no
auth_verify() {
	local stored="$1" pw="$2" salt calc
	case "$stored" in
		'$6$'*)
			command -v openssl >/dev/null 2>&1 || return 1
			salt="$(printf '%s' "$stored" | cut -d'$' -f3)"
			[ -n "$salt" ] || return 1
			calc="$(printf '%s' "$pw" | openssl passwd -6 -salt "$salt" -stdin 2>/dev/null)"
			[ -n "$calc" ] && [ "$calc" = "$stored" ]
			;;
		s256\$*)
			local sr
			sr="$(printf '%s' "$stored" | cut -d'$' -f2)"
			salt="$(printf '%s' "$stored" | cut -d'$' -f3)"
			[ -n "$salt" ] || return 1
			case "$sr" in ''|*[!0-9]*) sr="$AUTH_S256_ROUNDS" ;; esac
			calc="$(auth_s256 "$salt" "$pw" "$sr")"
			[ -n "$calc" ] && [ "$calc" = "$stored" ]
			;;
		*) return 1 ;;
	esac
}

auth_set_user_password() {
	# $1 name, $2 new password -> write the account's hash atomically. 0 ok
	local name="$1" pw="$2" h tmp
	auth_name_ok "$name" || return 2
	[ -n "$pw" ] || return 2
	h="$(auth_hash "$pw")"
	[ -n "$h" ] || return 1
	mkdir -p "$USERS_DIR" 2>/dev/null; chmod 700 "$USERS_DIR" 2>/dev/null
	tmp="$USERS_DIR/$name.tmp.$$"
	( umask 077; printf '%s\n' "$h" > "$tmp" ) 2>/dev/null || return 1
	mv "$tmp" "$USERS_DIR/$name" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
	chmod 600 "$USERS_DIR/$name" 2>/dev/null
	return 0
}

auth_check_user_password() {
	# $1 name, $2 candidate -> 0 ok
	local name="$1" stored
	auth_name_ok "$name" || return 1
	stored="$(head -n1 "$USERS_DIR/$name" 2>/dev/null)"
	[ -n "$stored" ] || return 1
	auth_verify "$stored" "$2"
}

auth_delete_user() {
	# $1 name -> remove the account + its sessions (admin is protected). 0 ok
	local name="$1"
	auth_name_ok "$name" || return 2
	[ "$name" = "$ADMIN_USER" ] && return 3
	rm -f "$USERS_DIR/$name" 2>/dev/null
	auth_sessions_drop_user "$name"
	return 0
}

auth_new_session() {
	# $1 account name -> create a session, echo its token (48 hex = 24 bytes)
	local name="$1" tok exp
	auth_name_ok "$name" || return 1
	mkdir -p "$SESS_DIR" 2>/dev/null; chmod 700 "$SESS_DIR" 2>/dev/null
	tok="$(head -c24 /dev/urandom 2>/dev/null | hexdump -e '24/1 "%02x"' 2>/dev/null)"
	case "$tok" in ''|*[!a-f0-9]*) return 1 ;; esac
	exp=$(( $(now) + SESS_TTL ))
	( umask 077; printf 'user=%s\nexp=%s\n' "$name" "$exp" > "$SESS_DIR/$tok" ) 2>/dev/null || return 1
	printf '%s' "$tok"
}

auth_session_user() {
	# $1 token -> echo the account name if the session is valid (slides expiry),
	# else nothing + return 1. Token MUST be hex: the only path-traversal guard.
	local tok="$1" f exp user
	case "$tok" in ''|*[!a-f0-9]*) return 1 ;; esac
	[ "${#tok}" -ge 24 ] && [ "${#tok}" -le 64 ] || return 1
	f="$SESS_DIR/$tok"
	[ -f "$f" ] || return 1
	exp="$(sed -n 's/^exp=//p' "$f" 2>/dev/null)"
	user="$(sed -n 's/^user=//p' "$f" 2>/dev/null)"
	case "$exp" in ''|*[!0-9]*) rm -f "$f" 2>/dev/null; return 1 ;; esac
	auth_name_ok "$user" || { rm -f "$f" 2>/dev/null; return 1; }
	[ "$(now)" -lt "$exp" ] || { rm -f "$f" 2>/dev/null; return 1; }
	auth_user_exists "$user" || { rm -f "$f" 2>/dev/null; return 1; }   # account reset/removed -> session dies
	( umask 077; printf 'user=%s\nexp=%s\n' "$user" "$(( $(now) + SESS_TTL ))" > "$f.tmp.$$" && mv "$f.tmp.$$" "$f" ) 2>/dev/null
	printf '%s' "$user"
}

auth_drop_session() {
	local tok="$1"
	case "$tok" in ''|*[!a-f0-9]*) return ;; esac
	rm -f "$SESS_DIR/$tok" 2>/dev/null
}

auth_sessions_drop_user() {
	# invalidate every session for account $1 (on password change / reset / delete)
	local name="$1" t u
	auth_name_ok "$name" || return
	for t in $(ls -1 "$SESS_DIR" 2>/dev/null); do
		case "$t" in *.tmp.*) continue ;; esac
		u="$(sed -n 's/^user=//p' "$SESS_DIR/$t" 2>/dev/null)"
		[ "$u" = "$name" ] && rm -f "$SESS_DIR/$t" 2>/dev/null
	done
}

# --- brute-force throttle (per account, in tmpfs) --------------------------
AUTH_FAILS_DIR="$STATE/auth_fails"
AUTH_FAIL_WINDOW="${AUTH_FAIL_WINDOW:-60}"
AUTH_FAIL_MAX="${AUTH_FAIL_MAX:-10}"

auth_throttle_blocked() {
	# $1 account -> 0 = blocked (>= MAX failures in the window), 1 = ok. Lets login
	# reject early, BEFORE the hash, so a flood can't peg the CPU; per-account, so
	# one name can't lock out the others.
	local name="$1" f cutoff n
	auth_name_ok "$name" || return 1
	f="$AUTH_FAILS_DIR/$name"
	[ -f "$f" ] || return 1
	cutoff=$(( $(now) - AUTH_FAIL_WINDOW ))
	n="$(awk -v c="$cutoff" '$1>=c{k++} END{print k+0}' "$f" 2>/dev/null)"
	[ "${n:-0}" -ge "$AUTH_FAIL_MAX" ]
}

auth_throttle_record() {
	local name="$1" f cutoff
	auth_name_ok "$name" || return
	mkdir -p "$AUTH_FAILS_DIR" 2>/dev/null; chmod 700 "$AUTH_FAILS_DIR" 2>/dev/null
	f="$AUTH_FAILS_DIR/$name"
	cutoff=$(( $(now) - AUTH_FAIL_WINDOW ))
	( umask 077
	  { awk -v c="$cutoff" '$1>=c{print}' "$f" 2>/dev/null; now; } > "$f.tmp.$$" \
	    && mv "$f.tmp.$$" "$f"
	) 2>/dev/null
}

auth_throttle_reset() {
	local name="$1"
	auth_name_ok "$name" || return
	rm -f "$AUTH_FAILS_DIR/$name" 2>/dev/null
}

# ---------------------------------------------------------------------------
# STATUS
# ---------------------------------------------------------------------------

dev_is_up() {
	# $1 = L2 device. up if operstate==up (or 'unknown' with an addr).
	local d="$1" st
	[ -n "$d" ] || return 1
	st="$(cat "/sys/class/net/$d/operstate" 2>/dev/null)"
	[ "$st" = "up" ] && return 0
	return 1
}

active_uplink_dev() {
	ip -4 route show default 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1
}

active_uplink_key() {
	# wifi|eth|lte|none  — map the main-table default route's device.
	local dev
	dev="$(active_uplink_dev)"
	case "$dev" in
		"$DEV_WIFI")   echo wifi;   return ;;
		"$DEV_ETH")    echo eth;    return ;;
		"$DEV_LTE")    echo lte;    return ;;
		"$DEV_TETHER") echo tether; return ;;
	esac
	# Fallback (e.g. default route is the VPN tunnel): first uplink that is up.
	dev_is_up "$DEV_WIFI"   && { echo wifi;   return; }
	dev_is_up "$DEV_ETH"    && { echo eth;    return; }
	dev_is_up "$DEV_LTE"    && { echo lte;    return; }
	dev_is_up "$DEV_TETHER" && { echo tether; return; }
	echo none
}

vpn_status() {
	# echoes: state(up|stale|down|absent) handshake_age_s
	local line hs age
	command -v wg >/dev/null 2>&1 || { echo "absent -1"; return; }
	line="$(wg show "$VPN_IFACE" latest-handshakes 2>/dev/null | head -n1)"
	[ -z "$line" ] && { echo "down -1"; return; }
	hs="$(echo "$line" | awk '{print $NF}')"
	case "$hs" in ''|0|*[!0-9]*) echo "down -1"; return ;; esac
	age=$(( $(now) - hs ))
	if [ "$age" -lt 200 ]; then echo "up $age"; else echo "stale $age"; fi
}

onion_status() {
	# echoes: state(on|off|absent) ready(ready|notready|unknown)
	local cmd out st rd cc age
	cmd="${ONION_CMD%% *}"
	command -v "$cmd" >/dev/null 2>&1 || { echo "absent unknown"; return; }
	out="$($ONION_CMD status 2>/dev/null)"
	st=off; rd=unknown
	# state: the wrapper prints a mode line ending in "(on)" / "(off)"
	echo "$out" | grep -qiE '\(on\)|enable=1|mode:? *on|^on$' && st=on
	echo "$out" | grep -qiE '\(off\)|mode:? *off|^off$' && st=off
	# ready: only a real "bootstrapped 100%" / "(gotowy)"; "NIE gotowy" and the
	# literal word "Bootstrapped" sitting in a hint must NOT be read as ready
	if echo "$out" | grep -qiE 'bootstrapped 100|100%|\(gotowy\)|: *dziala'; then rd=ready
	elif echo "$out" | grep -qiE 'nie gotowy|not ready'; then rd=notready
	fi
	# the wrapper greps a "Bootstrapped 100" log line that rotates out of the ring
	# buffer after a few hours, so it reads "not ready" on a long-running, working
	# tor. Trust a fresh tor consensus cache instead (only written while bootstrapped).
	if [ "$rd" != ready ]; then
		cc="${ONION_READY_FILE:-/var/lib/tor/cached-microdesc-consensus}"
		[ -s "$cc" ] || cc=/var/lib/tor/cached-consensus
		if [ -s "$cc" ]; then
			age=$(( $(now) - $(date -r "$cc" +%s 2>/dev/null || echo 0) ))
			[ "$age" -gt 0 ] && [ "$age" -le 10800 ] && rd=ready
		fi
	fi
	echo "$st $rd"
}

# ---------------------------------------------------------------------------
# ROLLBACK ENGINE  (confirm-or-revert; travo-style safe apply)
# A risky change snapshots config, applies, and arms a deadline. If the user
# does not confirm in time (because the change cut them off), the daemon
# restores the snapshot and connectivity returns to the last-good state.
# ---------------------------------------------------------------------------

snapshot_make() {
	rm -rf "$RB_DIR"; mkdir -p "$RB_DIR"
	cp /etc/config/network  "$RB_DIR/network"  2>/dev/null
	cp /etc/config/wireless "$RB_DIR/wireless" 2>/dev/null
	{
		echo "ts=$(now)"
		echo "active=$(active_uplink_key)"
	} > "$RB_DIR/meta"
}

snapshot_restore() {
	[ -f "$RB_DIR/network" ] || return 1
	cp "$RB_DIR/network"  /etc/config/network  2>/dev/null
	[ -f "$RB_DIR/wireless" ] && cp "$RB_DIR/wireless" /etc/config/wireless 2>/dev/null
	/etc/init.d/network reload >/dev/null 2>&1
	command -v wifi >/dev/null 2>&1 && wifi reload >/dev/null 2>&1
	log "rollback: restored last-good network/wireless"
	return 0
}

pending_token()    { [ -f "$PENDING" ] && sed -n 's/^token=//p' "$PENDING"; }
pending_deadline() { [ -f "$PENDING" ] && sed -n 's/^deadline=//p' "$PENDING"; }
pending_action()   { [ -f "$PENDING" ] && sed -n 's/^action=//p' "$PENDING"; }

rollback_arm() {
	# $1 token, $2 action label
	local dl="$(( $(now) + ROLLBACK_TIMEOUT ))"
	{
		echo "token=$1"
		echo "action=$2"
		echo "deadline=$dl"
	} > "$PENDING"
	if [ -x /etc/init.d/nomadwrt-rollbackd ]; then
		/etc/init.d/nomadwrt-rollbackd running 2>/dev/null \
			|| /etc/init.d/nomadwrt-rollbackd start >/dev/null 2>&1
	fi
	log "rollback armed: action=$2 deadline=$dl (${ROLLBACK_TIMEOUT}s)"
}

rollback_confirm() {
	# $1 token -> commit the change (discard snapshot, disarm)
	[ -f "$PENDING" ] || return 0
	[ "$1" = "$(pending_token)" ] || return 2
	rm -f "$PENDING"; rm -rf "$RB_DIR"
	log "change confirmed by user; rollback disarmed"
	return 0
}

rollback_now() {
	# immediate revert (user pressed 'undo')
	snapshot_restore
	rm -f "$PENDING"
	log "manual rollback executed"
}

rollback_daemon() {
	log "rollback daemon started (timeout ${ROLLBACK_TIMEOUT}s)"
	while :; do
		if [ -f "$PENDING" ]; then
			local dl nowt
			dl="$(pending_deadline)"; nowt="$(now)"
			if [ -n "$dl" ] && [ "$nowt" -ge "$dl" ]; then
				log "rollback deadline reached -> reverting"
				snapshot_restore
				rm -f "$PENDING"
			fi
		fi
		sleep 3
	done
}

# ---------------------------------------------------------------------------
# ACTIONS
# ---------------------------------------------------------------------------

uplink_set() {
	# $1 target: wifi|eth|lte  -> make it the exclusive uplink, armed w/ rollback
	local target="$1" k ifc tok
	case "$target" in wifi|eth|lte|tether) : ;; *) echo ""; return 2 ;; esac
	snapshot_make
	tok="$(gen_token)"
	for k in wifi eth lte tether; do
		eval "ifc=\$IFACE_$(echo "$k" | tr a-z A-Z)"
		[ -n "$ifc" ] || continue
		if [ "$k" = "$target" ]; then
			uci -q delete "network.$ifc.disabled"
		else
			uci set "network.$ifc.disabled=1"
		fi
	done
	uci commit network
	/etc/init.d/network reload >/dev/null 2>&1
	rollback_arm "$tok" "uplink:$target"
	echo "$tok"
}

wifi_scan_json() {
	# emits a JSON array of visible networks on the Wi-Fi uplink radio.
	# single-radio AP+STA scans are flaky (an off-channel scan is restricted
	# while an AP runs on the same radio), so retry a few times before giving up.
	local out i=0
	if command -v iwinfo >/dev/null 2>&1; then
		while [ "$i" -lt 4 ]; do
			out="$(iwinfo "$DEV_WIFI" scan 2>/dev/null)"
			echo "$out" | grep -q 'ESSID' && break
			i=$((i+1)); sleep 1
		done
	elif command -v iw >/dev/null 2>&1; then
		out="$(iw dev "$DEV_WIFI" scan 2>/dev/null)"
	fi
	[ -z "$out" ] && { echo '[]'; return; }
	printf '['
	echo "$out" | awk '
		/ESSID: "/ { line=$0; sub(/.*ESSID: "/,"",line); sub(/".*/,"",line); essid=line; have=1 }
		/Signal:/  { s=$0; sub(/.*Signal: /,"",s); sub(/ dBm.*/,"",s); sig=s }
		/Encryption:/ {
			e=$0; sub(/.*Encryption: /,"",e); enc=e;
			if (have) {
				gsub(/[[:cntrl:]]/,"",essid); gsub(/[[:cntrl:]]/,"",enc);
				gsub(/\\/,"\\\\",essid); gsub(/"/,"\\\"",essid);
				gsub(/\\/,"\\\\",enc);   gsub(/"/,"\\\"",enc);
				printf "%s{\"ssid\":\"%s\",\"signal\":\"%s\",\"enc\":\"%s\"}", (n++?",":""), essid, sig, enc;
				have=0
			}
		}'
	printf ']'
}

wifi_join() {
	# $1 ssid, $2 key (empty = open). Values go ONLY into uci set (no eval).
	local ssid="$1" key="$2" sec="$STA_WIFI_SECTION" tok
	[ -n "$ssid" ] || { echo ""; return 2; }
	snapshot_make
	tok="$(gen_token)"
	uci set "wireless.$sec.ssid=$ssid"
	if [ -n "$key" ]; then
		uci set "wireless.$sec.encryption=psk2"
		uci set "wireless.$sec.key=$key"
	else
		uci set "wireless.$sec.encryption=none"
		uci -q delete "wireless.$sec.key"
	fi
	uci -q delete "wireless.$sec.disabled"
	uci commit wireless
	if command -v wifi >/dev/null 2>&1; then wifi reload >/dev/null 2>&1; else /etc/init.d/network reload >/dev/null 2>&1; fi
	rollback_arm "$tok" "wifi-join:$ssid"
	echo "$tok"
}

wifi_aps_json() {
	# AP wifi-ifaces as JSON: [{section,device,band,ssid,channel,enc,disabled}]
	local sec dev band ssid ch enc dis first=1
	printf '['
	for sec in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.]*\)=wifi-iface$/\1/p'); do
		case "$sec" in @*) continue ;; esac   # skip anonymous sections (can't be saved)
		[ "$(uci -q get wireless.$sec.mode)" = "ap" ] || continue
		dev="$(uci -q get wireless.$sec.device)"
		band="$(uci -q get wireless.$dev.band)"; [ -n "$band" ] || band="$(uci -q get wireless.$dev.hwmode)"
		ssid="$(uci -q get wireless.$sec.ssid)"
		ch="$(uci -q get wireless.$dev.channel)"
		enc="$(uci -q get wireless.$sec.encryption)"
		dis="$(uci -q get wireless.$sec.disabled)"; [ "$dis" = 1 ] && dis=true || dis=false
		[ "$first" = 1 ] || printf ','
		first=0
		printf '{"section":"%s","device":"%s","band":"%s","ssid":"%s","channel":"%s","enc":"%s","disabled":%s}' \
			"$(jstr "$sec")" "$(jstr "$dev")" "$(jstr "$band")" "$(jstr "$ssid")" "$(jstr "$ch")" "$(jstr "$enc")" "$dis"
	done
	printf ']'
}

wifi_ap_set() {
	# $1 section, $2 ssid, $3 key(empty=keep), $4 channel(empty=keep), $5 disabled(0|1|empty=keep)
	# rollback-wrapped: a radio reload can drop clients / your own uplink.
	local sec="$1" ssid="$2" key="$3" ch="$4" dis="$5" dev tok
	[ -n "$sec" ] || { echo ""; return 2; }
	case "$sec" in *[!a-zA-Z0-9_]*) echo ""; return 2 ;; esac
	[ "$(uci -q get "wireless.$sec.mode")" = "ap" ] || { echo ""; return 2; }
	dev="$(uci -q get "wireless.$sec.device")"
	snapshot_make
	tok="$(gen_token)"
	[ -n "$ssid" ] && uci set "wireless.$sec.ssid=$ssid"
	if [ -n "$key" ]; then
		# rotate the key without downgrading an already-strong scheme: never drop WPA3
		# (sae) or WPA2 to something weaker; only open/unset becomes WPA2-PSK.
		local curenc; curenc="$(uci -q get "wireless.$sec.encryption")"
		case "$curenc" in
			sae|sae-mixed|psk2|psk-mixed) : ;;
			*) uci set "wireless.$sec.encryption=psk2" ;;
		esac
		uci set "wireless.$sec.key=$key"
	fi
	[ -n "$ch" ] && [ -n "$dev" ] && uci set "wireless.$dev.channel=$ch"
	case "$dis" in 1) uci set "wireless.$sec.disabled=1" ;; 0) uci -q delete "wireless.$sec.disabled" ;; esac
	uci commit wireless
	if command -v wifi >/dev/null 2>&1; then wifi reload >/dev/null 2>&1; else /etc/init.d/network reload >/dev/null 2>&1; fi
	rollback_arm "$tok" "wifi-ap:$sec"
	echo "$tok"
}

onion_set() {
	# $1 = on|off -> toggle the onion transport via the wrapper; echo new state.
	# Not wrapped in the rollback engine: the wrapper changes nftables redirects
	# and the onion service, not network/wireless config. The panel stays on the
	# LAN regardless, so turning it off again is a one-click undo.
	local cmd="${ONION_CMD%% *}"
	case "$1" in on|off) : ;; *) echo "bad"; return 2 ;; esac
	command -v "$cmd" >/dev/null 2>&1 || { echo "absent"; return 3; }
	$ONION_CMD "$1" >/dev/null 2>&1
	log "onion set $1"
	onion_status | awk '{print $1}'
}

# ---------------------------------------------------------------------------
# NETWORK DETAILS  (fast; read live config/state)
# ---------------------------------------------------------------------------
dev_ipv4() { ip -4 -o addr show dev "$1" scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1; }

ipv6_status() {
	local v; v="$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null)"
	[ "$v" = 1 ] && echo off || echo on
}

ipv6_set() {
	# $1 = on|off. Global IPv6 on/off as a VPN-leak guard. Instant effect via the kernel
	# disable_ipv6 knob; persistence uses /etc/sysctl.conf -- the SAME file the provisioner
	# manages, which OpenWrt applies at boot and keeps across sysupgrade -- as the single
	# source of truth, so BOTH disable and enable survive a reboot (a separate drop-in
	# cannot: /etc/init.d/sysctl applies sysctl.conf last, so it would win). "off"
	# (disable_ipv6=1) hard-drops every IPv6 address on the box, router included; "on"
	# lifts the guard but does NOT tunnel IPv6 (the kill switch is IPv4), which is why the
	# panel flags that state as "leak risk". Not rollback-wrapped (a sysctl, not net config;
	# the panel stays reachable over IPv4).
	local sc=/etc/sysctl.conf stale=/etc/sysctl.d/30-nomadwrt-ipv6.conf
	rm -f "$stale" 2>/dev/null   # retire the earlier drop-in approach if a prior build wrote one
	case "$1" in
		off)
			echo 1 > /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null
			echo 1 > /proc/sys/net/ipv6/conf/default/disable_ipv6 2>/dev/null
			[ -f "$sc" ] || : > "$sc"
			sed -i '/^net\.ipv6\.conf\.all\.disable_ipv6=/d;/^net\.ipv6\.conf\.default\.disable_ipv6=/d' "$sc" 2>/dev/null
			printf 'net.ipv6.conf.all.disable_ipv6=1\nnet.ipv6.conf.default.disable_ipv6=1\n' >> "$sc"
			log "ipv6 disabled (leak guard on)"
			;;
		on)
			[ -f "$sc" ] && sed -i '/^net\.ipv6\.conf\.all\.disable_ipv6=/d;/^net\.ipv6\.conf\.default\.disable_ipv6=/d' "$sc" 2>/dev/null
			echo 0 > /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null
			echo 0 > /proc/sys/net/ipv6/conf/default/disable_ipv6 2>/dev/null
			/etc/init.d/network reload >/dev/null 2>&1
			log "ipv6 enabled (leak guard off; IPv6 is NOT tunnelled)"
			;;
		*) echo bad; return 2 ;;
	esac
	ipv6_status
}

ap_ssid() { [ -n "$1" ] && uci -q get "wireless.$1.ssid"; }

dns_upstream() { uci -q get dhcp.@dnsmasq[0].server | tr ' ' ','; }

dns_locked() {
	local nr srv
	nr="$(uci -q get dhcp.@dnsmasq[0].noresolv)"
	srv="$(uci -q get dhcp.@dnsmasq[0].server)"
	if [ "$nr" = 1 ] && [ -n "$VPN_DNS" ] && echo " $srv " | grep -q " $VPN_DNS "; then echo true; else echo false; fi
}

ks_active() {
	# fail-closed: a blackhole default in the VPN table (100) means clients drop
	# if the tunnel route disappears. An extra nft drop chain, where present, is
	# defense-in-depth but not required (some boxes rely on policy routing alone).
	local bh
	bh=$(ip route show table 100 2>/dev/null | grep -c blackhole)
	[ "${bh:-0}" -ge 1 ] && echo true || echo false
}

# ---------------------------------------------------------------------------
# ON-DEMAND TESTS  (need internet; run on the router, not in the Windows demo)
# ---------------------------------------------------------------------------
exit_ip_json() {
	# public exit IP as seen through the VPN tunnel
	local out ip cc org
	command -v curl >/dev/null 2>&1 || { echo '{"error":"curl missing"}'; return; }
	out="$(curl -4 -s --max-time 8 --interface "$VPN_IFACE" "$IPCHECK_URL" 2>/dev/null)"
	ip="$(echo "$out"  | sed -n 's/.*"ip"[^"]*"\([^"]*\)".*/\1/p'      | head -n1)"
	cc="$(echo "$out"  | sed -n 's/.*"country"[^"]*"\([^"]*\)".*/\1/p' | head -n1)"
	org="$(echo "$out" | sed -n 's/.*"org"[^"]*"\([^"]*\)".*/\1/p'     | head -n1)"
	[ -z "$ip" ] && { echo '{"error":"no answer (VPN down?)"}'; return; }
	printf '{"ip":"%s","country":"%s","org":"%s"}' "$(jstr "$ip")" "$(jstr "$cc")" "$(jstr "$org")"
}

dns_test_json() {
	# DNS-leak probe: the egress resolver IP as reported by a resolver-echo record
	local ip raw
	raw="$(nslookup -type=txt "$DNSLEAK_HOST" 2>/dev/null)"
	ip="$(echo "$raw" | sed -n 's/.*"\([0-9a-fA-F:.]\{4,\}\)".*/\1/p' | head -n1)"
	printf '{"resolver":"%s","locked":%s,"upstream":"%s"}' "$(jstr "$ip")" "$(dns_locked)" "$(jstr "$(dns_upstream)")"
}

ks_test_json() {
	# non-disruptive fail-closed verification (config assertions)
	local bh vpnrt nf pass
	bh=$(ip route show table 100 2>/dev/null | grep -c blackhole)
	vpnrt=$(ip route show table 100 2>/dev/null | grep -c "$VPN_IFACE")
	nf=$(nft list chain inet fw4 "$KS_CHAIN" 2>/dev/null | grep -c drop)
	if [ "${bh:-0}" -ge 1 ] && [ "${vpnrt:-0}" -ge 1 ]; then pass=true; else pass=false; fi
	printf '{"pass":%s,"blackhole":%s,"vpn_route":%s,"nft_drop":%s,"dns_locked":%s}' \
		"$pass" "${bh:-0}" "${vpnrt:-0}" "${nf:-0}" "$(dns_locked)"
}

# ---------------------------------------------------------------------------
# EXTRAS  (signal, clients, lifeline, panic)
# ---------------------------------------------------------------------------
uplink_signal() {
	# dBm for the active uplink (wifi via iwinfo, lte via mmcli); "" otherwise
	local up; up="$(active_uplink_key)"
	case "$up" in
		wifi) command -v iwinfo >/dev/null 2>&1 && iwinfo "$DEV_WIFI" info 2>/dev/null | sed -n 's/.*Signal: *\(-\{0,1\}[0-9]\{1,\}\) dBm.*/\1 dBm/p' | head -n1 ;;
		lte)  command -v mmcli  >/dev/null 2>&1 && mmcli -m any --signal-get 2>/dev/null | sed -n 's/.*rssi: *\(-\{0,1\}[0-9.]\{1,\}\) dBm.*/\1 dBm/p' | head -n1 ;;
	esac
}

client_count() { if [ -f /tmp/dhcp.leases ]; then wc -l < /tmp/dhcp.leases | tr -d ' '; else echo 0; fi; }

link_status() {
	# $1 = iface -> "up <ip>" or "down"  (overlay / mesh / P2P reachability)
	local ip; ip="$(dev_ipv4 "$1")"
	if [ -n "$ip" ]; then echo "up $ip"; else echo "down"; fi
}

panic() {
	# deliberate kill: disable ALL uplinks (no egress). NOT rollback-wrapped.
	# Recover by pressing an uplink button (uplink_set re-enables one).
	local k ifc
	for k in wifi eth lte tether; do
		eval "ifc=\$IFACE_$(echo "$k" | tr a-z A-Z)"
		[ -n "$ifc" ] && uci set "network.$ifc.disabled=1"
	done
	uci commit network
	/etc/init.d/network reload >/dev/null 2>&1
	log "PANIC: all uplinks disabled"
	echo "ok"
}

# ---------------------------------------------------------------------------
# CAPTIVE PORTAL  (public Wi-Fi: hotel / airport / cafe)
# ---------------------------------------------------------------------------
portal_check() {
	# JSON {state: online|portal|offline|unknown, url}. Probes the uplink directly.
	local dev out code loc
	dev="$(active_uplink_dev)"
	[ -z "$dev" ] && { echo '{"state":"offline","url":""}'; return; }
	command -v curl >/dev/null 2>&1 || { echo '{"state":"unknown","url":""}'; return; }
	out="$(curl -4 -s -o /dev/null -m 6 --interface "$dev" -w '%{http_code}|%{redirect_url}' "$PORTAL_CHECK_URL" 2>/dev/null)"
	code="${out%%|*}"; loc="${out#*|}"
	case "$code" in
		204)                     echo '{"state":"online","url":""}' ;;
		301|302|303|307|308|200) printf '{"state":"portal","url":"%s"}' "$(jstr "$loc")" ;;
		000|'')                  echo '{"state":"offline","url":""}' ;;
		*)                       printf '{"state":"portal","url":"%s"}' "$(jstr "$loc")" ;;
	esac
}

portal_mode_state() {
	[ "$(uci -q get network.$LAN_RULE_SECTION.disabled)" = 1 ] && echo on || echo off
}

portal_mode() {
	# $1 on|off. on = relax fail-closed protection so a client can pass the portal
	# (traffic is NOT protected); off = restore VPN + killswitch.
	case "$1" in
		on)
			uci -q delete firewall.nomadwrt_portal
			uci set firewall.nomadwrt_portal='forwarding'
			uci set firewall.nomadwrt_portal.src='lan'
			uci set firewall.nomadwrt_portal.dest='wan'
			uci set "network.$LAN_RULE_SECTION.disabled=1"
			uci commit firewall; uci commit network
			/etc/init.d/network reload >/dev/null 2>&1
			/etc/init.d/firewall reload >/dev/null 2>&1
			nft flush chain inet fw4 "$KS_CHAIN" 2>/dev/null
			log "PORTAL MODE ON (protection relaxed)"
			echo ok ;;
		off)
			uci -q delete firewall.nomadwrt_portal
			uci -q delete "network.$LAN_RULE_SECTION.disabled"
			uci commit firewall; uci commit network
			/etc/init.d/network reload >/dev/null 2>&1
			/etc/init.d/firewall reload >/dev/null 2>&1
			ifup "$VPN_IFACE" >/dev/null 2>&1
			log "PORTAL MODE OFF (fail-closed restored)"
			echo ok ;;
		*) echo bad; return 2 ;;
	esac
}

# ---------------------------------------------------------------------------
# ENCRYPTED DNS / MAC / VPN control
# ---------------------------------------------------------------------------
dns_encrypted() {
	# dot|doh|dnscrypt|off  (best-effort service detection)
	if   pgrep -f 'https-dns-proxy' >/dev/null 2>&1; then echo doh
	elif pgrep -f 'stubby'          >/dev/null 2>&1; then echo dot
	elif pgrep -f 'dnscrypt-proxy'  >/dev/null 2>&1; then echo dnscrypt
	else echo off; fi
}

uplink_mac() {
	local dev; dev="$(active_uplink_dev)"
	[ -n "$dev" ] && cat "/sys/class/net/$dev/address" 2>/dev/null
}

mac_randomize() {
	# set a random locally-administered unicast MAC on the uplink STA; reconnect.
	# first octet 02 = locally-administered + unicast; portable (tr/sed, no hexdump).
	local sec="$STA_WIFI_SECTION" tok rnd mac
	rnd="$(tr -dc 'a-f0-9' < /dev/urandom 2>/dev/null | head -c10)"
	[ "${#rnd}" -eq 10 ] || { echo ""; return 1; }
	mac="02:$(echo "$rnd" | sed 's/\(..\)\(..\)\(..\)\(..\)\(..\)/\1:\2:\3:\4:\5/')"
	snapshot_make; tok="$(gen_token)"
	uci set "wireless.$sec.macaddr=$mac"
	uci commit wireless
	if command -v wifi >/dev/null 2>&1; then wifi reload >/dev/null 2>&1; else /etc/init.d/network reload >/dev/null 2>&1; fi
	rollback_arm "$tok" "mac-rotate:$mac"
	echo "$tok"
}

vpn_endpoint() {
	command -v wg >/dev/null 2>&1 || return
	wg show "$VPN_IFACE" endpoints 2>/dev/null | awk '{print $2}' | head -n1
}

vpn_reconnect() {
	ifdown "$VPN_IFACE" >/dev/null 2>&1
	sleep 1
	ifup "$VPN_IFACE" >/dev/null 2>&1
	log "vpn reconnect"
	echo ok
}

# ---------------------------------------------------------------------------
# VPN PROFILES  (import WireGuard .conf, store many, switch between them)
# Profiles live in /etc/nomadwrt/vpn.d/<name> (chmod 600, root-only, NOT in the
# repo — they hold the private key). Applying one writes its fields into the live
# wgvpn interface + peer (uci), brings it up, waits for a handshake, and REVERTS
# to the previous network config if none appears. The kill switch stays pinned to
# the interface, so a switch is never a leak. The .conf is parsed with awk/sed and
# every value is validated (base64 keys, host:port, CIDRs) — NEVER sourced/eval'd,
# and values only ever flow into quoted `uci set` arguments.
# ---------------------------------------------------------------------------
VPN_DIR="${VPN_DIR:-/etc/nomadwrt/vpn.d}"
VPN_PEER="${VPN_PEER:-${VPN_IFACE}_peer}"
VPN_ACTIVE_FILE="${VPN_ACTIVE_FILE:-/etc/nomadwrt/vpn.active}"
VPN_HANDSHAKE_WAIT="${VPN_HANDSHAKE_WAIT:-12}"

vpn_name_ok() {
	case "$1" in
		''|.|..) return 1 ;;
		.*) return 1 ;;
		*.tmp.*) return 1 ;;
		*[!a-z0-9._-]*) return 1 ;;
	esac
	[ "${#1}" -le 32 ]
}

vpn_active_get() { head -n1 "$VPN_ACTIVE_FILE" 2>/dev/null; }
vpn_active_set() { ( umask 077; printf '%s\n' "$1" > "$VPN_ACTIVE_FILE" ) 2>/dev/null; }

# one field from a stored profile (values are pre-validated; read, never sourced)
vpn_pget() { sed -n "s/^$1=//p" "$VPN_DIR/$2" 2>/dev/null | head -n1; }

vpn_profiles_json() {
	local first=1 n active ep
	active="$(vpn_active_get)"
	printf '['
	for n in $(ls -1 "$VPN_DIR" 2>/dev/null); do
		case "$n" in *.tmp.*) continue ;; esac
		vpn_name_ok "$n" || continue
		[ -s "$VPN_DIR/$n" ] || continue
		ep="$(vpn_pget EP_HOST "$n"):$(vpn_pget EP_PORT "$n")"
		[ "$first" = 1 ] || printf ','
		first=0
		printf '{"name":"%s","active":%s,"endpoint":"%s"}' \
			"$(jstr "$n")" "$([ "$n" = "$active" ] && echo true || echo false)" "$(jstr "$ep")"
	done
	printf ']'
}

# extract a WG key's value (case-insensitive key, comments stripped, trimmed)
vpn_conf_get() {
	awk -v want="$(printf '%s' "$1" | tr 'A-Z' 'a-z')" '
		{ line=$0; sub(/[#;].*/,"",line)
		  eq=index(line,"="); if(eq==0) next
		  k=substr(line,1,eq-1); v=substr(line,eq+1)
		  gsub(/^[ \t]+|[ \t]+$/,"",k); gsub(/^[ \t]+|[ \t]+$/,"",v)
		  if(tolower(k)==want){ print v; exit } }'
}

vpn_valid_b64key() {
	case "$1" in *[!A-Za-z0-9+/=]*) return 1 ;; esac
	[ "${#1}" -eq 44 ]
}
vpn_valid_cidrlist() {
	local v
	v="$(printf '%s' "$1" | tr -d ' ')"
	[ -n "$v" ] || return 1
	case "$v" in *[!0-9A-Fa-f.:/,]*) return 1 ;; esac
	return 0
}
vpn_valid_endpoint(){
	local host="${1%:*}" port="${1##*:}"
	case "$port" in ''|*[!0-9]*) return 1 ;; esac
	[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || return 1
	[ -n "$host" ] || return 1
	case "$host" in *[!A-Za-z0-9.-]*) return 1 ;; esac
	return 0
}

vpn_import() {
	# $1 name; .conf text on stdin -> parse+validate+store. 0 ok; 2-8 = which field bad
	local name="$1" conf priv pub ep ephost epport addr allowed psk dns mtu keep tmp
	vpn_name_ok "$name" || return 2
	conf="$(cat)"
	priv="$(printf '%s' "$conf"    | vpn_conf_get PrivateKey)"
	pub="$(printf '%s' "$conf"     | vpn_conf_get PublicKey)"
	ep="$(printf '%s' "$conf"      | vpn_conf_get Endpoint)"
	addr="$(printf '%s' "$conf"    | vpn_conf_get Address)"
	allowed="$(printf '%s' "$conf" | vpn_conf_get AllowedIPs)"
	psk="$(printf '%s' "$conf"     | vpn_conf_get PresharedKey)"
	dns="$(printf '%s' "$conf"     | vpn_conf_get DNS)"
	mtu="$(printf '%s' "$conf"     | vpn_conf_get MTU)"
	keep="$(printf '%s' "$conf"    | vpn_conf_get PersistentKeepalive)"
	[ -n "$allowed" ] || allowed="0.0.0.0/0"
	vpn_valid_b64key "$priv"       || return 3
	vpn_valid_b64key "$pub"        || return 4
	vpn_valid_endpoint "$ep"       || return 5
	ephost="${ep%:*}"; epport="${ep##*:}"
	[ -n "$addr" ] && vpn_valid_cidrlist "$addr"    || return 6
	vpn_valid_cidrlist "$allowed"  || return 7
	[ -z "$psk" ] || vpn_valid_b64key "$psk" || return 8
	case "$mtu"  in ''|*[!0-9]*) mtu="" ;; esac
	case "$keep" in ''|*[!0-9]*) keep="" ;; esac
	[ -z "$dns" ] || vpn_valid_cidrlist "$dns" || dns=""
	mkdir -p "$VPN_DIR" 2>/dev/null; chmod 700 "$VPN_DIR" 2>/dev/null
	tmp="$VPN_DIR/$name.tmp.$$"
	( umask 077; {
		printf 'PRIV=%s\n'    "$priv"
		printf 'PUB=%s\n'     "$pub"
		printf 'EP_HOST=%s\n' "$ephost"
		printf 'EP_PORT=%s\n' "$epport"
		printf 'ADDR=%s\n'    "$addr"
		printf 'ALLOWED=%s\n' "$allowed"
		[ -n "$psk" ]  && printf 'PSK=%s\n'  "$psk"
		[ -n "$mtu" ]  && printf 'MTU=%s\n'  "$mtu"
		[ -n "$keep" ] && printf 'KEEP=%s\n' "$keep"
		[ -n "$dns" ]  && printf 'DNS=%s\n'  "$dns"
		:
	} > "$tmp" ; ) 2>/dev/null || return 1
	mv "$tmp" "$VPN_DIR/$name" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
	chmod 600 "$VPN_DIR/$name" 2>/dev/null
	return 0
}

vpn_apply() {
	# $1 profile -> write to wgvpn, bring up, verify handshake; revert on fail.
	# echoes: ok | nohandshake | error
	local name="$1" priv pub ephost epport addr allowed psk mtu keep a i st
	vpn_name_ok "$name" || { echo error; return 2; }
	[ -s "$VPN_DIR/$name" ] || { echo error; return 2; }
	priv="$(vpn_pget PRIV "$name")"; pub="$(vpn_pget PUB "$name")"
	ephost="$(vpn_pget EP_HOST "$name")"; epport="$(vpn_pget EP_PORT "$name")"
	addr="$(vpn_pget ADDR "$name")"; allowed="$(vpn_pget ALLOWED "$name")"
	psk="$(vpn_pget PSK "$name")"; mtu="$(vpn_pget MTU "$name")"; keep="$(vpn_pget KEEP "$name")"
	# re-validate before touching uci (defense in depth; the stored file is root-only)
	vpn_valid_b64key "$priv" && vpn_valid_b64key "$pub" && vpn_valid_endpoint "$ephost:$epport" \
		&& vpn_valid_cidrlist "$addr" && vpn_valid_cidrlist "$allowed" || { echo error; return 3; }
	[ -z "$psk" ] || vpn_valid_b64key "$psk" || { echo error; return 3; }
	[ -f "$PENDING" ] && { echo busy; return 4; }   # don't clobber an armed rollback snapshot
	snapshot_make
	uci set "network.$VPN_IFACE.private_key=$priv"
	uci -q delete "network.$VPN_IFACE.addresses"
	for a in $(printf '%s' "$addr" | tr ',' ' '); do [ -n "$a" ] && uci add_list "network.$VPN_IFACE.addresses=$a"; done
	[ -n "$mtu" ] && uci set "network.$VPN_IFACE.mtu=$mtu"
	# ensure exactly one peer section of the right type (provisioning may have named
	# it differently, e.g. vpn_peer); drop any existing, declare our canonical one
	for a in $(uci show network 2>/dev/null | grep "=wireguard_$VPN_IFACE" | cut -d. -f2 | cut -d= -f1); do
		uci -q delete "network.$a"
	done
	uci set "network.$VPN_PEER=wireguard_$VPN_IFACE"
	uci set "network.$VPN_PEER.public_key=$pub"
	if [ -n "$psk" ]; then uci set "network.$VPN_PEER.preshared_key=$psk"; else uci -q delete "network.$VPN_PEER.preshared_key"; fi
	uci set "network.$VPN_PEER.endpoint_host=$ephost"
	uci set "network.$VPN_PEER.endpoint_port=$epport"
	uci -q delete "network.$VPN_PEER.allowed_ips"
	for a in $(printf '%s' "$allowed" | tr ',' ' '); do [ -n "$a" ] && uci add_list "network.$VPN_PEER.allowed_ips=$a"; done
	[ -n "$keep" ] && uci set "network.$VPN_PEER.persistent_keepalive=$keep"
	uci commit network
	ifdown "$VPN_IFACE" >/dev/null 2>&1
	ifup "$VPN_IFACE" >/dev/null 2>&1
	i=0
	while [ "$i" -lt "$VPN_HANDSHAKE_WAIT" ]; do
		sleep 1; i=$((i+1))
		st="$(vpn_status | awk '{print $1}')"
		if [ "$st" = up ]; then vpn_active_set "$name"; log "vpn profile applied: $name"; echo ok; return 0; fi
	done
	snapshot_restore
	ifup "$VPN_IFACE" >/dev/null 2>&1
	log "vpn profile $name: no handshake, reverted"
	echo nohandshake
	return 1
}

vpn_delete() {
	local name="$1" wasactive=""
	vpn_name_ok "$name" || return 2
	[ -s "$VPN_DIR/$name" ] || return 4
	[ "$(vpn_active_get)" = "$name" ] && wasactive=1
	rm -f "$VPN_DIR/$name" 2>/dev/null
	if [ -n "$wasactive" ]; then
		rm -f "$VPN_ACTIVE_FILE" 2>/dev/null
		ifdown "$VPN_IFACE" >/dev/null 2>&1                                 # disconnect the live tunnel
		uci -q delete "network.$VPN_IFACE.private_key"; uci commit network  # scrub the secret from config
		log "vpn active profile deleted: $name (disconnected, key scrubbed)"
	fi
	return 0
}

status_json() {
	local up updev vpn_state vpn_age onion_state onion_ready nb_state nb_ip ts_state ts_ip lab_state lab_ip pend p_action p_remain p_dl p_tok
	up="$(active_uplink_key)"; updev="$(active_uplink_dev)"
	set -- $(vpn_status);      vpn_state="$1"; vpn_age="$2"
	set -- $(onion_status);  onion_state="$1"; onion_ready="$2"
	set -- $(link_status "$LIFELINE_IFACE"); nb_state="$1"; nb_ip="$2"
	set -- $(link_status "$TS_IFACE");        ts_state="$1"; ts_ip="$2"
	set -- $(link_status "$LAB_WG_IFACE");     lab_state="$1"; lab_ip="$2"
	pend=false; p_action=""; p_remain=-1; p_dl=""; p_tok=""
	if [ -f "$PENDING" ]; then
		pend=true
		p_action="$(pending_action)"; p_dl="$(pending_deadline)"; p_tok="$(pending_token)"
		if [ -n "$p_dl" ]; then p_remain=$(( p_dl - $(now) )); [ "$p_remain" -lt 0 ] && p_remain=0; fi
	fi
	printf '{'
	printf '"uplink":"%s","uplink_dev":"%s",' "$up" "$(jstr "$updev")"
	printf '"ip_wifi":"%s","ip_eth":"%s","ip_lte":"%s","ip_tether":"%s",' \
		"$(jstr "$(dev_ipv4 "$DEV_WIFI")")" "$(jstr "$(dev_ipv4 "$DEV_ETH")")" "$(jstr "$(dev_ipv4 "$DEV_LTE")")" "$(jstr "$(dev_ipv4 "$DEV_TETHER")")"
	printf '"vpn":"%s","vpn_age":%s,' "$vpn_state" "${vpn_age:--1}"
	printf '"onion":"%s","onion_ready":"%s",' "$onion_state" "$onion_ready"
	printf '"ipv6":"%s",' "$(ipv6_status)"
	printf '"dns":"%s","dns_locked":%s,' "$(jstr "$(dns_upstream)")" "$(dns_locked)"
	printf '"ks_active":%s,' "$(ks_active)"
	printf '"signal":"%s","clients":%s,' "$(jstr "$(uplink_signal)")" "$(client_count)"
	printf '"netbird":"%s","netbird_ip":"%s",' "$nb_state" "$(jstr "$nb_ip")"
	printf '"tailscale":"%s","tailscale_ip":"%s",' "$ts_state" "$(jstr "$ts_ip")"
	printf '"lab":"%s","lab_ip":"%s",' "$lab_state" "$(jstr "$lab_ip")"
	printf '"portal_mode":"%s","dns_enc":"%s",' "$(portal_mode_state)" "$(dns_encrypted)"
	printf '"uplink_mac":"%s","vpn_endpoint":"%s",' "$(jstr "$(uplink_mac)")" "$(jstr "$(vpn_endpoint)")"
	printf '"ssid24":"%s","ssid5":"%s",' "$(jstr "$(ap_ssid "$AP_IFACE_24")")" "$(jstr "$(ap_ssid "$AP_IFACE_5")")"
	printf '"timeout":%s,' "$ROLLBACK_TIMEOUT"
	printf '"pending":%s' "$pend"
	if [ "$pend" = true ]; then
		printf ',"pending_action":"%s","pending_remaining":%s,"pending_token":"%s"' \
			"$(jstr "$p_action")" "$p_remain" "$p_tok"
	fi
	printf '}'
}
