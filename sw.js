/* Guarda o app no celular para abrir sem sinal. Dados da loja (Supabase) nunca são cacheados aqui. */
const VERSAO = 'talento-entregas-v24';
const ARQUIVOS = ['./', 'index.html', 'app.css', 'app.js', 'config.js', 'manifest.webmanifest', 'logo.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSAO).then((c) => c.addAll(ARQUIVOS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSAO).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(e.request, { cache: 'no-cache', signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const copy = response.clone();
      caches.open(VERSAO).then((cache) => cache.put(e.request, copy)).catch(() => {});
      return response;
    } catch {
      const cache = await caches.open(VERSAO);
      return await cache.match(e.request, { ignoreSearch: true }) ||
        (e.request.mode === 'navigate' ? await cache.match('index.html') : null) || Response.error();
    } finally {
      clearTimeout(timer);
    }
  })());
});

