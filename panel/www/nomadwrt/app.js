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
  var curIpv6 = "on";
  var appStarted = false, authLost = false;
  var curUser = null, curIsAdmin = false, regName = "";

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
      opts.headers = { "Content-Type": "application/x-www-form-urlencoded" };
      opts.body = body ? new URLSearchParams(body).toString() : "";
    }
    return fetch(url, opts).then(function (r) {
      return r.json().then(function (j) {
        // this uhttpd sends HTTP 200 even for gated replies, so detect an
        // expired/absent session from the body marker (or a real 401 elsewhere)
        if (r.status === 401 || (j && j.need_auth)) { onAuthLost(); return Promise.reject({ authLost: true }); }
        return j;
      });
    });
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
    curIpv6 = v6;
    setText("val-ipv6", v6);
    badge("badge-ipv6", v6 === "off" ? "ok" : "bad", v6 === "off" ? "disabled" : "leak risk");
    var v6b = $("btn-ipv6");
    if (v6b) { v6b.textContent = v6 === "off" ? "Enable" : "Disable"; v6b.classList.toggle("pub", v6 !== "off"); }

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
      var wasAp = /^(AP |Wi-Fi AP|Wi-Fi password)/.test(local.action || "");
      local = null; hideBanner();
      setStatus(up === "none" ? "uplink down — reverted to last-good" : "ready");
      if (wasAp) loadAps();   // reconcile AP cards (enabled/SSID/password) with router truth after confirm or auto-revert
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

  function ipv6Flip() {
    var turnOff = curIpv6 !== "off";           // currently on -> disable (removes the leak)
    var b = $("btn-ipv6"); if (b) b.disabled = true;
    setStatus("IPv6 → " + (turnOff ? "off" : "on") + "…");
    api("ipv6", "POST", { state: turnOff ? "off" : "on" }).then(function (res) {
      if (b) b.disabled = false;
      if (!res || !res.ok) setStatus("IPv6 toggle failed: " + ((res && res.error) || "unknown"));
      refresh();
    }).catch(function () { if (b) b.disabled = false; setStatus("IPv6 toggle failed"); });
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
    var enabled = !ap.disabled;
    var w = document.createElement("div"); w.className = "apcard";
    w.innerHTML =
      '<div class="aphead"><span class="apband">' + band + '</span>' +
      '<button type="button" class="btn small ap-toggle"></button></div>' +
      '<div class="aprow"><label>SSID</label><input class="ap-ssid" type="text" maxlength="32"></div>' +
      '<div class="aprow"><label>Password</label><input class="ap-key" type="password" placeholder="new password (8–63) · blank keeps current" autocomplete="new-password"></div>' +
      '<div class="aprow two"><div><label>Channel</label><input class="ap-ch" type="text" inputmode="numeric"></div>' +
      '<div class="apenc muted small"></div></div>' +
      '<div class="aprow actions two-btn"><button class="btn ok ap-save">Save (with rollback)</button>' +
      '<button class="btn ok ap-pass">Change password</button></div>';
    w.querySelector(".ap-ssid").value = ap.ssid || "";
    w.querySelector(".ap-ch").value = ap.channel || "";
    w.querySelector(".apenc").textContent = ap.enc || "";
    var tg = w.querySelector(".ap-toggle");
    setApToggle(tg, enabled);
    tg.addEventListener("click", function () { toggleApEnabled(ap, w, tg); });
    w.querySelector(".ap-save").addEventListener("click", function () { saveAp(ap, w); });
    w.querySelector(".ap-pass").addEventListener("click", function () { changeApPass(ap, w); });
    return w;
  }
  function setApToggle(btn, enabled) {
    if (!btn) return;
    btn.textContent = enabled ? "Enabled" : "Disabled";
    btn.classList.toggle("on", !!enabled);
    btn.classList.toggle("off", !enabled);
    btn.setAttribute("aria-pressed", enabled ? "true" : "false");
  }
  function saveAp(ap, w) {
    if (local) { setStatus("confirm or undo the current change first"); return; }
    var ssid = w.querySelector(".ap-ssid").value.replace(/^\s+|\s+$/g, "");
    var ch = w.querySelector(".ap-ch").value.replace(/^\s+|\s+$/g, "");
    if (!ssid) { setStatus("SSID cannot be empty"); return; }
    if (/[\x00-\x1f]/.test(ssid)) { setStatus("SSID: no control characters"); return; }
    if (ch && ch !== "auto" && !/^[0-9]+$/.test(ch)) { setStatus("channel must be a number (or 'auto')"); return; }
    var body = { section: ap.section, ssid: ssid, channel: ch };   // password & on/off have their own buttons
    var btn = w.querySelector(".ap-save"); btn.disabled = true; btn.textContent = "Saving…";
    setStatus("updating Wi-Fi AP…");
    api("wifi_ap_set", "POST", body).then(function (res) {
      btn.disabled = false; btn.textContent = "Save (with rollback)";
      if (res && res.ok) {
        ap.ssid = ssid;   // keep the card model in sync so a later toggle/password change can't revert the rename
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
  function toggleApEnabled(ap, w, tg) {
    if (local) { setStatus("confirm or undo the current change first"); return; }
    var nowEnabled = tg.classList.contains("on");
    var want = !nowEnabled;
    var name = w.querySelector(".ap-ssid").value.replace(/^\s+|\s+$/g, "") || ap.ssid || "AP";
    tg.disabled = true;
    setApToggle(tg, want);                         // optimistic; reconciled when the change settles (loadAps)
    setStatus((want ? "enabling" : "disabling") + " " + name + "…");
    var act = (want ? "AP enable → " : "AP disable → ") + name;
    api("wifi_ap_set", "POST", { section: ap.section, disabled: want ? "0" : "1" }).then(function (res) {
      tg.disabled = false;
      if (res && res.ok) {
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: act };
        showBanner(local.action); tick(); refresh();
      } else { setApToggle(tg, nowEnabled); setStatus("toggle failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      tg.disabled = false;
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: act };
      showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }
  function changeApPass(ap, w) {
    if (local) { setStatus("confirm or undo the current change first"); return; }
    var key = w.querySelector(".ap-key").value;
    var name = w.querySelector(".ap-ssid").value.replace(/^\s+|\s+$/g, "") || ap.ssid || "AP";
    if (!key) { setStatus("enter a new password first"); w.querySelector(".ap-key").focus(); return; }
    if (key.length < 8 || key.length > 63) { setStatus("password must be 8–63 characters"); return; }
    var btn = w.querySelector(".ap-pass"); btn.disabled = true; btn.textContent = "Saving…";
    setStatus("changing Wi-Fi password…");
    api("wifi_ap_set", "POST", { section: ap.section, key: key }).then(function (res) {
      btn.disabled = false; btn.textContent = "Change password";
      if (res && res.ok) {
        w.querySelector(".ap-key").value = "";
        window.__NW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000, action: "Wi-Fi password → " + name };
        showBanner(local.action); tick(); refresh();
      } else { setStatus("password change failed: " + ((res && res.error) || "unknown")); }
    }).catch(function () {
      btn.disabled = false; btn.textContent = "Change password";
      window.__NW_TIMEOUT = window.__NW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__NW_TIMEOUT * 1000, action: "Wi-Fi password → " + name };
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
    var v6btn = $("btn-ipv6"); if (v6btn) v6btn.addEventListener("click", ipv6Flip);
    var onClick = function (id, fn) { var e = $(id); if (e) e.addEventListener("click", fn); };
    onClick("t-onion", onionFlip);
    onClick("t-wifi", openWifiMenu);
    onClick("t-lte", function () { connectUplink("lte"); });
    onClick("t-tether", function () { connectUplink("tether"); });
    var apb = $("btn-aps"); if (apb) apb.addEventListener("click", loadAps);
    loadAps();
    var lo = $("btn-logout"); if (lo) lo.addEventListener("click", doLogout);
    var cp = $("btn-passwd"); if (cp) cp.addEventListener("click", openPwModal);
    var pwf = $("pwform"); if (pwf) pwf.addEventListener("submit", submitPwChange);
    var pwc = $("pw-cancel"); if (pwc) pwc.addEventListener("click", closePwModal);
    var ub = $("btn-users"); if (ub) ub.addEventListener("click", openUsersModal);
    var uc = $("users-close"); if (uc) uc.addEventListener("click", closeUsersModal);
    var vi = $("btn-vpn-import"); if (vi) vi.addEventListener("click", toggleVpnImport);
    var vcan = $("vpn-import-cancel"); if (vcan) vcan.addEventListener("click", hideVpnImport);
    var vform = $("vpn-import-form"); if (vform) vform.addEventListener("submit", submitVpnImport);
    var vfile = $("vpn-file"); if (vfile) vfile.addEventListener("change", vpnFilePicked);
    if (curIsAdmin) loadVpn();
    $("joinform").addEventListener("submit", submitJoin);
    $("join-cancel").addEventListener("click", function () { $("joinform").classList.add("hidden"); });

    refresh();
    setInterval(refresh, POLL_MS);
    setInterval(tick, 1000);
  }

  /* ---- auth (admin setup / login / register / change pw / users) ---- */
  function authPost(action, body) {
    return fetch(API + "?action=" + encodeURIComponent(action), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      cache: "no-store",
      body: new URLSearchParams(body || {}).toString()
    }).then(function (r) {
      return r.json().then(function (j) { return { status: r.status, body: j || {} }; },
                           function () { return { status: r.status, body: {} }; });
    });
  }
  function onAuthLost() {
    if (authLost) return;
    authLost = true;              // session expired/revoked -> reload to the login screen
    try { location.reload(); } catch (e) {}
  }
  function showGate(which, st) {
    st = st || {};
    var g = $("authgate"); if (g) g.classList.remove("hidden");
    var ap = $("app"); if (ap) ap.classList.add("hidden");
    var forms = { setup: "auth-setup-form", login: "auth-login-form", register: "auth-register-form" };
    for (var k in forms) { var el = $(forms[k]); if (el) el.classList.toggle("hidden", k !== which); }
    var focusId = which === "setup" ? "auth-setup-pw" : which === "register" ? "auth-register-pw" : "auth-login-user";
    var f = $(focusId); if (f) f.focus();
  }
  function enterApp(res) {
    curUser = (res && res.body && res.body.user) || curUser;
    curIsAdmin = !!(res && res.body && res.body.is_admin);
    showApp();
  }
  function showApp() {
    var g = $("authgate"); if (g) g.classList.add("hidden");
    var ap = $("app"); if (ap) ap.classList.remove("hidden");
    var ub = $("btn-users"); if (ub) ub.classList.toggle("hidden", !curIsAdmin);
    var vb = $("vpnblock"); if (vb) vb.classList.toggle("hidden", !curIsAdmin);
    if (!appStarted) { appStarted = true; init(); }
  }
  function startRegister(name) {
    regName = name;
    var n = $("auth-register-name"); if (n) n.textContent = "'" + name + "'";
    $("auth-register-pw").value = ""; $("auth-register-pw2").value = ""; $("auth-register-err").textContent = "";
    showGate("register");
  }
  function wireAuthForms() {
    // first run: create the admin account
    var sf = $("auth-setup-form");
    if (sf) sf.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var p1 = $("auth-setup-pw").value, p2 = $("auth-setup-pw2").value, err = $("auth-setup-err"); err.textContent = "";
      if (p1.length < 8) { err.textContent = "password must be at least 8 characters"; return; }
      if (p1 !== p2) { err.textContent = "passwords do not match"; return; }
      var btn = sf.querySelector("button[type=submit]"); btn.disabled = true;
      authPost("auth_setup_admin", { password: p1 }).then(function (res) {
        btn.disabled = false;
        if (res.status === 200 && res.body.ok) { $("auth-setup-pw").value = ""; $("auth-setup-pw2").value = ""; enterApp(res); }
        else { err.textContent = res.body.error || "could not set password"; }
      }).catch(function () { btn.disabled = false; err.textContent = "could not set password"; });
    });
    // login (an unknown username -> switch to the register screen)
    var lf = $("auth-login-form");
    if (lf) lf.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var un = $("auth-login-user").value.replace(/^\s+|\s+$/g, "").toLowerCase();
      var pw = $("auth-login-pw").value, err = $("auth-login-err"); err.textContent = "";
      if (!un) { err.textContent = "enter a username"; return; }
      if (!pw) { err.textContent = "enter a password"; return; }
      var btn = lf.querySelector("button[type=submit]"); btn.disabled = true;
      authPost("auth_login", { user: un, password: pw }).then(function (res) {
        btn.disabled = false;
        if (res.status === 200 && res.body.ok) { $("auth-login-pw").value = ""; enterApp(res); }
        else if (res.body && res.body.register) { startRegister(un); }
        else { err.textContent = res.body.error || "login failed"; }
      }).catch(function () { btn.disabled = false; err.textContent = "login failed"; });
    });
    // register (self-service new account)
    var rf = $("auth-register-form");
    if (rf) rf.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var p1 = $("auth-register-pw").value, p2 = $("auth-register-pw2").value, err = $("auth-register-err"); err.textContent = "";
      if (p1.length < 8) { err.textContent = "password must be at least 8 characters"; return; }
      if (p1 !== p2) { err.textContent = "passwords do not match"; return; }
      var btn = rf.querySelector("button[type=submit]"); btn.disabled = true;
      authPost("auth_register", { user: regName, password: p1 }).then(function (res) {
        btn.disabled = false;
        if (res.status === 200 && res.body.ok) { $("auth-register-pw").value = ""; $("auth-register-pw2").value = ""; enterApp(res); }
        else { err.textContent = res.body.error || "could not create account"; }
      }).catch(function () { btn.disabled = false; err.textContent = "could not create account"; });
    });
    var rb = $("auth-register-back");
    if (rb) rb.addEventListener("click", function () { showGate("login"); });
  }
  function doLogout() {
    authPost("auth_logout", {}).then(function (res) {
      if (res.status === 200) location.reload();
      else setStatus("logout failed — try again");
    }).catch(function () { setStatus("logout failed — check connection"); });
  }
  function openPwModal() {
    $("pw-old").value = ""; $("pw-new").value = ""; $("pw-new2").value = ""; $("pw-err").textContent = "";
    $("pwmodal").classList.remove("hidden"); $("pw-old").focus();
  }
  function closePwModal() { $("pwmodal").classList.add("hidden"); }
  function submitPwChange(ev) {
    ev.preventDefault();
    var oldp = $("pw-old").value, n1 = $("pw-new").value, n2 = $("pw-new2").value, err = $("pw-err"); err.textContent = "";
    if (!oldp) { err.textContent = "enter your current password"; return; }
    if (n1.length < 8) { err.textContent = "new password must be at least 8 characters"; return; }
    if (n1 !== n2) { err.textContent = "new passwords do not match"; return; }
    var btn = $("pwform").querySelector('button[type="submit"]'); btn.disabled = true;
    authPost("auth_passwd", { old: oldp, password: n1 }).then(function (res) {
      btn.disabled = false;
      if (res.status === 200 && res.body.ok) { closePwModal(); setStatus("password changed"); }
      else { err.textContent = res.body.error || "could not change password"; }
    }).catch(function () { btn.disabled = false; err.textContent = "could not change password"; });
  }
  /* ---- users (admin only) ---- */
  function openUsersModal() {
    $("users-err").textContent = ""; $("users-list").textContent = "loading…";
    $("usersmodal").classList.remove("hidden");
    loadUsers();
  }
  function closeUsersModal() { $("usersmodal").classList.add("hidden"); }
  function loadUsers() {
    api("auth_users").then(function (r) {
      var box = $("users-list"); box.innerHTML = "";
      var list = (r && r.users) || [];
      if (!list.length) { box.textContent = "no accounts"; return; }
      list.forEach(function (u) {
        var row = document.createElement("div"); row.className = "user-row";
        var name = document.createElement("span"); name.className = "user-name";
        name.textContent = u.name + (u.admin ? " (admin)" : "");
        row.appendChild(name);
        if (!u.admin) {
          var b = document.createElement("button"); b.className = "btn small ghost"; b.textContent = "Reset";
          b.addEventListener("click", function () { resetUser(u.name, b); });
          row.appendChild(b);
        }
        box.appendChild(row);
      });
    }).catch(function () { $("users-list").textContent = "could not load accounts"; });
  }
  function resetUser(name, btn) {
    if (!window.confirm("Reset account '" + name + "'? They set a new password next time they log in with that name.")) return;
    btn.disabled = true; $("users-err").textContent = "";
    authPost("auth_user_reset", { user: name }).then(function (res) {
      btn.disabled = false;
      if (res.status === 200 && res.body.ok) { loadUsers(); }
      else { $("users-err").textContent = res.body.error || "reset failed"; }
    }).catch(function () { btn.disabled = false; $("users-err").textContent = "reset failed"; });
  }
  /* ---- VPN WireGuard profiles (admin) ---- */
  function loadVpn() {
    var box = $("vpn-list"); if (!box) return;
    api("vpn_profiles").then(function (r) {
      var list = (r && r.profiles) || [];
      box.innerHTML = "";
      if (!list.length) { box.innerHTML = '<div class="muted small">No profiles yet — import a WireGuard .conf.</div>'; return; }
      list.forEach(function (p) {
        var row = document.createElement("div"); row.className = "vpn-row" + (p.active ? " active" : "");
        var meta = document.createElement("div"); meta.className = "vpn-meta";
        var nm = document.createElement("div"); nm.className = "vpn-name"; nm.textContent = p.name;
        if (p.active) { var bd = document.createElement("span"); bd.className = "badge ok"; bd.textContent = "active"; nm.appendChild(document.createTextNode(" ")); nm.appendChild(bd); }
        var ep = document.createElement("div"); ep.className = "vpn-ep muted small mono"; ep.textContent = p.endpoint || "";
        meta.appendChild(nm); meta.appendChild(ep);
        var acts = document.createElement("div"); acts.className = "vpn-acts";
        var con = document.createElement("button"); con.className = "btn small ok"; con.textContent = p.active ? "Reconnect" : "Connect";
        con.addEventListener("click", function () { connectVpn(p.name, con); });
        var del = document.createElement("button"); del.className = "btn small ghost"; del.textContent = "Delete";
        del.addEventListener("click", function () { deleteVpn(p.name, del); });
        acts.appendChild(con); acts.appendChild(del);
        row.appendChild(meta); row.appendChild(acts);
        box.appendChild(row);
      });
    }).catch(function () { box.innerHTML = '<div class="muted small">could not load VPN profiles</div>'; });
  }
  function toggleVpnImport() {
    var f = $("vpn-import-form"); if (!f) return;
    f.classList.toggle("hidden");
    if (!f.classList.contains("hidden")) { $("vpn-err").textContent = ""; $("vpn-name").focus(); }
  }
  function hideVpnImport() { var f = $("vpn-import-form"); if (f) f.classList.add("hidden"); }
  function submitVpnImport(ev) {
    ev.preventDefault();
    var name = $("vpn-name").value.replace(/^\s+|\s+$/g, "");
    var conf = $("vpn-conf").value;
    var err = $("vpn-err"); err.textContent = "";
    if (!name) { err.textContent = "enter a profile name"; return; }
    if (!conf.replace(/\s/g, "")) { err.textContent = "paste a WireGuard config"; return; }
    var btn = $("vpn-import-form").querySelector('button[type="submit"]'); btn.disabled = true;
    api("vpn_import", "POST", { name: name, conf: conf }).then(function (res) {
      btn.disabled = false;
      if (res && res.ok) { $("vpn-name").value = ""; $("vpn-conf").value = ""; hideVpnImport(); loadVpn(); setStatus("VPN profile imported: " + name); }
      else { err.textContent = (res && res.error) || "import failed"; }
    }).catch(function (e) { btn.disabled = false; if (!(e && e.authLost)) err.textContent = "import failed"; });
  }
  function connectVpn(name, btn) {
    if (local) { setStatus("confirm or undo the current change first"); return; }
    btn.disabled = true; var old = btn.textContent; btn.textContent = "Connecting…";
    setStatus("applying VPN profile “" + name + "”…");
    api("vpn_apply", "POST", { name: name }).then(function (res) {
      btn.disabled = false; btn.textContent = old;
      setStatus((res && res.ok) ? ("VPN connected: " + name) : ("VPN: " + ((res && res.error) || "apply failed")));
      loadVpn(); refresh();
    }).catch(function (e) { btn.disabled = false; btn.textContent = old; if (!(e && e.authLost)) { setStatus("VPN apply failed"); loadVpn(); refresh(); } });
  }
  function deleteVpn(name, btn) {
    if (!window.confirm("Delete VPN profile '" + name + "'?")) return;
    btn.disabled = true;
    api("vpn_delete", "POST", { name: name }).then(function (res) {
      btn.disabled = false;
      if (res && res.ok) loadVpn(); else setStatus("VPN delete: " + ((res && res.error) || "failed"));
    }).catch(function (e) { btn.disabled = false; if (!(e && e.authLost)) setStatus("VPN delete failed"); });
  }
  function vpnFilePicked(ev) {
    var f = ev.target.files && ev.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      $("vpn-conf").value = rd.result || "";
      if (!$("vpn-name").value) $("vpn-name").value = f.name.replace(/\.conf$/i, "").replace(/[^A-Za-z0-9._-]/g, "-").toLowerCase().slice(0, 32);
    };
    rd.readAsText(f);
  }
  function updateInsecureNote(secure) {
    var n = $("auth-insecure"); if (!n) return;
    var insecure = (secure === false) && (location.protocol === "http:");
    n.classList.toggle("hidden", !insecure);
    if (insecure) {
      var a = $("auth-https-link");
      if (a) a.href = "https://" + location.hostname + ":8443" + location.pathname + location.search;
    }
  }
  function bootAuth() {
    wireAuthForms();
    var tries = 0;
    (function probe() {
      fetch(API + "?action=auth_status", { cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (s) {
          updateInsecureNote(s && s.secure);
          if (s && s.authed) { curUser = s.user; curIsAdmin = !!s.is_admin; showApp(); }
          else showGate(s && s.admin_exists ? "login" : "setup", s || {});
        })
        .catch(function () {
          if (++tries < 4) setTimeout(probe, 1200);
          else showGate("login", {});   // last resort after repeated failures
        });
    })();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAuth);
  else bootAuth();
})();
