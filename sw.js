// sw.js — Оффлайн-кэш статики JotChat PWA
var CACHE_NAME = 'jotchat-static-v13';

var STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/chat.css',
  './js/lib/qrcode.js',
  './js/core/utils.js',
  './js/core/crypto.js',
  './js/core/db.js',
  './js/core/protocol.js',
  './js/transport/drivers.js',
  './js/transport/sync-manager.js',
  './js/app.js'
];

// Установка и предкэширование всех модулей
self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      return cache.addAll(STATIC_ASSETS);
    }).then(function() {
      return self.skipWaiting();
    })
  );
});

// Активация и удаление старых версий кэша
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

// Перехват запросов
self.addEventListener('fetch', function(event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url = req.url;

  // Запросы к облачным API и прокси никогда не кэшируем
  if (
    url.indexOf('yandex.net') !== -1 ||
    url.indexOf('dropboxapi.com') !== -1 ||
    url.indexOf('https://github.com') !== -1 ||
    url.indexOf('workers.dev') !== -1
  ) {
    return;
  }

  // Для статики: мгновенно отдаём из кэша, параллельно обновляем в фоне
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
