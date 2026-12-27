/* 娑ㄨ 路 Service Worker
 * 2026-12-27 fix1锛氱綉缁滀紭鍏?+ 4s 瓒呮椂鍥為€€缂撳瓨锛堜笉鍐嶆棤闄愮瓑缃戠粶锛屼篃涓嶄細鍗℃鍦ㄦ棫椤碉級
 * - 瀵艰埅璇锋眰锛氱綉缁?瓒呮椂鍥為€€) 鈫?缂撳瓨 鈫?index.html 鈫?绂荤嚎椤? * - 闈欐€佽祫婧愶細缃戠粶(瓒呮椂鍥為€€) 鈫?缂撳瓨锛堜笉鎴愬姛鍝嶅簲涓嶈惤缂撳瓨锛? * - 鍙竻鐞嗘湰搴旂敤鍓嶇紑鐨勬棫缂撳瓨锛屼笉纰板悓涓€鍩熷悕涓嬬殑鍏跺畠缂撳瓨
 */
const PREFIX = 'apanel-shell-';
const CACHE = 'apanel-shell-2026-12-28-anomaly1';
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

  e.respondWith(
    timedFetch(req, NET_TIMEOUT)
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
                '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>娑ㄨ 路 绂荤嚎</title><body style="background:#0b0c0a;color:#f2f2ef;font-family:-apple-system,sans-serif;padding:40px 22px"><h2 style="font-size:20px">缃戠粶涓嶅彲鐢?/h2><p style="color:#9a9a96;line-height:1.7">褰撳墠璁惧杩炰笉涓婃湇鍔″櫒锛屽凡缂撳瓨鐨勯〉闈篃杩樻病鍑嗗濂姐€傛仮澶嶇綉缁滃悗涓嬫媺鎴栭噸杩涘嵆鍙€?/p></body>',
                { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
              );
            });
          }
          return new Response('', { status: 503, statusText: 'offline' });
        });
      })
  );
});
