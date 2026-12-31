/* Guarda o app no celular para abrir sem sinal. Dados da loja (Supabase) nunca são cacheados aqui. */
const V = '50';
const VERSAO = 'talento-entregas-v' + V;
// Same URLs index.html asks for (keep ?v= in step with index.html): an exact hit answers without the network.
const ARQUIVOS = ['./', 'index.html', 'padrao.css?v=' + V, 'app.css?v=' + V, 'app.js?v=' + V, 'config.js?v=' + V, 'manifest.webmanifest?v=' + V, 'logo.png', 'marca.png', 'redefinir-senha.html', 'privacidade.html', 'termos.html'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSAO).then((c) => c.addAll(ARQUIVOS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('talento-entregas-') && k !== VERSAO).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSAO);
    const rede = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch(e.request, { cache: 'no-cache', signal: controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const copy = response.clone();
        cache.put(e.request, copy).catch(() => {});
        return response;
      } finally {
        clearTimeout(timer);
      }
    })();
    // Open at once from the phone's copy; refresh that copy in the background (weak signal on the road).
    const guardado = await cache.match(e.request) || (e.request.mode === 'navigate' ? await cache.match(e.request, { ignoreSearch: true }) || await cache.match('index.html') : null);
    if (guardado) { e.waitUntil(rede.catch(() => {})); return guardado; }
    try { return await rede; } catch { return await cache.match(e.request, { ignoreSearch: true }) || Response.error(); }
  })());
});
