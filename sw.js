// Service Worker: hält die App samt DWG-Leser für die Offline-Nutzung vor.
const CACHE = 'dwg2pdf-v2';
const FILES = [
  './', 'index.html', 'app.js', 'core.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
  'lib/jspdf.umd.min.js', 'lib/dist/libredwg-web.js', 'lib/wasm/libredwg-web.js', 'lib/wasm/libredwg-web.wasm',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) {
    // Schriften von Google: aus dem Netz, bei Erfolg zwischenspeichern
    e.respondWith(caches.open(CACHE).then(c => c.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }))));
    return;
  }
  // Bibliotheken und Symbole ändern sich nicht: direkt aus dem Speicher
  if (/\/(lib|icons)\//.test(url.pathname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
    return;
  }
  // Eigene Dateien: zuerst Netz (damit Updates ankommen), offline aus dem Speicher
  e.respondWith(fetch(req).then(r => { if (r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)); } return r; })
    .catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match('index.html'))));
});
