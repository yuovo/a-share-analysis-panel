/* 涨见 · Service Worker
 * 2026-12-27 fix1：网络优先 + 4s 超时回退缓存（不再无限等网络，也不会卡死在旧页）
 * - 导航请求：网络(超时回退) → 缓存 → index.html → 离线页
 * - 静态资源：网络(超时回退) → 缓存（不成功响应不落缓存）
 * - 只清理本应用前缀的旧缓存，不碰同一域名下的其它缓存
 */
const PREFIX = 'apanel-shell-';
const CACHE = 'apanel-shell-2027-01-01-sync1';
const NET_TIMEOUT = 4000;
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './apple-touch-icon.png',
  './favicon-64.png',
  './icon-192.png',
  './icon-512.png',
  './icon-1024.png',
  './trading-holidays.json',
  './ths-data.json',
  './anomaly.html'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE)
      .then(function (c) { return c.addAll(PRECACHE).catch(function () {}); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.map(function (k) {
          if (k !== CACHE && k.indexOf(PREFIX) === 0) return caches.delete(k);
          return null;
        }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

function timedFetch(req, ms) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      reject(new Error('timeout'));
    }, ms);
    fetch(req, { cache: 'no-store' }).then(function (res) {
      clearTimeout(timer);
      if (done) return;
      done = true;
      resolve(res);
    }, function (err) {
      clearTimeout(timer);
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;

  var isNav = req.mode === 'navigate';
  var isData = /(?:ths-data|auction-daily|auction-candidates|trading-holidays)\.(?:json|js)$/.test(url.pathname);

  e.respondWith(
    timedFetch(req, isData ? 12000 : NET_TIMEOUT)
      .then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy).catch(function () {}); });
        }
        return res;
      })
      .catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          if (isNav) {
            return caches.match('./index.html', { ignoreSearch: true }).then(function (shell) {
              return shell || new Response(
                '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>涨见 · 离线</title><body style="background:#0b0c0a;color:#f2f2ef;font-family:-apple-system,sans-serif;padding:40px 22px"><h2 style="font-size:20px">网络不可用</h2><p style="color:#9a9a96;line-height:1.7">当前设备连不上服务器，已缓存的页面也还没准备好。恢复网络后下拉或重进即可。</p></body>',
                { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
              );
            });
          }
          return new Response('', { status: 503, statusText: 'offline' });
        });
      })
  );
});
