/* 错题集 PWA service worker
   只缓存"壳"：页面本身、manifest、图标。
   Supabase 的 RPC / Storage 请求一律不拦、不缓存 —— 数据必须是实时的。 */
const CACHE = 'wb-shell-v3';
const SHELL = [
  './wrongbook.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon-180.png',
  './favicon-32.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;                       // POST 等一律放行

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // 跨域（Supabase）放行
  if (url.pathname.indexOf('/storage/') === 0) return;    // 兜底：图片桶不拦

  // 导航请求（打开 app / 刷新）：网络优先，断网回退缓存
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./wrongbook.html', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('./wrongbook.html').then((r) => r || caches.match(req)))
    );
    return;
  }

  // 静态资源：缓存优先
  e.respondWith(
    caches.match(req).then((hit) =>
      hit || fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => hit)
    )
  );
});
