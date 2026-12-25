// Nöbet Listesi – Supabase ortak yardımcıları (index.html ve personel.html birlikte kullanır)
// Güvenlik: Bu dosya yalnızca herkese açık anahtarı kullanır. Tüm yetki kontrolleri
// veritabanı (RLS) ve Edge Function tarafında yapılır; arayüzdeki gizleme yalnızca kolaylıktır.
(function () {
  'use strict';
  // Başka bir sitenin bu sayfayı görünmez çerçeve içinde açıp tıklama çalmasını (clickjacking) engelle.
  try { if (window.top !== window.self && window.top.location.origin !== location.origin) throw 0; }
  catch (e) { document.documentElement.style.display = 'none'; try { window.top.location = location.href; } catch (x) {} return; }
  var cfg = window.NOBET_CONFIG || {};
  var configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase && typeof window.supabase.createClient === 'function');
  var REMEMBER_KEY = 'nobetRememberSession';
  var client = null;

  function safeGet(store, k) { try { return store.getItem(k); } catch (e) { return null; } }
  function safeSet(store, k, v) { try { store.setItem(k, v); return true; } catch (e) { return false; } }
  function safeDel(store, k) { try { store.removeItem(k); } catch (e) {} }
  // Son çare: tarayıcı depolaması dolu/kapalıysa oturum bu sekmenin belleğinde tutulur.
  var memStore = {};

  function getRemember() { return safeGet(localStorage, REMEMBER_KEY) !== '0'; }
  function setRemember(on) { safeSet(localStorage, REMEMBER_KEY, on ? '1' : '0'); }

  // "Oturumu açık tut" seçili değilse oturum yalnızca bu sekme/tarayıcı oturumu boyunca saklanır.
  // localStorage dolu olabilir (aynı adresteki uygulamalar 5 MB'lık alanı paylaşır); o durumda
  // oturum sessionStorage'a, o da olmazsa belleğe yazılır. Okuma her zaman en güncel yazılan yerden yapılır.
  var authStorage = {
    getItem: function (k) {
      if (Object.prototype.hasOwnProperty.call(memStore, k)) return memStore[k];
      return safeGet(localStorage, k) || safeGet(sessionStorage, k);
    },
    setItem: function (k, v) {
      var ok = false;
      if (getRemember()) { ok = safeSet(localStorage, k, v); if (ok) safeDel(sessionStorage, k); }
      if (!ok) { ok = safeSet(sessionStorage, k, v); if (ok) safeDel(localStorage, k); }
      if (ok) delete memStore[k]; else memStore[k] = v;
    },
    removeItem: function (k) { delete memStore[k]; safeDel(localStorage, k); safeDel(sessionStorage, k); }
  };

  // Oturumun erişim anahtarı bellekte de tutulur. Bazı tarayıcılarda (depolama kilidi, çok sekme vb.)
  // kütüphane oturumu depodan geri okuyamayınca istek "oturumsuz" gidiyordu; bu sarmalayıcı veri ve
  // fonksiyon isteklerine bellekteki anahtarı ekler. Yetki kararı yine sunucuda verilir.
  var currentToken = null;
  function setToken(t) { currentToken = t || null; }
  function authFetch(input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (currentToken && /\/(rest|functions)\/v1\//.test(url)) {
        init = init || {};
        var h = new Headers(init.headers || (typeof input !== 'string' && input.headers) || undefined);
        var a = h.get('Authorization');
        if (!a || a === 'Bearer ' + cfg.supabaseAnonKey) {
          h.set('Authorization', 'Bearer ' + currentToken);
          init = Object.assign({}, init, { headers: h });
        }
      }
    } catch (e) {}
    return fetch(input, init);
  }

  function getClient() {
    if (!configured) return null;
    if (!client) {
      client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
        // Yönetici (index.html) ve personel (personel.html) oturumları ayrı saklanır; aynı tarayıcıda birbirini kapatmaz.
        auth: { storage: authStorage, storageKey: /personel\.html$/i.test(location.pathname) ? 'nobet-staff-auth' : 'nobet-admin-auth', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' },
        realtime: { params: { eventsPerSecond: 5 } },
        global: { fetch: authFetch }
      });
      client.auth.onAuthStateChange(function (evt, session) { setToken(session && session.access_token); });
    }
    return client;
  }

  // Giriş sonrası yetki kontrolü başarısız olursa nedenini ayırt etmek için kısa tanı (gizli bilgi içermez).
  async function diagnose(token) {
    var d = { oturum: token ? 'var' : 'yok' };
    try {
      var stored = (await getClient().auth.getSession()).data.session;
      d.depo = stored ? (stored.access_token === token ? 'aynı' : 'farklı') : 'okunamadı';
    } catch (e) { d.depo = 'hata'; }
    try {
      var r = await fetch(cfg.supabaseUrl + '/rest/v1/rpc/my_role', { method: 'POST', headers: { apikey: cfg.supabaseAnonKey, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' });
      var t = await r.text();
      d.dogrudan = r.status + (r.ok ? (/"is_admin":\s*true/.test(t) ? ' yönetici' : ' yönetici değil') : ' ' + t.replace(/[{}"]/g, '').slice(0, 80));
      var srv = Date.parse(r.headers.get('date') || '');
      if (srv) d.saat_farki_dk = Math.round((Date.now() - srv) / 60000);
    } catch (e) { d.dogrudan = 'ağ hatası'; }
    return d;
  }

  async function callFunction(name, body) {
    var c = getClient();
    if (!c) throw new Error('Sunucu bağlantısı yapılandırılmamış.');
    var s = (await c.auth.getSession()).data.session;
    var headers = { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey };
    var tok = (s && s.access_token) || currentToken;
    if (tok) headers.Authorization = 'Bearer ' + tok;
    var r;
    try {
      r = await fetch(cfg.supabaseUrl + '/functions/v1/' + name, { method: 'POST', headers: headers, body: JSON.stringify(body || {}) });
    } catch (e) { throw new Error('Sunucuya ulaşılamadı. İnternet bağlantınızı kontrol edin.'); }
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error || ('Sunucu hatası (' + r.status + ')'));
    return j;
  }

  // Sunucudaki normalizeUsername ile aynı kural: küçük harf, Türkçe karaktersiz, boşluksuz ("KGülşen" -> "kgulsen")
  function normalizeUsername(u) {
    var map = { 'ç': 'c', 'ğ': 'g', 'ı': 'i', 'ö': 'o', 'ş': 's', 'ü': 'u', 'â': 'a', 'î': 'i', 'û': 'u' };
    return String(u || '').trim().toLocaleLowerCase('tr-TR').replace(/[çğıöşüâîû]/g, function (c) { return map[c] || c; })
      .normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, '');
  }
  // Personel şifresi 1-16 karakter serbest; Supabase'in en az 6 karakter kuralı için sabit ön ekle gönderilir
  // (sunucudaki staffAuthPassword ile aynı olmalı).
  function staffAuthPassword(p) { return 'nobet|' + String(p == null ? '' : p); }
  function staffEmail(username) { return normalizeUsername(username) + '@' + (cfg.staffEmailDomain || 'personel.nobet.invalid'); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function friendlyError(e) {
    var m = String((e && (e.message || e.error_description || e.error)) || e || '');
    if (/invalid login credentials/i.test(m)) return 'Kullanıcı adı / e-posta veya şifre hatalı.';
    if (/banned/i.test(m)) return 'Hesabınız pasif durumdadır. Lütfen yöneticinize başvurun.';
    if (/failed to fetch|networkerror|load failed|ulaşılamadı/i.test(m)) return 'Sunucuya ulaşılamadı. İnternet bağlantınızı kontrol edin.';
    if (/row-level security|permission denied|42501/i.test(m)) return 'Bu işlem için yetkiniz yok.';
    if (/duplicate key|23505/i.test(m)) return 'Bu ad zaten kayıtlı.';
    if (/rate limit|too many/i.test(m)) return 'Çok fazla deneme yapıldı. Lütfen biraz sonra tekrar deneyin.';
    if (/jwt expired|session/i.test(m)) return 'Oturumunuzun süresi doldu. Lütfen yeniden giriş yapın.';
    if (/timeout|timed out|aborted|abort/i.test(m)) return 'Sunucu zamanında yanıt vermedi. İnternet bağlantınızı kontrol edip yeniden deneyin.';
    if (/check constraint|23514|invalid input|22P02|22023/i.test(m)) return 'Gönderilen bilgi kabul edilmedi. Sayfayı yenileyip yeniden deneyin.';
    if (/Sunucu hatası \((5\d\d)\)/.test(m)) return 'Sunucuda geçici bir sorun oluştu. Biraz sonra yeniden deneyin.';
    // Türkçeye çevrilmemiş teknik (İngilizce) iletiler kullanıcıya gösterilmez; ayrıntısı konsola yazılır
    if (m && !/[çğıöşüÇĞİÖŞÜ]/.test(m) && /\b(the|not|invalid|error|failed|unexpected|cannot|unable|missing|undefined|null)\b/i.test(m)) {
      try { console.warn('Hata ayrıntısı:', m); } catch (x) {}
      return 'Beklenmeyen bir hata oluştu. Sayfayı yenileyip yeniden deneyin; sorun sürerse yöneticinize bildirin.';
    }
    return m || 'Beklenmeyen bir hata oluştu.';
  }

  // Takvim işaretlerini metne çevirir: { "2027-02-05": "wanted", ... } -> "İstenen: 5–7, 14 Şubat · İzinli: 20 Şubat"
  var TR_MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  var MARK_LABELS = { wanted: 'İstenen', unwanted: 'İstenmeyen', permit: 'İzinli' };
  function fmtDays(isoList) {
    var byMonth = {}, order = [];
    isoList.slice().sort().forEach(function (iso) {
      var k = iso.slice(0, 7);
      if (!byMonth[k]) { byMonth[k] = []; order.push(k); }
      byMonth[k].push(parseInt(iso.slice(8, 10), 10));
    });
    return order.map(function (k) {
      var days = byMonth[k], out = [], i = 0;
      while (i < days.length) {
        var j = i; while (j + 1 < days.length && days[j + 1] === days[j] + 1) j++;
        out.push(j - i >= 2 ? days[i] + '–' + days[j] : (j > i ? days[i] + ', ' + days[j] : String(days[i])));
        i = j + 1;
      }
      return out.join(', ') + ' ' + TR_MONTHS[parseInt(k.slice(5, 7), 10) - 1];
    }).join('; ');
  }
  function marksText(marks) {
    var g = { wanted: [], unwanted: [], permit: [] };
    Object.keys(marks || {}).forEach(function (d) { var v = marks[d]; if (g[v]) g[v].push(d); });
    return ['wanted', 'unwanted', 'permit'].filter(function (t) { return g[t].length; })
      .map(function (t) { return MARK_LABELS[t] + ': ' + fmtDays(g[t]); }).join(' · ');
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return iso; }
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : iso;
  }

  // Modern iletişim kutusu (tarayıcının eski confirm/prompt/alert pencereleri yerine).
  // dialog({ title, message, input: true|false, value, readonly, okText, cancelText (null = yalnızca Tamam), danger })
  // → Promise: onay kutusunda true/false, metin girişinde yazılan metin / null
  function ensureDialogStyle() {
    if (document.getElementById('ncDialogStyle')) return;
    var st = document.createElement('style'); st.id = 'ncDialogStyle';
    st.textContent = [
      '.ncd-back{position:fixed;inset:0;z-index:100005;background:rgba(15,23,42,.55);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:16px;animation:ncdFade .15s ease-out}',
      '.ncd-box{background:#fff;color:#0f172a;border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,.3);width:100%;max-width:420px;padding:22px 22px 18px;font-family:inherit;animation:ncdPop .18s ease-out}',
      '.ncd-head{display:flex;align-items:center;gap:12px;margin-bottom:10px}',
      '.ncd-ico{flex:0 0 40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:1.05rem;background:#e0f2fe;color:#0369a1}',
      '.ncd-ico.danger{background:#fee2e2;color:#b91c1c}',
      '.ncd-title{font-weight:800;font-size:1.05rem;margin:0}',
      '.ncd-msg{color:#475569;font-size:.92rem;line-height:1.5;white-space:pre-line;margin:0 0 14px}',
      '.ncd-input{width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:10px 12px;font-size:.95rem;margin:0 0 14px;outline:none;font-family:inherit}',
      '.ncd-input:focus{border-color:#0f172a;box-shadow:0 0 0 3px rgba(15,23,42,.12)}',
      '.ncd-btns{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}',
      '.ncd-btn{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:10px;padding:9px 16px;font-weight:700;font-size:.88rem;cursor:pointer;font-family:inherit}',
      '.ncd-btn:hover{background:#f1f5f9}',
      '.ncd-btn.ok{background:#0f172a;border-color:#0f172a;color:#fff}.ncd-btn.ok:hover{background:#1e293b}',
      '.ncd-btn.ok.danger{background:#dc2626;border-color:#dc2626}.ncd-btn.ok.danger:hover{background:#b91c1c}',
      '@keyframes ncdFade{from{opacity:0}}@keyframes ncdPop{from{opacity:0;transform:translateY(8px) scale(.97)}}'
    ].join('\n');
    document.head.appendChild(st);
  }
  function dialog(o) {
    o = o || {};
    return new Promise(function (resolve) {
      ensureDialogStyle();
      var hasCancel = o.cancelText !== null;
      var back = document.createElement('div'); back.className = 'ncd-back';
      back.setAttribute('role', 'dialog'); back.setAttribute('aria-modal', 'true');
      var box = document.createElement('div'); box.className = 'ncd-box'; back.appendChild(box);
      var head = document.createElement('div'); head.className = 'ncd-head';
      var ico = document.createElement('div'); ico.className = 'ncd-ico' + (o.danger ? ' danger' : '');
      ico.innerHTML = '<i class="fas ' + (o.danger ? 'fa-exclamation-triangle' : o.input ? 'fa-pen' : hasCancel ? 'fa-question' : 'fa-info') + '"></i>';
      var h = document.createElement('h3'); h.className = 'ncd-title'; h.textContent = o.title || (hasCancel ? 'Emin misiniz?' : 'Bilgi');
      head.appendChild(ico); head.appendChild(h); box.appendChild(head);
      if (o.message) { var p = document.createElement('p'); p.className = 'ncd-msg'; p.textContent = o.message; box.appendChild(p); }
      var inp = null;
      if (o.input) {
        inp = document.createElement('input'); inp.className = 'ncd-input'; inp.type = 'text';
        inp.value = o.value == null ? '' : String(o.value); if (o.readonly) inp.readOnly = true;
        if (o.maxLength) inp.maxLength = o.maxLength;
        box.appendChild(inp);
      }
      var btns = document.createElement('div'); btns.className = 'ncd-btns'; box.appendChild(btns);
      var prevFocus = document.activeElement;
      function close(val) {
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        try { if (prevFocus && prevFocus.focus) prevFocus.focus(); } catch (e) {}
        resolve(val);
      }
      var cancelVal = o.input ? null : false;
      function okVal() { return o.input ? inp.value : true; }
      if (hasCancel) {
        var c = document.createElement('button'); c.type = 'button'; c.className = 'ncd-btn'; c.textContent = o.cancelText || 'Vazgeç';
        c.onclick = function () { close(cancelVal); }; btns.appendChild(c);
      }
      var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'ncd-btn ok' + (o.danger ? ' danger' : '');
      ok.textContent = o.okText || (hasCancel ? (o.input ? 'Kaydet' : 'Evet') : 'Tamam');
      ok.onclick = function () { close(okVal()); }; btns.appendChild(ok);
      back.addEventListener('mousedown', function (e) { if (e.target === back && !o.noDismiss) close(hasCancel ? cancelVal : okVal()); });
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!o.noDismiss) close(hasCancel ? cancelVal : okVal()); }
        else if (e.key === 'Enter' && (!inp || document.activeElement === inp || document.activeElement === ok)) { e.preventDefault(); e.stopPropagation(); close(okVal()); }
      }
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(back);
      setTimeout(function () { if (inp) { inp.focus(); inp.select(); } else ok.focus(); }, 30);
    });
  }

  // ---- Anlık bildirimler (Web Push). role: 'admin' (yönetici alanı) | 'staff' (personel)
  function b64ToU8(s) {
    s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(s + '='.repeat((4 - s.length % 4) % 4)), a = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i);
    return a;
  }
  var push = {
    supported: function () { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!cfg.vapidPublicKey && configured; },
    isIos: function () { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); },
    isStandalone: function () { return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; },
    currentSub: async function () {
      if (!push.supported()) return null;
      var reg = await navigator.serviceWorker.getRegistration();
      return reg ? reg.pushManager.getSubscription() : null;
    },
    status: async function (role) {
      try {
        var sub = await push.currentSub();
        if (!sub || Notification.permission !== 'granted') return false;
        var r = await getClient().rpc('push_status', { p_endpoint: sub.endpoint, p_role: role });
        var on = !r.error && r.data === true;
        if (on) { try { localStorage.setItem('nobetPushWanted_' + role, '1'); } catch (e) {} }
        return on;
      } catch (e) { return false; }
    },
    // Bu cihazda bildirimler açılmışsa ama abonelik tarayıcı/Windows tarafında düşmüş ya da sunucudan silinmişse
    // (bildirim servisi "geçersiz adres" yanıtı verince silinir) sessizce yeniden kaydeder. İzin kaldırıldıysa dokunmaz.
    heal: async function (role) {
      try {
        if (localStorage.getItem('nobetPushWanted_' + role) !== '1' || !push.supported() || Notification.permission !== 'granted') return false;
        if (push.isIos() && !push.isStandalone()) return false;
        if (await push.status(role)) return true;
        await push.enable(role);
        return true;
      } catch (e) { return false; }
    },
    enable: async function (role) {
      if (push.isIos() && !push.isStandalone()) throw new Error('iPhone / iPad\'de bildirim alabilmek için önce siteyi ana ekrana ekleyin: Safari\'de Paylaş düğmesi → "Ana Ekrana Ekle". Sonra ana ekrandaki simgeden açıp bu düğmeye yeniden basın.');
      if (!push.supported()) throw new Error('Bu tarayıcı anlık bildirimleri desteklemiyor. Telefonda Chrome (Android) ya da ana ekrana eklenmiş Safari (iPhone) kullanın.');
      var perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error('Bildirim izni verilmedi. Tarayıcının site ayarlarından bu site için bildirimlere izin verip yeniden deneyin.');
      var reg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      var sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(cfg.vapidPublicKey) }));
      var j = sub.toJSON();
      var r = await getClient().rpc('push_subscribe', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_role: role });
      if (r.error) throw r.error;
      try { localStorage.setItem('nobetPushWanted_' + role, '1'); } catch (e) {}
      return true;
    },
    // Oturum açmadan (Şifremi unuttum) bu cihazın push aboneliğini döndürür; veritabanına kaydetmez.
    // Abonelik sunucuda yalnızca o kod talebine bağlanır. Desteklenmez / izin yoksa null.
    deviceSub: async function () {
      try {
        if (!push.supported() || (push.isIos() && !push.isStandalone())) return null;
        var perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (perm !== 'granted') return null;
        var reg = await navigator.serviceWorker.register('sw.js');
        await navigator.serviceWorker.ready;
        var sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(cfg.vapidPublicKey) }));
        var j = sub.toJSON();
        return { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth };
      } catch (e) { return null; }
    },
    disable: async function (role) {
      try { localStorage.removeItem('nobetPushWanted_' + role); } catch (e) {}
      var sub = await push.currentSub(); if (!sub) return;
      var r = await getClient().rpc('push_unsubscribe', { p_endpoint: sub.endpoint, p_role: role });
      if (!r.error && r.data === 0) { try { await sub.unsubscribe(); } catch (e) {} } // bu cihazda başka rol kalmadıysa
    },
    test: async function (role) {
      var sub = await push.currentSub(); if (!sub) return false;
      var r = await getClient().rpc('push_test', { p_endpoint: sub.endpoint, p_role: role });
      return !r.error && r.data === true;
    }
  };

  window.NobetCore = {
    push: push,
    dialog: dialog,
    configured: configured, config: cfg, getClient: getClient, callFunction: callFunction,
    staffEmail: staffEmail, normalizeUsername: normalizeUsername, esc: esc, friendlyError: friendlyError,
    getRemember: getRemember, setRemember: setRemember, fmtDateTime: fmtDateTime, fmtDate: fmtDate,
    setToken: setToken, diagnose: diagnose, staffAuthPassword: staffAuthPassword,
    marksText: marksText, MARK_LABELS: MARK_LABELS, TR_MONTHS: TR_MONTHS
  };

  // ---- Uygulama güncellemesi (özellikle ana ekran uygulaması: eski sayfa açık/önbellekte kalmasın)
  // Servis çalışanı sayfa açılışlarında güncel sayfayı getirir; sayfa öne geldiğinde sunucudaki sürüm farklıysa yenilenir.
  try { if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {}); } catch (e) {}
  (function () {
    var tag = document.querySelector('script[src*="cloud-core.js?v="]');
    var mine = tag ? (tag.getAttribute('src').match(/v=([^&"]+)/) || [])[1] : null;
    if (!mine) return;
    var last = 0;
    function busy() {
      var a = document.activeElement;
      return (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || document.querySelector('.ncd-back');
    }
    async function check() {
      if (Date.now() - last < 60000) return; last = Date.now();
      try {
        var page = location.pathname.split('/').pop() || 'index.html';
        var t = await (await fetch(page + '?sv=' + Date.now(), { cache: 'no-store' })).text();
        var m = t.match(/cloud-core\.js\?v=([^"&']+)/);
        if (m && m[1] !== mine && !busy()) location.replace(location.pathname + '?u=' + m[1] + location.hash);
      } catch (e) { /* çevrimdışı: sonra yeniden denenir */ }
    }
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') check(); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) check(); });
    setTimeout(check, 4000);
  })();
})();
