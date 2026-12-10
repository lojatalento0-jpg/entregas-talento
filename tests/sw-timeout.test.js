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
  worker.listeners.fetch({ request: { url: 'https://example.test/', method: 'GET', mode: 'navigate' }, respondWith: (promise) => { result = promise; } });
  worker.abortTimeout();
  assert.equal(await result, cached);
});

test('missing asset fails instead of returning HTML', async () => {
  const worker = loadWorker(async () => { throw new Error('offline'); }, { 'index.html': { cached: true } });
  let result;
  worker.listeners.fetch({ request: { url: 'https://example.test/app.js', method: 'GET', mode: 'no-cors' }, respondWith: (promise) => { result = promise; } });
  assert.equal((await result).failed, true);
});

