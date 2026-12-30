// Κρατάει τα αρχεία του app για γρήγορο άνοιγμα. Πρώτα δίκτυο, ώστε οι αναβαθμίσεις να έρχονται μόνες τους.
const CACHE = 'cue-shell';
const SHELL = ['./', 'app.js', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'fonts/greek.woff2', 'fonts/latin.woff2'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.search) { // επιστροφή από σύνδεση: ποτέ στην cache, γιατί περιέχει κωδικό
    e.respondWith(fetch(e.request).catch(() => caches.match('./')));
    return;
  }
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(() => caches.match(e.request).then(r => r || Response.error())));
});
