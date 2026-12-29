const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

function loadWorker(fetchImpl, cacheEntries) {
  const listeners = {};
  let timeout;
  const cache = {
    match: async (request) => cacheEntries[typeof request === 'string' ? request : request.url] || null,
    put: async () => {},
    addAll: async () => {}
  };
  const context = {
    self: { location: { origin: 'https://example.test' }, addEventListener: (name, fn) => { listeners[name] = fn; } },
    caches: { open: async () => cache, keys: async () => [] },
    fetch: fetchImpl,
    URL,
    AbortController,
    Response: { error: () => ({ failed: true }) },
    setTimeout: (fn) => { timeout = fn; return 1; },
    clearTimeout: () => {}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../sw.js'), 'utf8'), context);
  return { listeners, abortTimeout: () => timeout() };
}

test('cached page opens when the network stalls', async () => {
  const cached = { cached: true };
  const worker = loadWorker((request, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('timeout')));
  }), { 'index.html': cached });
  let result;
  worker.listeners.fetch({ request: { url: 'https://example.test/', method: 'GET', mode: 'navigate' }, respondWith: (promise) => { result = promise; }, waitUntil: () => {} });
  assert.equal(await result, cached); // no timeout needed: the cached copy answers first
});

test('missing asset fails instead of returning HTML', async () => {
  const worker = loadWorker(async () => { throw new Error('offline'); }, { 'index.html': { cached: true } });
  let result;
  worker.listeners.fetch({ request: { url: 'https://example.test/app.js', method: 'GET', mode: 'no-cors' }, respondWith: (promise) => { result = promise; }, waitUntil: () => {} });
  assert.equal((await result).failed, true);
});


test('cached file answers without waiting for the network', async () => {
  const cached = { cached: true };
  let networkCalled = false;
  const worker = loadWorker(() => { networkCalled = true; return new Promise(() => {}); }, { 'https://example.test/app.js?v=37': cached });
  let result, background;
  worker.listeners.fetch({ request: { url: 'https://example.test/app.js?v=37', method: 'GET', mode: 'no-cors' }, respondWith: (p) => { result = p; }, waitUntil: (p) => { background = p; } });
  assert.equal(await result, cached); // resolves although the network never answers
  assert.equal(networkCalled, true);  // copy is refreshed in the background
  assert.ok(background);
});

test('file list follows the version in index.html', () => {
  const sw = fs.readFileSync(require.resolve('../sw.js'), 'utf8');
  const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  const v = sw.match(/const V = '(\d+)'/)[1];
  for (const f of ['app.css', 'app.js', 'config.js', 'manifest.webmanifest']) assert.ok(html.includes(f + '?v=' + v), f + ' ?v=' + v + ' missing in index.html');
});

test('reset link opens its own page, and only old Entregas caches are deleted', async () => {
  const page = { page: 'reset' };
  const worker = loadWorker(() => new Promise(() => {}), { 'https://example.test/redefinir-senha.html': page, 'index.html': { page: 'app' } });
  let result;
  worker.listeners.fetch({ request: { url: 'https://example.test/redefinir-senha.html', method: 'GET', mode: 'navigate' }, respondWith: (p) => { result = p; }, waitUntil: () => {} });
  assert.equal(await result, page);
  const sw = fs.readFileSync(require.resolve('../sw.js'), 'utf8');
  for (const f of ['redefinir-senha.html', 'privacidade.html', 'termos.html']) assert.ok(sw.includes("'" + f + "'"), f + ' not saved at install');
  assert.match(sw, /startsWith\('talento-entregas-'\)/);
});
