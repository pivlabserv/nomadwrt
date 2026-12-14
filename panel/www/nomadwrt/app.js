/* nomadwrt panel — vanilla JS, no deps. Talks to cgi-bin/nomadwrt-api. */
(function () {
  "use strict";
  var API = "cgi-bin/nomadwrt-api";
  var POLL_MS = 3000;
  var UPMAP = { wifi: "Wi-Fi", eth: "Ethernet", lte: "LTE", none: "none" };

  // local view of a pending risky change (survives brief loss of the panel)
  var local = null;            // { token, deadline(ms), action }
  var lastServerPending = false;

  var $ = function (id) { return document.getElementById(id); };

  function api(action, method, body) {
    var url = API + "?action=" + encodeURIComponent(action);
    var opts = { method: method || "GET", cache: "no-store" };
    if (method === "POST") {
      opts.headers = { "Content-Type": "application/x-www-form-urlencoded" };
      opts.body = body ? new URLSearchParams(body).toString() : "";
    }
    return fetch(url, opts).then(function (r) { return r.json(); });
  }

  function setDot(id, cls) {
    var el = $(id); if (!el) return;
    el.className = "dot" + (cls ? " " + cls : "");
  }

  function fmtAge(s) {
    s = parseInt(s, 10);
    if (isNaN(s) || s < 0) return "";
    if (s < 90) return s + "s ago";
    return Math.round(s / 60) + "m ago";
  }

  /* ---- status rendering ---- */
  function render(st) {
    // uplink
    var up = st.uplink || "none";
    $("val-uplink").textContent = UPMAP[up] || up;
    $("sub-uplink").textContent = st.uplink_dev ? st.uplink_dev : " ";
    setDot("dot-uplink", up === "none" ? "red" : "ok");
    // highlight active big button
    var btns = document.querySelectorAll(".big");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-mode") === up);
    }
    // vpn
    var v = st.vpn || "down";
    $("val-vpn").textContent = v;
    $("sub-vpn").textContent = (v === "up" || v === "stale") ? fmtAge(st.vpn_age) : " ";
    setDot("dot-vpn", v === "up" ? "ok" : (v === "stale" ? "amber" : "red"));
    // cebulka
    var c = st.cebulka || "off";
    $("val-cebulka").textContent = (c === "absent") ? "n/a" : c;
    $("sub-cebulka").textContent = (c === "on") ? (st.cebulka_ready || "") : " ";
    setDot("dot-cebulka", c === "on" ? "ok" : "");
    var ct = $("ceb-toggle");
    if (c === "absent") {
      ct.classList.add("hidden");
    } else {
      ct.classList.remove("hidden");
      ct.classList.toggle("on", c === "on");
      ct.setAttribute("aria-checked", c === "on" ? "true" : "false");
    }

    $("devline").textContent = new Date().toLocaleTimeString();

    // pending / rollback banner
    lastServerPending = !!st.pending;
    if (st.pending) {
      // server is the source of truth: resync the local deadline
      var rem = parseInt(st.pending_remaining, 10);
      if (!isNaN(rem)) {
        local = {
          token: st.pending_token,
          deadline: Date.now() + rem * 1000,
          action: st.pending_action || ""
        };
      }
    } else if (local) {
      // server says no pending change -> it was confirmed or already reverted
      local = null;
      hideBanner();
      setStatus(up === "none" ? "uplink down — reverted to last-good" : "ready");
    }
  }

  function setStatus(txt) { $("status-line").textContent = txt; }

  /* ---- rollback banner + countdown ---- */
  function showBanner(actionLabel) {
    var b = $("banner");
    b.classList.remove("hidden");
    if (actionLabel) {
      $("banner-msg").textContent =
        "Applied: " + actionLabel + ". If you can read this, press “Keep connection”. "
        + "No response = automatic revert.";
    }
  }
  function hideBanner() { $("banner").classList.add("hidden"); }

  function tick() {
    if (!local) return;
    var total = (window.__PW_TIMEOUT || 90) * 1000;
    var remMs = local.deadline - Date.now();
    if (remMs < 0) remMs = 0;
    var secs = Math.ceil(remMs / 1000);
    $("countnum").textContent = secs + "s";
    var pct = Math.max(0, Math.min(100, (remMs / total) * 100));
    $("countfill").style.width = pct + "%";
    showBanner(local.action);
    if (secs <= 0) {
      $("banner-msg").textContent = "No confirmation — reverting to last-good configuration…";
      setStatus("reverting…");
    }
  }

  /* ---- actions ---- */
  function switchUplink(mode, btn) {
    btn.classList.add("busy");
    setStatus("switching to " + (UPMAP[mode] || mode) + "…");
    api("uplink", "POST", { mode: mode }).then(function (res) {
      btn.classList.remove("busy");
      if (res && res.ok) {
        window.__PW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000,
                  action: "uplink → " + (UPMAP[mode] || mode) };
        showBanner(local.action);
        tick();
        refresh();
      } else {
        setStatus("switch failed: " + ((res && res.error) || "unknown"));
      }
    }).catch(function () {
      // the switch may have cut the panel briefly; keep the local countdown
      btn.classList.remove("busy");
      window.__PW_TIMEOUT = window.__PW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__PW_TIMEOUT * 1000,
                action: "uplink → " + (UPMAP[mode] || mode) };
      showBanner(local.action);
      setStatus("no response — waiting (auto-revert armed)");
    });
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

  function toggleCebulka() {
    var ct = $("ceb-toggle");
    if (ct.classList.contains("hidden") || ct.classList.contains("busy")) return;
    var turnOn = !ct.classList.contains("on");
    ct.classList.add("busy");
    setStatus("cebulka → " + (turnOn ? "on" : "off") + "…");
    api("cebulka", "POST", { state: turnOn ? "on" : "off" }).then(function (res) {
      ct.classList.remove("busy");
      if (!res || !res.ok) setStatus("cebulka toggle failed: " + ((res && res.error) || "unknown"));
      refresh();
    }).catch(function () { ct.classList.remove("busy"); setStatus("cebulka toggle failed"); });
  }

  /* ---- wifi scan / join ---- */
  function scan() {
    var btn = $("btn-scan");
    btn.disabled = true; btn.textContent = "Scanning…";
    var list = $("scanlist");
    list.innerHTML = '<li class="muted">Scanning…</li>';
    api("wifi_scan").then(function (res) {
      btn.disabled = false; btn.textContent = "Scan";
      var nets = (res && res.networks) || [];
      if (!nets.length) { list.innerHTML = '<li class="muted">No networks found.</li>'; return; }
      nets.sort(function (a, b) { return parseInt(a.signal, 10) < parseInt(b.signal, 10) ? 1 : -1; });
      list.innerHTML = "";
      nets.forEach(function (n) {
        var li = document.createElement("li");
        li.className = "net";
        var main = document.createElement("div"); main.className = "net-main";
        var s = document.createElement("div"); s.className = "net-ssid"; s.textContent = n.ssid || "(hidden)";
        var e = document.createElement("div"); e.className = "net-enc"; e.textContent = n.enc || "";
        main.appendChild(s); main.appendChild(e);
        var sig = document.createElement("div"); sig.className = "sig"; sig.textContent = (n.signal || "") + " dBm";
        li.appendChild(main); li.appendChild(sig);
        li.addEventListener("click", function () { openJoin(n.ssid); });
        list.appendChild(li);
      });
    }).catch(function () {
      btn.disabled = false; btn.textContent = "Scan";
      list.innerHTML = '<li class="muted">Scan failed.</li>';
    });
  }

  function openJoin(ssid) {
    $("join-ssid").value = ssid || "";
    $("join-key").value = "";
    $("joinform").classList.remove("hidden");
    $("join-key").focus();
  }

  function submitJoin(ev) {
    ev.preventDefault();
    var ssid = $("join-ssid").value;
    var key = $("join-key").value;
    if (!ssid) return;
    setStatus("joining “" + ssid + "”…");
    api("wifi_join", "POST", { ssid: ssid, key: key }).then(function (res) {
      if (res && res.ok) {
        window.__PW_TIMEOUT = res.timeout || 90;
        local = { token: res.token, deadline: Date.now() + (res.timeout || 90) * 1000,
                  action: "Wi-Fi join → " + ssid };
        $("joinform").classList.add("hidden");
        showBanner(local.action); tick(); refresh();
      } else {
        setStatus("join failed: " + ((res && res.error) || "unknown"));
      }
    }).catch(function () {
      window.__PW_TIMEOUT = window.__PW_TIMEOUT || 90;
      local = { token: "local", deadline: Date.now() + window.__PW_TIMEOUT * 1000,
                action: "Wi-Fi join → " + ssid };
      $("joinform").classList.add("hidden");
      showBanner(local.action); setStatus("no response — waiting (auto-revert armed)");
    });
  }

  /* ---- polling ---- */
  function refresh() {
    return api("status").then(function (st) {
      window.__PW_TIMEOUT = st.timeout || window.__PW_TIMEOUT || 90;
      render(st);
      if (!local) setStatus("ready");
    }).catch(function () {
      // panel unreachable (switch in progress?) — keep banner/countdown alive
      if (local) setStatus("no response — waiting (auto-revert armed)");
      else setStatus("no response from router");
    });
  }

  /* ---- wire up ---- */
  function init() {
    var btns = document.querySelectorAll(".big");
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener("click", function () { switchUplink(b.getAttribute("data-mode"), b); });
      })(btns[i]);
    }
    $("btn-scan").addEventListener("click", scan);
    $("btn-keep").addEventListener("click", keep);
    $("btn-undo").addEventListener("click", undo);
    $("ceb-toggle").addEventListener("click", toggleCebulka);
    $("joinform").addEventListener("submit", submitJoin);
    $("join-cancel").addEventListener("click", function () { $("joinform").classList.add("hidden"); });

    refresh();
    setInterval(refresh, POLL_MS);
    setInterval(tick, 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
