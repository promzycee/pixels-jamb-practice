"use strict";
/* Offline-first: precache shell + full data on first load, then cache-first.
   Bump CACHE on every release so installed apps pick up the update the
   next time they open online (old caches are deleted on activate). */
const CACHE = "pixels-jamb-v1.2.1";
const ASSETS = [
  ".", "index.html", "app.js", "style.css", "data.json.gz",
  "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png",
  "icons/maskable-512.png", "icons/apple-touch-icon.png"
];
self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(CACHE)
      /* cache:"reload" so an update never precaches a stale HTTP-cached
         shell; if any asset fails the old version keeps running. */
      .then(c => c.addAll(ASSETS.map(u => new Request(u, {cache: "reload"}))))
      .catch(() => caches.open(CACHE).then(c => c.addAll(ASSETS)))
      .then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE)
      .map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  if (e.request.mode === "navigate") {
    /* Page loads try the network first so a published update is seen
       promptly; offline, the precached shell serves as before. */
    e.respondWith(
      fetch(e.request).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put("index.html", copy));
        }
        return res;
      }).catch(() => caches.match("index.html", {ignoreSearch: true}))
    );
    return;
  }
  /* Assets (incl. the 1.3 MB data file) are cache-first: no repeat
     downloads, fully offline after first load. */
  e.respondWith(
    caches.match(e.request, {ignoreSearch: true})
      .then(hit => hit || fetch(e.request).then(res => {
        if (res.ok && new URL(e.request.url).origin === location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      }))
  );
});
