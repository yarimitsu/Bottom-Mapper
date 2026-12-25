// sw.js - keeps the app itself available with no signal. Map data is not here;
// pack.js saves it.
//
// Change VERSION with every edit to a file listed below, or tablets keep the old copy.
const VERSION = '2';
const PREFIX = 'bottom-mapper-';
const CACHE = PREFIX + VERSION;
const FILES = ['./', 'index.html', 'style.css', 'nav.js', 'pack.js', 'layers.js', 'app.js', 'manifest.json',
  'data/soundings.js', 'data/offshore.js', 'icon-192.png', 'icon-512.png', 'vendor/leaflet.js', 'vendor/leaflet.css',
  'vendor/fonts/Inter.woff2', 'vendor/fonts/SourceSerif4.woff2'];

self.addEventListener('install', (e) => {
  // 'reload' skips the HTTP cache, which could otherwise mix old and new files
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  // Only our own old versions. Other apps on this site share the same cache storage.
  const old = (k) => k.startsWith(PREFIX) && k !== CACHE;
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter(old).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).pathname.includes('/map/')) return;
  e.respondWith(caches.open(CACHE)
    .then((c) => c.match(e.request, { ignoreSearch: true }))
    .then((r) => r || fetch(e.request)));
});
