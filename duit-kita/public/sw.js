// Caches the app itself so it opens without a connection. Financial data from /api is never stored here.
const CACHE = 'duit-kita-shell-1';
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(async c => {
  const html = await (await fetch('/', { cache: 'reload' })).text(); const files = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(m => m[1]);
  await c.put('/', new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })); await c.addAll(files);
}).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api')) return;
  if (e.request.mode === 'navigate') { e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then(x => x.put('/', c))); } return r; }).catch(() => caches.match('/'))); return; }
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok && u.pathname.startsWith('/assets/')) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then(x => x.put(e.request, c))); } return r; })));
});
self.addEventListener('push', e => { let d = { title: 'Duit Kita', body: 'Open the app to see the details.' }; try { d = e.data.json(); } catch {} e.waitUntil(self.registration.showNotification(d.title, { body: d.body, icon: '/icon-192.png', badge: '/icon-192.png', tag: 'duit-kita-daily' })); });
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(self.clients.matchAll({ type: 'window' }).then(w => w[0] ? w[0].focus() : self.clients.openWindow('/'))); });
