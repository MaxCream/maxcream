const CACHE = 'maxcream-app-v5';
const CORE = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', '../logo.jpg', '../v1.jpg', '../v2.jpg', '../v3.jpg', '../v4.jpg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || r.headers.has('range') || r.url.endsWith('.mp4') || new URL(r.url).origin !== location.origin || r.url.includes('/api/')) return;
  e.respondWith(fetch(r).then(res => { if (res.ok && new URL(r.url).origin === location.origin) { const c = res.clone(); caches.open(CACHE).then(x => x.put(r, c)); } return res; }).catch(() => caches.match(r).then(m => m || caches.match('./index.html'))));
});
/* Пуши с сервера: появятся, когда подключим сервер рассылок */
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Katana · Rucola · Max Cream', { body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', data: { url: d.url || './#home' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './#home';
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(ws => { for (const w of ws) { if ('focus' in w) { w.navigate(url); return w.focus(); } } return self.clients.openWindow(url); }));
});
