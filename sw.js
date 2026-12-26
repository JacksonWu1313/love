const CACHE_NAME = 'yb-love-v42-multi-live-nocache-js';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './upload.html',
  './manifest.json',
  './js/native_bridge.js?v=42',
  './js/fast_uploader.js?v=42',
  './images/icon.svg',
  './images/icon-192.png',
  './images/icon-512.png',
  './images/uploads/slot_1793090427258_811.jpeg?v=4'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);

  // Bypass GitHub API & Cloudflare binary upload endpoints
  if (url.pathname.startsWith('/__gh__/') || url.pathname === '/__upload_blob__' || url.hostname === 'api.github.com') {
    return;
  }

  // HTTP Range requests & native <video> streaming bypass SW directly
  if (e.request.headers.get('range') || e.request.destination === 'video') {
    return;
  }

  // Track 1 high-priority live prewarm (200 OK full-file fetch)
  if (e.request.headers.get('x-live-prewarm') === '1') {
    e.respondWith(
      caches.open(CACHE_NAME).then((cache) => {
        return cache.match(e.request.url).then((cached) => {
          if (cached && cached.status === 200) return cached;
          return fetch(e.request).then((networkResp) => {
            if (networkResp && networkResp.status === 200) {
              cache.put(e.request.url, networkResp.clone());
            }
            return networkResp;
          });
        });
      })
    );
    return;
  }

  if (url.pathname.match(/\.(mov|mp4|webm|m4v)$/i)) {
    return;
  }

  // Cache-First for pure static assets
  const isStaticAsset = url.pathname.match(/\.(jpg|jpeg|png|svg|webp|gif|mp3|woff2|ttf|js|css)$/i) ||
                        url.pathname.includes('/images/') ||
                        url.pathname.includes('/audio/') ||
                        url.hostname.includes('npmmirror.com') ||
                        url.hostname.includes('tailwindcss.com') ||
                        url.hostname.includes('jsdelivr.net') ||
                        url.hostname.includes('statically.io');

  if (isStaticAsset) {
    e.respondWith(
      caches.match(e.request).then((cached) => {
        if (cached) return cached;
        return fetch(e.request).then((networkResp) => {
          if (networkResp && networkResp.status === 200) {
            const clone = networkResp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
          }
          return networkResp;
        }).catch(() => null);
      })
    );
    return;
  }

  // Normalized Network-First for /data/*.json so ?t= polls don't bloat SW cache
  if (url.pathname.includes('/data/') && url.pathname.endsWith('.json')) {
    const cleanJsonKey = url.origin + url.pathname;
    e.respondWith(
      fetch(e.request).then((networkResp) => {
        if (networkResp && networkResp.status === 200) {
          const clone = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cleanJsonKey, clone));
        }
        return networkResp;
      }).catch(() => caches.match(cleanJsonKey))
    );
    return;
  }

  // Network-First for HTML & other data
  e.respondWith(
    fetch(e.request).then((networkResp) => {
      if (networkResp && networkResp.status === 200) {
        const clone = networkResp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
      }
      return networkResp;
    }).catch(() => caches.match(e.request))
  );
});
