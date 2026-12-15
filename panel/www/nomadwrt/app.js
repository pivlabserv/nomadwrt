/* nomadwrt panel — vanilla JS, no deps. Talks to cgi-bin/nomadwrt-api. */
(function () {
  "use strict";
  var API = "cgi-bin/nomadwrt-api";
  var POLL_MS = 3000;
  var UPMAP = { wifi: "Wi-Fi", eth: "Ethernet", lte: "LTE", tether: "Tethering", none: "none" };

  var local = null;            // pending risky change { token, deadline(ms), action }
  var panicArmed = false, panicTimer = null;
  var lastPortalCheck = 0;
  var curOnion = "off";

  var $ = function (id) { return document.getElementById(id); };
  function setText(id, t) { var e = $(id); if (e) e.textContent = t; }
  function setDot(id, cls) { var e = $(id); if (e) e.className = "dot" + (cls ? " " + cls : ""); }
  function badge(id, cls, text) {
    var e = $(id); if (!e) return;
    e.className = "badge" + (cls ? " " + cls : "");
    e.textContent = text;
  }
  function renderLink(id, state, ip) {
    var up = state === "up";
    badge("val-" + id, up ? "ok" : "bad", up ? "up" : "down");
    setText("sub-" + id, up ? (ip || "") : "");
  }
  function tclass(id, base, state) { var e = $(id); if (e) e.setAttribute("class", base + (state ? " " + state : "")); }
  function renderTopology(st) {
    var up = st.uplink, conn = { eth: st.ip_eth, wifi: st.ip_wifi, lte: st.ip_lte, tether: st.ip_tether };
    ["eth", "wifi", "lte", "tether"].forEach(function (k) {
      var on = (up === k) || !!conn[k];   // connected = active uplink OR has an IP
      tclass("t-" + k, "tnode", on ? "active" : "");
      tclass("tl-" + k, "tline", on ? "on" : "");   // "on" = green line; else no line at all
    });
    var vpnUp = st.vpn === "up";
    tclass("t-vpn", "tbadge", vpnUp ? "ok" : "bad");
    setText("t-vpn-mark", vpnUp ? "✓" : "✗");
    var ksOn = !!st.ks_active;
    tclass("t-ks", "tbadge", ksOn ? "ok" : "");          // green when active, greyed when not
    setText("t-ks-mark", ksOn ? "✓" : "✗");
    tclass("t-onion", "tbadge", st.onion === "on" ? "bad" : "");   // red when on, grey when off
    var ap24 = !!st.ssid24, ap5 = !!st.ssid5;
    tclass("t-ap24", "tnode", ap24 ? "active" : ""); tclass("tl-ap24", "tline", ap24 ? "on" : "");
    tclass("t-ap5", "tnode", ap5 ? "active" : ""); tclass("tl-ap5", "tline", ap5 ? "on" : "");
    setText("t-ssid24", dash(st.ssid24)); setText("t-ssid5", dash(st.ssid5));
    setText("t-clients", (st.clients != null ? st.clients : 0) + " clients");
  }
  function setStatus(t) { setText("status-line", t); }

  function api(action, method, body) {
    var url = API + "?action=" + encodeURIComponent(action);
    var opts = { method: method || "GET", cache: "no-store" };
    if (method === "POST") {
      opts.headers = { "Content-Type": "application/x-www-form-urlencoded", "X-NW-CSRF": "1" };
      opts.body = body ? new URLSearchParams(body).toString() : "";
    }
    return fetch(url, opts).then(function (r) { return r.json(); });
  }

  function fmtAge(s) {
    s = parseInt(s, 10);
    if (isNaN(s) || s < 0) return "";
    if (s < 90) return s + "s ago";
    return Math.round(s / 60) + "m ago";
  }
  function dash(v) { return (v === undefined || v === null || v === "") ? "—" : v; }

  /* ---- status rendering ---- */
  function render(st) {
    renderTopology(st);
    // uplink
    var up = st.uplink || "none";
    var upip = st["ip_" + up] || "";
    setText("val-uplink", UPMAP[up] || up);
    setText("sub-uplink", up === "none" ? " " : (st.uplink_dev || "") + (upip ? " · " + upip : "") + (st.signal ? " · " + st.signal : ""));
    setDot("dot-uplink", up === "none" ? "red" : "ok");
    var btns = document.querySelectorAll(".big");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-mode") === up);
    }
    // per-uplink IPs under the buttons
    setText("ip-wifi", dash(st.ip_wifi));
    setText("ip-eth", dash(st.ip_eth));
    setText("ip-lte", dash(st.ip_lte));

    // vpn
    var v = st.vpn || "down";
    setText("val-vpn", v);
    setText("sub-vpn", (v === "up" || v === "stale") ? fmtAge(st.vpn_age) : " ");
    setDot("dot-vpn", v === "up" ? "ok" : (v === "stale" ? "amber" : "red"));

    // TOR
    var t = st.onion || "off";
    curOnion = t;
    setText("val-onion", (t === "absent") ? "n/a" : t);
    setText("sub-onion", (t === "on") ? (st.onion_ready || "") : " ");
    setDot("dot-onion", t === "on" ? "ok" : "");
    var tg = $("onion-toggle");
    if (tg) {
      if (t === "absent") { tg.classList.add("hidden"); }
      else {
        tg.classList.remove("hidden");
        tg.classList.toggle("on", t === "on");
        tg.setAttribute("aria-checked", t === "on" ? "true" : "false");
      }
    }

    // IPv6
    var v6 = st.ipv6 || "on";
    setText("val-ipv6", v6);
    badge("badge-ipv6", v6 === "off" ? "ok" : "bad", v6 === "off" ? "disabled" : "leak risk");

    // DNS
    setText("val-dns", dash(st.dns));
    badge("badge-dns", st.dns_locked ? "ok" : "warn", st.dns_locked ? "locked to VPN" : "unverified");

    // Kill switch
    badge("val-ks", st.ks_active ? "ok" : "bad", st.ks_active ? "active" : "inactive");

    // Mesh & P2P links
    renderLink("netbird", st.netbird, st.netbird_ip);
    renderLink("tailscale", st.tailscale, st.tailscale_ip);
    renderLink("lab", st.lab, st.lab_ip);

    // Clients on the LAN
    setText("val-clients", (st.clients !== undefined && st.clients !== null) ? st.clients : "—");

    // SSIDs
    setText("val-ssid24", dash(st.ssid24));
    setText("val-ssid5", dash(st.ssid5));

    // DNS encrypted + uplink MAC + VPN endpoint
    var enc = st.dns_enc || "off";
    badge("badge-dnsenc", enc === "off" ? "warn" : "ok", enc === "off" ? "plaintext" : enc.toUpperCase());
    setText("val-mac", dash(st.uplink_mac));
    setText("val-vpnep", dash(st.vpn_endpoint));

    // Portal mode banner (public-network / unprotected)
    if (st.portal_mode === "on") {
      $("portal-banner").classList.remove("hidden");
      if (Date.now() - lastPortalCheck > 12000) { lastPortalCheck = Date.now(); checkPortal(); }
    } else {
      $("portal-banner").classList.add("hidden");
    }

    setText("devline", new Date().toLocaleTimeString());

    // pending / rollback banner
    if (st.pending) {
      var rem = parseInt(st.pending_remaining, 10);
      if (!isNaN(rem)) local = { token: st.pending_token, deadline: Date.now() + rem * 1000, action: st.pending_action || "" };
    } else if (local) {
      local = null; hideBanner();
      setStatus(up === "none" ? "uplink down — reverted to last-good" : "ready");
    }
  }

  /* ---- rollback banner ---- */
  function showBanner(label) {
    $("banner").classList.remove("hidden");
    if (label) $("banner-msg").textContent =
      "Applied: " + label + ". If you can read this, press “Keep connection”. No response = automatic revert.";
  }
  function hideBanner() { $("banner").classList.add("hidden"); }
  function tick() {
    if (!local) return;
    var total = (window.__NW_TIMEOUT || 90) * 1000;
    var remMs = Math.max(0, local.deadline - Date.now());
    var secs = Math.ceil(remMs / 1000);
    setText("countnum", secs + "s");
    $("countfill").style.width = Math.max(0, Math.min(100, (remMs / total) * 100)) + "%";
    showBanner(local.action);
    if (secs <= 0) { $("banner-msg").textContent = "No confirmation — reverting to last-good…"; setStatus("reverting…"); }
  }

  /* ---- actions ---- */
  function switchUplink(mode, btn) {
    btn.classList.add("busy");
    setStatus("switching to " + (UPMAP[mode] || mode) + "…");
    api("uplink", "POST", { mode: mode }).then(function (res) {
      btn.classList.remove("busy");
      if (res && res.ok) {
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "uplink → " + (UPMAP[mode] || mode) };
        showBanner(local.action); tick(); refresh();
      } else { setStatus("switch failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      btn.classList.remove("busy");
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: "uplink → " + (UPMAP[mode] || mode) };
      showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }

  function connectUplink(mode) {
    setStatus("connecting via " + (UPMAP[mode] || mode) + "…");
    api("uplink", "POST", { mode: mode }).then(function (res) {
      if (res && res.ok) {
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "uplink → " + (UPMAP[mode] || mode) };
        showBanner(local.action); tick(); refresh();
      } else { setStatus("switch failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: "uplink → " + (UPMAP[mode] || mode) };
      showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }
  function openWifiMenu() {
    var el = $("btn-scan");
    if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "center" });
    scan();
  }

  function keep() {
    if (!local) { hideBanner(); return; }
    api("confirm", "POST", { token: local.token }).then(function () {
      local = null; hideBanner(); setStatus("change kept"); refresh();
    }).catch(function () { setStatus("confirm failed — retry"); });
  }
  function undo() {
    api("rollback", "POST", { token: local ? local.token : "" }).then(function () {
      local = null; hideBanner(); setStatus("reverted"); refresh();
    }).catch(function () { setStatus("revert request failed"); });
  }

  function onionFlip() {
    var turnOn = curOnion !== "on";
    setStatus("TOR → " + (turnOn ? "on" : "off") + "…");
    api("onion", "POST", { state: turnOn ? "on" : "off" }).then(function (res) {
      if (!res || !res.ok) setStatus("TOR toggle failed: " + ((res && res.error) || "unknown"));
      refresh();
    }).catch(function () { setStatus("TOR toggle failed"); });
  }
  function toggleOnion() {
    var tg = $("onion-toggle");
    if (tg && tg.classList.contains("hidden")) return;
    onionFlip();
  }

  function ipcheck() {
    var b = $("btn-ipcheck"); b.disabled = true; b.textContent = "…";
    setText("val-exitip", "checking…"); setText("sub-exitip", "");
    api("ipcheck").then(function (r) {
      b.disabled = false; b.textContent = "Check";
      if (r && r.ip) { setText("val-exitip", r.ip); setText("sub-exitip", [r.country, r.org].filter(Boolean).join(" · ")); }
      else { setText("val-exitip", "no answer"); setText("sub-exitip", (r && r.error) || ""); }
    }).catch(function () { b.disabled = false; b.textContent = "Check"; setText("val-exitip", "failed"); });
  }

  function dnstest() {
    var b = $("btn-dnstest"); b.disabled = true; b.textContent = "…";
    setText("sub-dns", "testing…");
    api("dns_test").then(function (r) {
      b.disabled = false; b.textContent = "Leak test";
      badge("badge-dns", r && r.locked ? "ok" : "warn", r && r.locked ? "locked to VPN" : "unverified");
      setText("sub-dns", r && r.resolver ? ("egress resolver seen: " + r.resolver) : "resolver probe: no answer");
    }).catch(function () { b.disabled = false; b.textContent = "Leak test"; setText("sub-dns", "test failed"); });
  }

  function kstest() {
    var b = $("btn-kstest"); b.disabled = true; b.textContent = "…";
    setText("sub-ks", "verifying…");
    api("ks_test").then(function (r) {
      b.disabled = false; b.textContent = "Test";
      if (r && typeof r.pass !== "undefined") {
        badge("val-ks", r.pass ? "ok" : "bad", r.pass ? "active & verified" : "FAILED");
        setText("sub-ks", "blackhole=" + r.blackhole + " nft-drop=" + r.nft_drop + " vpn-route=" + r.vpn_route + " dns-locked=" + r.dns_locked);
      } else { setText("sub-ks", "test unavailable"); }
    }).catch(function () { b.disabled = false; b.textContent = "Test"; setText("sub-ks", "test failed"); });
  }

  function panic() {
    var b = $("btn-panic");
    if (!panicArmed) {
      panicArmed = true; b.classList.add("armed"); b.textContent = "Tap again to cut all";
      panicTimer = setTimeout(function () { panicArmed = false; b.classList.remove("armed"); b.textContent = "Cut all uplinks"; }, 3000);
      return;
    }
    clearTimeout(panicTimer); panicArmed = false; b.classList.remove("armed");
    b.textContent = "Cutting…"; b.disabled = true;
    setStatus("PANIC — cutting all uplinks…");
    api("panic", "POST", {}).then(function (res) {
      b.disabled = false; b.textContent = "Cut all uplinks";
      setStatus(res && res.ok ? "all uplinks down — pick one to reconnect" : "panic failed");
      refresh();
    }).catch(function () { b.disabled = false; b.textContent = "Cut all uplinks"; setStatus("panic failed"); });
  }

  /* ---- captive portal / public network ---- */
  function connectPublic() {
    setStatus("entering portal mode (unprotected)…");
    setText("portal-status", "opening direct access so you can reach the login page…");
    api("portal", "POST", { state: "on" }).then(function () {
      refresh(); scan(); lastPortalCheck = Date.now(); checkPortal();
    }).catch(function () { setStatus("portal mode failed"); });
  }
  function secure() {
    setStatus("securing (VPN + kill switch)…");
    api("portal", "POST", { state: "off" }).then(function () {
      setText("portal-status", " "); refresh();
    }).catch(function () { setStatus("secure failed"); });
  }
  function checkPortal() {
    api("portal_check").then(function (r) {
      var s = r && r.state, msg, bs;
      if (s === "online") { msg = "Online — no portal. Press “Secure now”."; bs = "online"; }
      else if (s === "portal") { msg = "Captive portal detected — " + (r.url ? ("open " + r.url) : "open any http page") + " on a device connected to this router."; bs = "portal detected"; }
      else if (s === "offline") { msg = "No uplink yet — join a network from the list below."; bs = "offline"; }
      else { msg = "portal check unavailable"; bs = "unknown"; }
      setText("portal-status", msg); setText("portal-banner-state", bs);
    }).catch(function () { setText("portal-status", "portal check failed"); });
  }

  function macRotate() {
    var b = $("btn-macrotate"); b.disabled = true;
    setStatus("rotating uplink MAC…");
    api("mac_rotate", "POST", {}).then(function (res) {
      b.disabled = false;
      if (res && res.ok) {
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "MAC rotate" };
        showBanner(local.action); tick(); refresh();
      } else { setStatus("MAC rotate failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () { b.disabled = false; setStatus("MAC rotate failed"); });
  }

  function vpnReconnect() {
    var b = $("btn-vpnrecon"); b.disabled = true; b.textContent = "…";
    setStatus("reconnecting VPN…");
    api("vpn_reconnect", "POST", {}).then(function () {
      b.disabled = false; b.textContent = "Reconnect"; setStatus("VPN reconnect requested"); setTimeout(refresh, 2500);
    }).catch(function () { b.disabled = false; b.textContent = "Reconnect"; setStatus("reconnect failed"); });
  }

  /* ---- wifi scan / join ---- */
  function scan() {
    var btn = $("btn-scan"); btn.disabled = true; btn.textContent = "Scanning…";
    var list = $("scanlist"); list.innerHTML = '<li class="muted">Scanning…</li>';
    api("wifi_scan").then(function (res) {
      btn.disabled = false; btn.textContent = "Scan";
      var nets = (res && res.networks) || [];
      if (!nets.length) { list.innerHTML = '<li class="muted">No networks found &mdash; scanning is limited while the 2.4 GHz AP is active; press Scan again.</li>'; return; }
      nets.sort(function (a, b) { return parseInt(a.signal, 10) < parseInt(b.signal, 10) ? 1 : -1; });
      list.innerHTML = "";
      nets.forEach(function (n) {
        var li = document.createElement("li"); li.className = "net";
        var main = document.createElement("div"); main.className = "net-main";
        var s = document.createElement("div"); s.className = "net-ssid"; s.textContent = n.ssid || "(hidden)";
        var e = document.createElement("div"); e.className = "net-enc"; e.textContent = n.enc || "";
        main.appendChild(s); main.appendChild(e);
        var sig = document.createElement("div"); sig.className = "sig"; sig.textContent = (n.signal || "") + " dBm";
        li.appendChild(main); li.appendChild(sig);
        li.addEventListener("click", function () { openJoin(n.ssid); });
        list.appendChild(li);
      });
    }).catch(function () { btn.disabled = false; btn.textContent = "Scan"; list.innerHTML = '<li class="muted">Scan failed.</li>'; });
  }
  function openJoin(ssid) { $("join-ssid").value = ssid || ""; $("join-key").value = ""; $("joinform").classList.remove("hidden"); $("join-key").focus(); }
  function submitJoin(ev) {
    ev.preventDefault();
    var ssid = $("join-ssid").value, key = $("join-key").value;
    if (!ssid) return;
    setStatus("joining “" + ssid + "”…");
    api("wifi_join", "POST", { ssid: ssid, key: key }).then(function (res) {
      if (res && res.ok) {
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "Wi-Fi join → " + ssid };
        $("joinform").classList.add("hidden"); showBanner(local.action); tick(); refresh();
      } else { setStatus("join failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: "Wi-Fi join → " + ssid };
      $("joinform").classList.add("hidden"); showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }

  /* ---- wifi AP management ---- */
  function loadAps() {
    var box = $("aplist"); if (!box) return;
    api("wifi_aps").then(function (aps) {
      if (!aps || !aps.length) { box.innerHTML = '<div class="muted small">No access points configured.</div>'; return; }
      box.innerHTML = "";
      aps.forEach(function (ap) { box.appendChild(apCard(ap)); });
    }).catch(function () { box.innerHTML = '<div class="muted small">Could not load access points.</div>'; });
  }
  function apCard(ap) {
    var bb = String(ap.band || "");
    var band = /^6|6g/.test(bb) ? "6 GHz"
      : ((/^5|^11a|5g/.test(bb) || parseInt(ap.channel, 10) >= 32) ? "5 GHz" : "2.4 GHz");
    var w = document.createElement("div"); w.className = "apcard";
    w.innerHTML =
      '<div class="aphead"><span class="apband">' + band + '</span>' +
      '<label class="apen"><input type="checkbox" class="ap-enabled"> enabled</label></div>' +
      '<div class="aprow"><label>SSID</label><input class="ap-ssid" type="text" maxlength="32"></div>' +
      '<div class="aprow"><label>Password</label><input class="ap-key" type="password" placeholder="blank keeps current" autocomplete="new-password"></div>' +
      '<div class="aprow two"><div><label>Channel</label><input class="ap-ch" type="text" inputmode="numeric"></div>' +
      '<div class="apenc muted small"></div></div>' +
      '<div class="aprow actions"><button class="btn ok ap-save">Save (with rollback)</button></div>';
    w.querySelector(".ap-enabled").checked = !ap.disabled;
    w.querySelector(".ap-ssid").value = ap.ssid || "";
    w.querySelector(".ap-ch").value = ap.channel || "";
    w.querySelector(".apenc").textContent = ap.enc || "";
    w.querySelector(".ap-save").addEventListener("click", function () { saveAp(ap, w); });
    return w;
  }
  function saveAp(ap, w) {
    var ssid = w.querySelector(".ap-ssid").value.replace(/^\s+|\s+$/g, "");
    var key = w.querySelector(".ap-key").value;
    var ch = w.querySelector(".ap-ch").value.replace(/^\s+|\s+$/g, "");
    var enabled = w.querySelector(".ap-enabled").checked;
    if (!ssid) { setStatus("SSID cannot be empty"); return; }
    if (/[\x00-\x1f]/.test(ssid)) { setStatus("SSID: no control characters"); return; }
    if (key && (key.length < 8 || key.length > 63)) { setStatus("password must be 8–63 characters"); return; }
    if (ch && ch !== "auto" && !/^[0-9]+$/.test(ch)) { setStatus("channel must be a number (or 'auto')"); return; }
    var body = { section: ap.section, ssid: ssid, channel: ch, disabled: enabled ? "0" : "1" };
    if (key) body.key = key;
    var btn = w.querySelector(".ap-save"); btn.disabled = true; btn.textContent = "Saving…";
    setStatus("updating Wi-Fi AP…");
    api("wifi_ap_set", "POST", body).then(function (res) {
      btn.disabled = false; btn.textContent = "Save (with rollback)";
      if (res && res.ok) {
        w.querySelector(".ap-key").value = "";
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "Wi-Fi AP → " + ssid };
        showBanner(local.action); tick(); refresh();
      } else { setStatus("AP update failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      btn.disabled = false; btn.textContent = "Save (with rollback)";
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: "Wi-Fi AP → " + ssid };
      showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }

  /* ---- polling ---- */
  function refresh() {
    return api("status").then(function (st) {
      window.__NW_TIMEOUT = st.timeout || window.__NW_TIMEOUT || 90;
      render(st);
      if (!local) setStatus("ready");
    }).catch(function () {
      if (local) setStatus("no response — waiting (auto-revert armed)");
      else setStatus("no response from router");
    });
  }

  function init() {
    var btns = document.querySelectorAll(".big");
    for (var i = 0; i < btns.length; i++) {
      (function (b) { b.addEventListener("click", function () { switchUplink(b.getAttribute("data-mode"), b); }); })(btns[i]);
    }
    $("btn-scan").addEventListener("click", scan);
    $("btn-keep").addEventListener("click", keep);
    $("btn-undo").addEventListener("click", undo);
    $("onion-toggle").addEventListener("click", toggleOnion);
    $("btn-ipcheck").addEventListener("click", ipcheck);
    $("btn-dnstest").addEventListener("click", dnstest);
    $("btn-kstest").addEventListener("click", kstest);
    $("btn-panic").addEventListener("click", panic);
    $("btn-pubnet").addEventListener("click", connectPublic);
    $("btn-secure").addEventListener("click", secure);
    $("btn-macrotate").addEventListener("click", macRotate);
    $("btn-vpnrecon").addEventListener("click", vpnReconnect);
    var onClick = function (id, fn) { var e = $(id); if (e) e.addEventListener("click", fn); };
    onClick("t-onion", onionFlip);
    onClick("t-wifi", openWifiMenu);
    onClick("t-lte", function () { connectUplink("lte"); });
    onClick("t-tether", function () { connectUplink("tether"); });
    var apb = $("btn-aps"); if (apb) apb.addEventListener("click", loadAps);
    loadAps();
    $("joinform").addEventListener("submit", submitJoin);
    $("join-cancel").addEventListener("click", function () { $("joinform").classList.add("hidden"); });

    refresh();
    setInterval(refresh, POLL_MS);
    setInterval(tick, 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
