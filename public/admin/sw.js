// Service worker del panel de Macaí (app instalable "Macaí Admin").
// - Archivos del panel (HTML, JS, CSS, íconos, logo): siempre se piden a la red para tener la última versión;
//   se guarda una copia y, sin conexión, se usa esa copia.
// - Sin conexión y sin copia: aviso "Sin conexión".
// - La API (/api/…) y las fotos subidas (/uploads/…) nunca se guardan aquí: son pedidos y datos en vivo.
const CACHE = 'macai-admin-v2';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/admin/', '/admin/icons/icon-192.png'])).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

const OFFLINE = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sin conexión · Macaí Admin</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#fff4e8;color:#12304a;font-family:system-ui,sans-serif;text-align:center;padding:1.5rem">
<div><img src="/admin/icons/icon-192.png" width="96" height="96" alt="" style="border-radius:22px"><h1 style="font-size:1.3rem">Sin conexión</h1>
<p>Revisa tu internet para ver los pedidos.</p><button onclick="location.reload()" style="font:inherit;font-weight:700;padding:.7rem 1.4rem;border:0;border-radius:999px;background:#ff914d;color:#fff">Reintentar</button></div></body></html>`;

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // fuentes de Google: el navegador
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = req.mode === 'navigate' ? '/admin/' : req;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(key, res.clone());
      return res;
    } catch {
      const hit = await cache.match(key);
      if (hit) return hit;
      if (req.mode === 'navigate') return new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      return Response.error();
    }
  })());
});

// Notificaciones push: pedidos nuevos (y avisos de inventario) aunque la app esté cerrada
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Macaí Admin', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: '/admin/icons/icon-192.png',
    badge: '/admin/icons/icon-192.png',
    vibrate: [200, 100, 200],
    data: { url: d.url || '/admin/' },
  }));
});

// Al tocar la notificación: abre el panel (o enfoca el que ya está abierto) en los pedidos
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/admin/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).pathname.startsWith('/admin'));
    if (win) {
      await win.focus();
      if ('navigate' in win) await win.navigate(url).catch(() => {});
      return;
    }
    await self.clients.openWindow(url);
  })());
});
