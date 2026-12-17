/* nomadwrt panel — service worker.
 *
 * Goal: installable + offline-capable, but NEVER stale. So:
 *   - the app shell (HTML/CSS/JS/icons) is served NETWORK-FIRST — a freshly
 *     deployed panel shows immediately; the cache is only a fallback when the
 *     router is unreachable (offline). (Cache-first would pin an old UI until a
 *     version bump, which is exactly the stale-shell trap we avoid here.)
 *   - every cgi-bin API request is network-only (no cache, no stale fallback),
 *     so live status / IP / Wi-Fi data always comes straight from the router.
 *
 * The shell is still precached on install for offline use; bump CACHE_VERSION
 * when shipping a new panel so the activate handler drops older caches.
 */
"use strict";

const CACHE_VERSION = "nomadwrt-v2";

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

  // App shell: NETWORK-FIRST so a freshly deployed panel shows at once; the cache
  // is only a fallback when the router is unreachable (offline).
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === "navigate") return caches.match("./index.html");
          return Response.error();
        })
      )
  );
});
