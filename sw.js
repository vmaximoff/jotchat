// sw.js — Оффлайн-кэш и автообновление PWA для JotChat
var CACHE_NAME = 'jotchat-pwa-v30';

var STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/chat.css',
  './assets/icons/icon.svg',
  './js/lib/qrcode.js',
  './js/core/utils.js',
  './js/core/crypto.js',
  './js/core/db.js',
  './js/core/protocol.js',
  './js/transport/drivers.js',
  './js/transport/sync-manager.js',
  './js/app.js'
];

self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      // cache: 'reload' заставляет браузер качать свежие файлы с GitHub Pages, минуя HTTP-кэш
      return Promise.all(
        STATIC_ASSETS.map(function(url) {
          return cache.add(new Request(url, { cache: 'reload' }));
        })
      );
    })
  );
});

self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.map(function(key) {
          if (key !== CACHE_NAME) return caches.delete(key);
        })
      );
    }).then(function() {
      return self.clients.claim();
    })
  );
});

// Команда от клиента на немедленное применение обновления
self.addEventListener('message', function(event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function(event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url = req.url;

  if (
    url.indexOf('yandex.net') !== -1 ||
    url.indexOf('dropboxapi.com') !== -1 ||
    url.indexOf('https://github.com') !== -1 ||
    url.indexOf('workers.dev') !== -1
  ) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(function(cache) {
      return cache.match(req).then(function(cachedResponse) {
        var fetchPromise = fetch(req).then(function(networkResponse) {
          if (networkResponse && networkResponse.status === 200) {
            cache.put(req, networkResponse.clone());
          }
          return networkResponse;
        }).catch(function() {
          return cachedResponse;
        });

        return cachedResponse || fetchPromise;
      });
    })
  );
});

