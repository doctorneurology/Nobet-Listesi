// Bildirim karşılayıcısı (service worker). Yalnızca anlık bildirimleri gösterir; sayfaları önbelleğe almaz.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

// Sayfa açılışlarında her zaman sunucudaki güncel sayfa getirilir (tarayıcı önbelleğindeki eski sürüm değil).
// İnternet yoksa normal yükleme denenir. Diğer dosyalara (script, resim) dokunulmaz.
self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate' || e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request, { cache: 'no-store' }).catch(function () { return fetch(e.request); }));
});

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  var shown = self.registration.showNotification(d.title || 'Nöbet Listesi', {
    body: d.body || '',
    icon: d.icon || 'icon-192.png',
    badge: d.icon || 'icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || 'index.html' }
  });
  // Şifre kodu: talep eden sayfa bu cihazda açıksa kod ekranı hemen doldurulur
  var fill = typeof d.fill === 'string' && /^#kod=\d{4,8}&u=[^#]*$/.test(d.fill) ? d.fill : '';
  // Son Dakika görevlendirmesi: personel sayfası açıksa ayrıntı penceresi hemen gösterilir
  if (!fill && typeof d.open === 'string' && /^#(sd|duyuru)=/.test(d.open)) fill = d.open;
  // Uygulama açıkken iPhone bildirim balonunu göstermez: açık sayfalara da iletilir (sayfa içinde gösterilir)
  var target = (d.url || 'index.html').split('#')[0].split('?')[0];
  e.waitUntil(Promise.all([shown, self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (c) {
      var page = c.url.split('#')[0].split('?')[0];
      if (fill && /personel\.html/.test(page)) c.postMessage({ type: 'nav-hash', hash: fill });
      else if (page.slice(-target.length) === target || (target === 'index.html' && /\/$/.test(page))) c.postMessage({ type: 'push-msg', title: d.title || '', body: d.body || '' });
    });
  })]));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || 'index.html', self.registration.scope).href;
  var page = function (u) { return u.split('#')[0].split('?')[0]; };
  var hash = url.indexOf('#') >= 0 ? url.slice(url.indexOf('#')) : '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (page(c.url) === page(url) && 'focus' in c) {
        // Sayfa zaten açıksa (ör. şifre kodu bildirimi) yönlendirme bilgisi sayfaya iletilir
        if (hash) c.postMessage({ type: 'nav-hash', hash: hash });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
