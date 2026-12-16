/* nomadwrt panel — service worker.
 *
 * Goal: make the panel installable and open instantly / offline, WITHOUT ever
 * showing stale router data. So:
 *   - the static app shell (HTML/CSS/JS/icons/manifest) is precached, and
 *   - every cgi-bin API request is network-only (no cache, no stale fallback),
 *     so live status / IP / Wi-Fi data always comes straight from the router.
 *
 * Bump CACHE_VERSION whenever any shell asset changes (install-panel.sh ships a
 * new panel) — the activate handler then drops every older cache.
 */
"use strict";

const CACHE_VERSION = "nomadwrt-v1";

// App shell — relative to this script's scope (the panel root).
const SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-192.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;

  // Only GETs are cacheable. Every panel action (uplink/confirm/rollback/…) is a
  // POST — leave those entirely to the network.
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Let anything cross-origin go straight to the network, untouched.
  if (url.origin !== self.location.origin) return;

  // Live router data must NEVER be served stale: network-only, no fallback.
  // If the router is unreachable this rejects, and the panel shows its own
  // "no response from router" state — which is the honest answer.
  if (url.pathname.indexOf("/cgi-bin/") !== -1) {
    event.respondWith(fetch(req));
    return;
  }

  // App shell: cache-first for instant / offline load, falling back to network
  // (and, for navigations, to the cached index as a last resort).
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          // Opportunistically cache same-origin shell assets fetched at runtime.
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          if (req.mode === "navigate") return caches.match("./index.html");
          return Response.error();
        });
    })
  );
});
