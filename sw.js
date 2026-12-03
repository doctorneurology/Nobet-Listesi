// Bildirim karşılayıcısı (service worker). Yalnızca anlık bildirimleri gösterir; sayfaları önbelleğe almaz.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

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
  e.waitUntil(Promise.all([shown, fill ? self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (c) { if (/personel\.html/.test(c.url)) c.postMessage({ type: 'nav-hash', hash: fill }); });
  }) : null]));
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
