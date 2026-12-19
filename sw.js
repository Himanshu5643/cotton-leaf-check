/* Service worker: lets the app open without internet and serves the downloaded "offline pack".
   - app shell (page, scripts, styles, icons): network first, falls back to the saved copy
   - offline pack (on-phone model + ONNX Runtime files): cache first, saved by the "Download for offline use" button
   - /predict, /detect and location lookups are never cached
   All paths are relative to where this file is served, so it works at the site root or inside a folder. */
const SHELL = "cotton-shell-v4";
const OFFLINE = "cotton-offline-v1";
const BASE = new URL(self.registration.scope).pathname;           // "/" or "/some/folder/"
const SHELL_URLS = ["", "static/style.css", "static/config.js", "static/i18n.js", "static/detect.js", "static/geo.js", "static/app.js",
  "manifest.webmanifest", "static/icons/icon-192.png", "static/icons/icon-512.png"].map((u) => BASE + u);

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => Promise.all(SHELL_URLS.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("cotton-shell-") && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function isOfflinePack(url) {
  return url.pathname.startsWith(BASE + "static/model/") || url.pathname.startsWith(BASE + "static/vendor/") || url.hostname === "cdn.jsdelivr.net";
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname === BASE + "predict" || url.pathname === BASE + "detect" || url.pathname === BASE + "model-status") return;

  if (isOfflinePack(url)) {
    e.respondWith(caches.open(OFFLINE).then((c) => c.match(req.url)).then((hit) => hit || fetch(req)));
    return;
  }
  if (url.origin !== location.origin) return;          // maps, weather etc. go straight to the network

  const key = (req.mode === "navigate") ? BASE : req;
  e.respondWith(fetch(req).then((res) => {
    if (res.ok && (req.mode === "navigate" || url.pathname.startsWith(BASE + "static/") || url.pathname === BASE + "manifest.webmanifest")) {
      const copy = res.clone(); caches.open(SHELL).then((c) => c.put(key, copy));
    }
    return res;
  }).catch(() => caches.match(key, { ignoreSearch: true }).then((hit) => hit || new Response("Offline", { status: 503 }))));
});
