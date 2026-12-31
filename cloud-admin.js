// Nöbet Listesi – Yönetim Paneli, Supabase tanım senkronizasyonu ve Asistan İstek Mesajları
// index.html tarafından yüklenir. Uygulamanın yerel kayıtlarına (nobetData / IndexedDB) dokunmaz;
// tanımları yalnızca window.__nobetApplyDefinitions() aracılığıyla uygulamaya bildirir.
(function () {
  'use strict';
  var C = window.NobetCore;
  if (!C) return;
  var esc = C.esc;
  var CACHE_KEY = 'nobetCloudDefs_v1';
  var YB_KEY = 'yogun_bakim';
  var LEGACY_ORDER = ['Pol-1', 'Pol-2', 'Pol-3', 'Konsültan', 'Yoğun Bakım', 'MS Merkezi', 'Servis Kıdemlisi'];

  var S = {
    isAdmin: false, userEmail: '', defs: null, applied: null, jokerHierarchy: null,
    channel: null, retry: 0, reconnectTimer: null, refetchTimer: null, lastFetch: 0,
    status: 'offline', tab: 'assistants', jokerDraft: null, jokerDirty: false,
    msg: { periods: [], periodId: null, rows: [], search: '', sort: 'date_desc', filter: 'all' },
    pendingAfterLogin: null
  };

  // ------------------------------------------------------------------ yardımcılar
  function $(id) { return document.getElementById(id); }
  function cacheRead() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; } }
  function cacheWrite(d) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(d)); } catch (e) {} }
  function cacheClear() { try { localStorage.removeItem(CACHE_KEY); } catch (e) {} }
  function byOrder(a, b) { return (a.sort_order - b.sort_order) || String(a.name || a.full_name).localeCompare(String(b.name || b.full_name), 'tr'); }
  function toast(msg, kind) {
    var t = document.createElement('div');
    t.className = 'nc-toast ' + (kind || '');
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add('show'); }, 10);
    setTimeout(function () { t.classList.remove('show'); setTimeout(function () { t.remove(); }, 300); }, 3500);
  }
  function alertBox(title, msg) {
    C.dialog({ title: title, message: msg, cancelText: null });
  }
  function copyFallback(url) { C.dialog({ title: 'Adresi Kopyalayın', message: 'Otomatik kopyalanamadı. Adres seçili durumda; Ctrl+C (telefonda uzun basıp Kopyala) ile kopyalayın.', input: true, value: url, readonly: true, cancelText: null, okText: 'Tamam' }); }
  function confirmBox(title, msg, cb) {
    var danger = /sil|kald[ıi]r|pasif|kapat|yerine|kaybol/i.test(title + ' ' + msg);
    C.dialog({ title: title, message: msg, danger: danger, okText: 'Evet' }).then(function (ok) { if (ok) cb(); });
  }
  function setStatus(s) {
    S.status = s;
    var el = $('ncSyncStatus');
    if (!el) return;
    var map = { live: ['Canlı bağlantı', '#16a34a'], connecting: ['Bağlanıyor…', '#f59e0b'], offline: ['Çevrimdışı (kayıtlı tanımlar kullanılıyor)', '#dc2626'], cache: ['Önbellek', '#64748b'] };
    var v = map[s] || map.offline;
    el.innerHTML = '<span class="nc-dot" style="background:' + v[1] + '"></span>' + v[0];
  }

  // ------------------------------------------------------------------ tanımların uygulamaya aktarılması
  function deriveDefinitions(d) {
    var assistants = (d.assistants || []).slice().sort(byOrder);
    var su = (d.special_units || []).slice().sort(byOrder);
    var wp = (d.work_places || []).slice().sort(byOrder);
    var masterList = assistants.filter(function (a) { return a.is_active; }).map(function (a) { return a.full_name; });
    var specialUnits = [];
    su.filter(function (u) { return u.is_active; }).forEach(function (u) {
      if (u.system_key === YB_KEY) { specialUnits.push(u.name + ' 1', u.name + ' 2'); } else specialUnits.push(u.name);
    });
    var workplaceUnits = wp.filter(function (u) { return u.is_active; }).map(function (u) { return u.name; });
    // "İki kişi yazılabilsin" açık özellikli birimler (Yoğun Bakım zaten iki sorumlulu; listeye girmez)
    var multiIds = (d.unit_options && Array.isArray(d.unit_options.multi)) ? d.unit_options.multi : [];
    var multiOwnerUnits = su.filter(function (u) { return u.is_active && u.system_key !== YB_KEY && multiIds.indexOf(u.id) >= 0; }).map(function (u) { return u.name; });
    // Onaylı Joker sırası: kimlik listesi → aktif birim adları; listede olmayan aktif birimler sona eklenir.
    var order = (d.joker_priority && Array.isArray(d.joker_priority.order)) ? d.joker_priority.order : [];
    var byId = {}; su.forEach(function (u) { byId[u.id] = u; });
    var hierarchy = [];
    order.forEach(function (id) { var u = byId[id]; if (u && u.is_active && hierarchy.indexOf(u.name) < 0) hierarchy.push(u.name); });
    su.forEach(function (u) { if (u.is_active && hierarchy.indexOf(u.name) < 0) hierarchy.push(u.name); });
    var inactiveNames = assistants.filter(function (a) { return !a.is_active; }).map(function (a) { return a.full_name; });
    // Uygulama ekranlarından girişsizken eklenip Supabase'e gönderilmeyi bekleyen adlar listelerde kalsın
    pendingRead().forEach(function (it) {
      var push = function (arr) { if (!arr.some(function (x) { return lc(x) === lc(it.name); })) arr.push(it.name); };
      if (it.table === 'assistants') push(masterList);
      if (it.table === 'special_units') { push(specialUnits); push(hierarchy); if (it.alsoWork) push(workplaceUnits); }
      if (it.table === 'work_places') push(workplaceUnits);
    });
    return { masterList: masterList, specialUnits: specialUnits, workplaceUnits: workplaceUnits, jokerHierarchy: hierarchy, inactiveNames: inactiveNames, multiOwnerUnits: multiOwnerUnits };
  }

  // ------------------------------------------------------------------ uygulama ekranları / kod ↔ Supabase eşleştirme
  var PENDING_KEY = 'nobetPendingCloudAdds';
  function lc(s) { return String(s || '').trim().toLocaleLowerCase('tr-TR'); }
  function pendingRead() { try { var a = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function pendingWrite(a) { try { if (a.length) localStorage.setItem(PENDING_KEY, JSON.stringify(a)); else localStorage.removeItem(PENDING_KEY); } catch (e) {} }

  // Adı Supabase'e ekler (aynı ad varsa — pasif olsa bile — eklemez). Dönüş: 'added' | 'exists'
  async function cloudInsertName(table, name) {
    var col = table === 'assistants' ? 'full_name' : 'name';
    var list = S.defs[table] || (S.defs[table] = []);
    if (list.some(function (x) { return lc(x[col]) === lc(name); })) return 'exists';
    var row = { sort_order: Math.max(0, ...list.map(function (x) { return x.sort_order; })) + 1 };
    row[col] = name;
    var r = await C.getClient().from(table).insert(row).select('*');
    if (r.error) { if (/23505|duplicate/i.test(String(r.error.code) + r.error.message)) return 'exists'; throw r.error; }
    if (r.data && r.data[0]) list.push(r.data[0]);
    return 'added';
  }

  // Uygulamanın kendi ekranlarından eklenen ad: yönetici girişliyse hemen, değilse ilk girişte Supabase'e yazılır
  async function cloudAddFromApp(table, name, alsoWork) {
    name = String(name || '').trim();
    if (!name || !C.configured) return;
    var queue = function () {
      var p = pendingRead();
      if (!p.some(function (x) { return x.table === table && lc(x.name) === lc(name); })) p.push({ table: table, name: name, alsoWork: !!alsoWork });
      pendingWrite(p);
      var cache = cacheRead(); if (cache) applyDefinitions(cache, { fromCache: true }); // bekleyen ad listelerde hemen görünsün
      toast(name + ' bu bilgisayara eklendi; yönetici girişinde Admin Paneli ile eşleştirilecek');
    };
    if (!S.isAdmin || !S.defs) return queue();
    try {
      var res = await cloudInsertName(table, name);
      if (alsoWork) await cloudInsertName('work_places', name);
      if (res === 'added') toast(name + ' Admin Paneli ile eşleştirildi', 'ok');
      fetchDefinitions();
    } catch (e) { queue(); }
  }

  // ---- Özellikli birim → Görev yeri yansıtması
  // Özellikli birimin eklenmesi, adının değişmesi, silinmesi ve aktif/pasif durumu Görev Yerlerine de yansır.
  // Yoğun Bakım 1/2 sorumluları uygulamadaki tek "Yoğun Bakım" görev yerinde toplandığı için ayrı görev yeri açılmaz.
  function mirrorsToWork(name) { return !/^yoğun bakım(\s|$)/.test(lc(name)); }
  function workByName(name) { return (S.defs && S.defs.work_places || []).find(function (w) { return lc(w.name) === lc(name); }); }
  function specialByName(name) { return (S.defs && S.defs.special_units || []).find(function (u) { return lc(u.name) === lc(name); }); }
  function isMirroredWork(w) { return !!(w && mirrorsToWork(w.name) && specialByName(w.name)); }
  async function mirrorWork(op, name, extra) {
    if (!S.defs) return;
    var c = C.getClient(), w = workByName(name);
    try {
      if (op === 'add') {
        if (!mirrorsToWork(name)) return;
        if (!w) await cloudInsertName('work_places', name);
        else if (!w.is_active && !w.system_key) await c.from('work_places').update({ is_active: true }).eq('id', w.id);
      } else if (op === 'rename') {
        if (!mirrorsToWork(extra)) return;
        // Yalnızca harf büyüklüğü değişiyorsa (Emg → EMG) aynı kayıt bulunur; o da yeniden adlandırılır
        var t = workByName(extra);
        if (t && (!w || t.id !== w.id)) return;
        if (w && !w.system_key && mirrorsToWork(name)) await c.from('work_places').update({ name: extra }).eq('id', w.id);
        else await cloudInsertName('work_places', extra);
      } else if (op === 'delete') {
        if (w && !w.system_key && mirrorsToWork(name)) await c.from('work_places').delete().eq('id', w.id);
      } else if (op === 'active') {
        if (!mirrorsToWork(name)) return;
        if (w && !w.system_key && w.is_active !== extra) await c.from('work_places').update({ is_active: extra }).eq('id', w.id);
        else if (!w && extra) await cloudInsertName('work_places', name);
      }
    } catch (e) { console.warn('Görev yeri eşitlenemedi:', name, e); }
  }
  // Görev yeri karşılığı olmayan özellikli birimleri tamamlar (yalnızca ekler, hiçbir şeyi silmez)
  async function ensureMirroredWork() {
    if (!S.isAdmin || !S.defs || S._mirroring) return;
    var missing = (S.defs.special_units || []).filter(function (u) { return u.is_active && mirrorsToWork(u.name) && !workByName(u.name); });
    // Adı yalnızca harf büyüklüğüyle ayrışmış eş görev yerleri (ör. özellikli birim "EMG", görev yeri "Emg") özellikli birimin adına getirilir
    var recase = (S.defs.special_units || []).map(function (u) {
      var w = u.is_active && mirrorsToWork(u.name) ? workByName(u.name) : null;
      return (w && !w.system_key && w.name !== u.name) ? { w: w, name: u.name } : null;
    }).filter(Boolean);
    if (!missing.length && !recase.length) return;
    S._mirroring = true;
    var added = 0;
    try {
      for (var k = 0; k < recase.length; k++) {
        try { var rr = await C.getClient().from('work_places').update({ name: recase[k].name }).eq('id', recase[k].w.id); if (!rr.error) added++; else console.warn('Görev yeri adı eşitlenemedi:', rr.error); } catch (e) { console.warn('Görev yeri adı eşitlenemedi:', e); }
      }
      for (var i = 0; i < missing.length; i++) { try { if ((await cloudInsertName('work_places', missing[i].name)) === 'added') added++; } catch (e) { console.warn('Görev yeri eklenemedi:', missing[i].name, e); } }
    } finally { S._mirroring = false; }
    if (added) fetchDefinitions();
  }
  // Uygulamanın 3. Çalışma Yerleri ekranında silinen özellikli birim Supabase'ten de (ve görev yerlerinden) silinir
  async function cloudDeleteSpecialFromApp(name) {
    if (!S.isAdmin || !S.defs) return;
    var u = specialByName(name);
    try {
      if (u && !u.system_key) {
        var r = await C.getClient().from('special_units').delete().eq('id', u.id);
        if (r.error) throw r.error;
      }
      await mirrorWork('delete', name);
    } catch (e) { console.warn('Özellikli birim silinemedi:', name, e); }
    fetchDefinitions();
  }

  // Yönetici oturumunda: bekleyen eklemeler + index.html'deki CODE_DEFINITIONS bloğundaki yeni adlar
  async function syncExtraDefinitions() {
    if (!S.isAdmin || !S.defs || S._syncing) return;
    S._syncing = true;
    var added = [];
    try {
      var remain = [];
      for (var it of pendingRead()) {
        try {
          if ((await cloudInsertName(it.table, it.name)) === 'added') added.push(it.name);
          if (it.alsoWork) await cloudInsertName('work_places', it.name);
        } catch (e) { remain.push(it); }
      }
      pendingWrite(remain);

      var cd = window.__nobetCodeDefinitions;
      var lists = cd ? [['assistants', cd.assistants], ['special_units', cd.specialUnits], ['work_places', cd.workplaceUnits]] : [];
      if (lists.some(function (l) { return Array.isArray(l[1]) && l[1].length; })) {
        var c = C.getClient();
        var reg = await c.from('app_settings').select('*').eq('key', 'code_sync').maybeSingle();
        var done = (reg.data && reg.data.value) || {};
        var changed = false;
        for (var i = 0; i < lists.length; i++) {
          var table = lists[i][0], names = Array.isArray(lists[i][1]) ? lists[i][1] : [];
          done[table] = Array.isArray(done[table]) ? done[table] : [];
          for (var j = 0; j < names.length; j++) {
            var n = String(names[j] || '').trim();
            if (!n || done[table].indexOf(lc(n)) >= 0) continue; // bir kez aktarılan ad, panelden silinse de geri gelmez
            if ((await cloudInsertName(table, n)) === 'added') added.push(n);
            if (table === 'special_units') await cloudInsertName('work_places', n);
            done[table].push(lc(n)); changed = true;
          }
        }
        if (changed) {
          var w = reg.data ? await c.from('app_settings').update({ value: done }).eq('key', 'code_sync')
                           : await c.from('app_settings').insert({ key: 'code_sync', value: done });
          if (w.error) console.warn('Kod eşleştirme kaydı yazılamadı:', w.error);
        }
      }
    } catch (e) { console.warn('Eşleştirme yapılamadı:', e); }
    finally { S._syncing = false; }
    if (added.length) { toast(added.length + ' yeni tanım Admin Paneli ile eşleştirildi: ' + added.join(', '), 'ok'); await fetchDefinitions(); }
  }


  // ---- Admin asistan listesi ↔ 2. Asistanlar (anlık; her cihazda, mobilde de)
  // Son görülen asistan listesi bu tarayıcıda tutulur; sunucudan gelen her yeni listede fark 2. Asistanlar'a işlenir:
  // Admin'de eklenen (aktif) asistan tabloya eklenir, Admin'den silinen tablodan çıkarılır.
  var AS_SNAP_KEY = 'nobetAsSnapshot';
  function syncRosterFromCloud(d) {
    if (!(d.assistants || []).length) return; // boş liste (bağlantı/yetki sorunu) tabloyu boşaltmasın
    var now = {}; d.assistants.forEach(function (a) { now[a.id] = { n: a.full_name, a: !!a.is_active }; });
    var prev = null; try { prev = JSON.parse(localStorage.getItem(AS_SNAP_KEY) || 'null'); } catch (e) {}
    try { localStorage.setItem(AS_SNAP_KEY, JSON.stringify(now)); } catch (e) {}
    if (!prev || !window.__nobetRoster) return; // ilk açılışta yalnızca kaydedilir
    var added = [], removed = [];
    Object.keys(now).forEach(function (id) { if (!prev[id] && now[id].a) added.push(now[id].n); });
    Object.keys(prev).forEach(function (id) { if (!now[id]) removed.push(prev[id].n); });
    if (!added.length && !removed.length) return;
    var apply = function (add, rem) {
      try {
        if (!window.__nobetRoster.apply({ added: add, removed: rem })) return;
        var parts = [];
        if (add.length) parts.push('eklendi: ' + add.join(', '));
        if (rem.length) parts.push('çıkarıldı: ' + rem.join(', '));
        toast('2. Asistanlar güncellendi (Admin Paneli) — ' + parts.join('; '), 'ok');
      } catch (e) { console.warn('2. Asistanlar güncellenemedi:', e); }
    };
    // Aynı anda 3'ten fazla kişi çıkacaksa önce sorulur
    if (removed.length > 3) {
      if (added.length) apply(added, []);
      C.dialog({ title: 'Admin Paneli\'nden silinen asistanlar', okText: '2. Asistanlar\'dan çıkar', cancelText: 'Dokunma',
        message: removed.length + ' asistan Admin Paneli\'nden silinmiş: ' + removed.join(', ') + '. Bunlar 2. Asistanlar tablosundan da çıkarılsın mı?' })
        .then(function (ok) { if (ok) apply([], removed); });
      return;
    }
    apply(added, removed);
  }
  function cloudAssistantByName(name) { return ((S.defs && S.defs.assistants) || []).find(function (a) { return lc(a.full_name) === lc(name); }); }
  // 2. Asistanlar'dan çıkarılan kişi (onay penceresinde bildirildiği gibi) Admin Paneli'nden de silinir
  async function cloudDeleteFromApp(name) {
    var a = cloudAssistantByName(name); if (!a) return;
    if (!S.isAdmin) { toast(name + ' Admin Paneli\'nden silinemedi: yönetici girişi gerekli', 'warn'); return; }
    try {
      await C.callFunction('admin-accounts', { action: 'delete_assistant', assistant_id: a.id, with_messages: true });
      toast(name + ' Admin Paneli\'nden de silindi', 'ok');
    } catch (e) { alertBox('Admin Paneli\'nden silinemedi', name + ': ' + C.friendlyError(e)); }
    fetchDefinitions();
  }

  // Uygulamanın kendi "ekle" pencereleri çalışmaya devam eder; eklenen ad Supabase'e de yazılır
  function hookLocalAdders() {
    var titleCase = typeof window.titleCase === 'function' ? window.titleCase : function (s) { return s; };
    var wrap = function (fn, before) {
      var orig = window[fn]; if (typeof orig !== 'function') return;
      window[fn] = function () { var ctx = before.apply(this, arguments); var out = orig.apply(this, arguments); if (ctx) cloudAddFromApp(ctx.table, ctx.name, ctx.alsoWork); return out; };
    };
    wrap('addSpecialUnit', function () {
      var el = $('newSpecialUnitName'); var n = el ? titleCase(el.value.trim()) : '';
      return n ? { table: 'special_units', name: n, alsoWork: true } : null;
    });
    var origDelDoc = window.delDoc;
    if (typeof origDelDoc === 'function') window.delDoc = function (id) {
      var d = (typeof docs !== 'undefined' && Array.isArray(docs)) ? docs.find(function (x) { return x.id === id; }) : null;
      var out = origDelDoc.apply(this, arguments);
      if (d) cloudDeleteFromApp(d.name);
      return out;
    };
    var origDel = window.deleteSpecialUnit;
    if (typeof origDel === 'function') window.deleteSpecialUnit = function (name) { var out = origDel.apply(this, arguments); cloudDeleteSpecialFromApp(name); return out; };
    wrap('saveNewWorkplaceUnit', function () {
      var el = $('newWorkplaceUnitName'); var n = el ? titleCase(el.value.trim()) : '';
      return n ? { table: 'work_places', name: n } : null;
    });
    wrap('addQuick', function (nameOverride) {
      var el = $('quickName'); var n = titleCase(String(nameOverride || (el && el.value) || '').trim());
      if (!n) return null;
      // Ana listede (Supabase) zaten olan ad tekrar eklenmez (ör. "Asistan Seç" penceresinden seçilenler)
      /* global masterList */
      var master = (typeof masterList !== 'undefined' && Array.isArray(masterList)) ? masterList : [];
      var known = master.some(function (x) { return lc(x) === lc(n); }) ||
        (S.defs && S.defs.assistants || []).some(function (a) { return lc(a.full_name) === lc(n); });
      return known ? null : { table: 'assistants', name: n };
    });
  }

  function computeRenames(prev, next) {
    var out = { special: [], work: [] };
    if (!prev) return out;
    [['special_units', 'special'], ['work_places', 'work']].forEach(function (p) {
      var old = {}; (prev[p[0]] || []).forEach(function (u) { old[u.id] = u.name; });
      (next[p[0]] || []).forEach(function (u) {
        if (old[u.id] && old[u.id] !== u.name) out[p[1]].push([old[u.id], u.name]);
      });
    });
    return out;
  }

  function applyDefinitions(d, opts) {
    opts = opts || {};
    setTimeout(gicoSoon, 0); // yeni/yeniden adlandırılan asistanlar için simgeler
    var prev = S.applied;
    var derived = deriveDefinitions(d);
    S.jokerHierarchy = derived.jokerHierarchy.length ? derived.jokerHierarchy : null;
    derived.renames = computeRenames(prev, d);
    derived.fromCache = !!opts.fromCache;
    S.applied = { special_units: d.special_units || [], work_places: d.work_places || [] };
    if (typeof window.__nobetApplyDefinitions === 'function') {
      try { window.__nobetApplyDefinitions(derived); } catch (e) { console.error('Tanımlar uygulanamadı', e); }
    }
    // Görev Yeri Sayacı: adı değişen birimin sayıları / birleştirmeleri yeni ada taşınır; açıksa tablo yenilenir
    try { pcRename((derived.renames.work || []).concat(derived.renames.special || [])); pcRefresh(); } catch (e) {}
  }

  function minimalCache(d) {
    return {
      savedAt: Date.now(),
      assistants: (d.assistants || []).map(function (a) { return { id: a.id, full_name: a.full_name, sort_order: a.sort_order, is_active: a.is_active }; }),
      special_units: (d.special_units || []).map(function (u) { return { id: u.id, name: u.name, sort_order: u.sort_order, is_active: u.is_active, system_key: u.system_key }; }),
      work_places: (d.work_places || []).map(function (u) { return { id: u.id, name: u.name, sort_order: u.sort_order, is_active: u.is_active, system_key: u.system_key }; }),
      joker_priority: d.joker_priority || null,
      unit_options: d.unit_options || null
    };
  }

  // Tanımlar yalnızca yönetici oturumuyla okunur/yönetilir (RLS). Hesap alanları da yönetici içindir.
  async function fetchDefinitions() {
    var c = C.getClient();
    if (!c || !S.isAdmin) return false;
    try {
      var r = await Promise.all([
        c.from('assistants').select('id,full_name,sort_order,is_active,account_status,version,deactivated_at,updated_at'),
        c.from('special_units').select('*'),
        c.from('work_places').select('*'),
        c.from('app_settings').select('*').eq('key', 'joker_priority').maybeSingle(),
        S.isAdmin ? c.from('assistants').select('id,username,contact_email,auth_user_id') : Promise.resolve({ data: [] }),
        c.from('app_settings').select('*').eq('key', 'app_rules').maybeSingle(),
        c.from('app_settings').select('*').eq('key', 'seniority').maybeSingle(),
        c.from('app_settings').select('*').eq('key', 'duty_targets').maybeSingle(),
        // "Kod İste" talepleri: son 7 gün (okunamazsa yok sayılır)
        c.from('code_requests').select('id,assistant_id,short_no,status,cancel_reason,has_device,created_at,code_issued_at,code_expires_at,code_delivered,completed_at,cancelled_at')
          .gt('created_at', new Date(Date.now() - 7 * 864e5).toISOString()).order('created_at', { ascending: false }).limit(50),
        c.from('app_settings').select('*').eq('key', 'unit_options').maybeSingle()
      ]);
      var err = r.slice(0, 8).find(function (x) { return x.error; });
      if (err) throw err.error;
      var acc = {}; (r[4].data || []).forEach(function (x) { acc[x.id] = x; });
      (r[8].data || []).forEach(function (x) { if (x.status === 'pending' && !reqExpired(x) && !(acc[x.assistant_id] || {}).code_requested_at) acc[x.assistant_id] = Object.assign({}, acc[x.assistant_id] || {}, { code_requested_at: x.created_at }); });
      var d = {
        assistants: (r[0].data || []).map(function (a) { return Object.assign({}, a, acc[a.id] || {}); }),
        special_units: r[1].data || [], work_places: r[2].data || [],
        joker_priority: r[3].data ? r[3].data.value : null, joker_priority_row: r[3].data || null,
        app_rules: r[5].data ? r[5].data.value : null, app_rules_row: r[5].data || null,
        seniority: r[6].data ? r[6].data.value : null, seniority_row: r[6].data || null,
        duty_targets: r[7].data ? r[7].data.value : null, duty_targets_row: r[7].data || null,
        unit_options: r[9] && r[9].data ? r[9].data.value : null, unit_options_row: r[9] && r[9].data || null,
        code_requests: r[8].data || []
      };
      S.defs = d;
      S.lastFetch = Date.now();
      cacheWrite(minimalCache(d));
      applyDefinitions(d);
      senRefresh();
      syncRosterFromCloud(d);
      archiveAppSoon(); // açılışta mevcut ayın listeleri de Eski Nöbet Kayıtları'na alınır
      syncRulesFromCloud(d);
      if (S.status !== 'live') setStatus(S.channel ? 'connecting' : 'cache');
      if (isPanelOpen()) renderPanel();
      if (S.focusReq) focusCodeRequest();
      pulse();
      ensureMirroredWork();
      seedDutyTargets();
      loadMilk();
      loadGender();
      loadIcap();
      return true;
    } catch (e) {
      console.warn('Tanımlar alınamadı:', e);
      setStatus('offline');
      return false;
    }
  }

  function pulse() { try { if (typeof window.__nobetSyncPulse === 'function') window.__nobetSyncPulse(); } catch (e) {} }

  // ---- Nöbet yerleri + Joker sayısı (app_settings.app_rules) ↔ uygulama
  // Postgres jsonb anahtar sırasını değiştirir; karşılaştırma sıradan bağımsız yapılır (aksi hâlde aynı ayar tekrar tekrar yazılıyordu)
  function canon(v) { return Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object') ? Object.keys(v).sort().reduce(function (o, k) { o[k] = canon(v[k]); return o; }, {}) : v; }
  function sameRules(a, b) { return JSON.stringify(canon(a || null)) === JSON.stringify(canon(b || null)); }
  function currentRules() { return typeof window.__nobetCurrentRules === 'function' ? window.__nobetCurrentRules() : null; }
  function syncRulesFromCloud(d) {
    if (typeof window.__nobetApplyRules !== 'function') return;
    if (!d.app_rules) {
      // Supabase'te henüz yoksa bu bilgisayardaki ayarla başlat (oturum başına bir kez denenir)
      if (S._seededRules) return; S._seededRules = true;
      // Yalnızca gerçek nöbet verisi olan bir tarayıcı başlatabilir (boş/ilk kez açılan bir tarayıcının
      // varsayılan ayarları yöneticinin ayarlarının yerine geçmesin)
      var hasData = false;
      try { var sd = JSON.parse(localStorage.getItem('nobetData') || 'null'); hasData = !!(sd && Array.isArray(sd.docs) && sd.docs.length); } catch (e) {}
      var cur = currentRules(); if (hasData && cur && cur.duty_places.length) writeRules(cur);
      return;
    }
    // Bu ekranda yapılmış ama henüz buluta yazılmamış değişiklik (ör. "Joker Ekle") varsa buluttaki eski hâl onu geri almaz;
    // önce yereldeki yazılır, sonra herkes aynı hâli görür.
    if (S._rulesPending) return;
    S.lastRules = d.app_rules;           // uygulamadan geri yazmayı (döngüyü) önler
    S._applyingRules = true;
    try { window.__nobetApplyRules(d.app_rules); } finally { S._applyingRules = false; }
  }
  async function writeRules(rules) {
    if (!S.isAdmin || !S.defs) return false;
    var c = C.getClient(), row = S.defs.app_rules_row;
    var r = row ? await c.from('app_settings').update({ value: rules }).eq('key', 'app_rules').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'app_rules', value: rules }).select();
    if (r.error || !r.data || !r.data.length) {
      if (r.error && !/duplicate|23505/i.test(String(r.error.code) + r.error.message)) console.warn('Nöbet ayarları kaydedilemedi:', r.error);
      S._rulesPending = false;
      await fetchDefinitions(); // çakışma: güncel hâli al
      return false;
    }
    S.defs.app_rules = rules; S.defs.app_rules_row = r.data[0]; S.lastRules = rules;
    pulse();
    return true;
  }
  // Uygulama ekranından (Nöbet Yerleri penceresi / Joker kutucukları) yapılan değişiklik saveData ile yakalanır
  function pushRulesSoon() {
    if (S._applyingRules) return;
    var cur0 = currentRules();
    if (S.isAdmin && cur0 && cur0.duty_places.length && S.defs && !sameRules(cur0, S.lastRules)) S._rulesPending = true;
    clearTimeout(S._rulesTimer);
    S._rulesTimer = setTimeout(function () {
      var cur = currentRules();
      if (!cur || !cur.duty_places.length || !S.defs || sameRules(cur, S.lastRules)) { S._rulesPending = false; return; }
      writeRules(cur).then(function () { S._rulesPending = false; if (isPanelOpen() && S.tab === 'rules') renderPanel(); });
    }, 700);
  }
  // ================================================================== Program verisinin bilgisayarlar arası eşitlenmesi
  // Uygulamanın tüm nöbet verisi (localStorage'daki "nobetData..." anahtarları; Dışa/İçe Aktar ile aynı kapsam)
  // Supabase public.app_data tablosunda ortak tutulur. Kurallar:
  //  - Açılışta buluttaki kopya daha yeniyse ve bu bilgisayarda gönderilmemiş değişiklik yoksa buluttaki yüklenir.
  //  - Bu bilgisayarda yapılan her değişiklik kısa bir gecikmeyle buluta yazılır (sürüm kontrollü).
  //  - İki tarafta da değişiklik varsa kullanıcıya hangisinin kullanılacağı sorulur; seçilmeyen kopya yedeklenir.
  //  - Ekran durumu (açık sayfa, kayıt zamanı) eşitlemede değişiklik sayılmaz.
  var SYNC_KEY = 'nobetCloudSync_v1', SYNC_BACKUP_KEY = 'nobetSyncBackup_v1', DATA_PREFIX = 'nobetData';
  var VOLATILE = ['savedAt', 'activePage', 'navigationVersion'];
  var CLIENT_ID = (function () {
    try { var k = 'nobetClientId'; var v = localStorage.getItem(k); if (!v) { v = 'c' + Math.random().toString(36).slice(2, 12); localStorage.setItem(k, v); } return v; }
    catch (e) { return 'c' + Math.random().toString(36).slice(2, 12); }
  })();
  function syncRead() { try { return JSON.parse(localStorage.getItem(SYNC_KEY) || 'null'); } catch (e) { return null; } }
  function syncWrite(v) { try { if (v) localStorage.setItem(SYNC_KEY, JSON.stringify(v)); else localStorage.removeItem(SYNC_KEY); } catch (e) {} }
  function localSnapshot() {
    var out = {};
    try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf(DATA_PREFIX) === 0) out[k] = localStorage.getItem(k); }); } catch (e) {}
    return out;
  }
  function hashStr(str) { // cyrb53
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
  }
  function snapshotHash(snap) {
    var parts = Object.keys(snap || {}).sort().map(function (k) {
      var v = snap[k];
      if (k === DATA_PREFIX) { try { var o = JSON.parse(v); VOLATILE.forEach(function (f) { delete o[f]; }); v = JSON.stringify(canon(o)); } catch (e) {} }
      return k + '=' + v;
    });
    return hashStr(parts.join('\n'));
  }
  function hasDocs(snap) { try { var o = JSON.parse((snap || {})[DATA_PREFIX] || 'null'); return !!(o && Array.isArray(o.docs) && o.docs.length); } catch (e) { return false; } }
  // Buluttaki kopyayı bu bilgisayara yazar (ekran durumu korunur). Dönüş: uygulamanın yükleyeceği nobetData nesnesi
  function writeLocalFromCloud(cloudSnap) {
    var keep = null;
    try { var cur = JSON.parse(localStorage.getItem(DATA_PREFIX) || 'null'); if (cur) keep = { activePage: cur.activePage }; } catch (e) {}
    try { Object.keys(localStorage).filter(function (k) { return k.indexOf(DATA_PREFIX) === 0; }).forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    var main = null;
    Object.keys(cloudSnap || {}).forEach(function (k) {
      if (k.indexOf(DATA_PREFIX) !== 0) return;
      var v = cloudSnap[k];
      if (k === DATA_PREFIX) {
        try { main = JSON.parse(v); main.savedAt = Date.now(); if (keep && keep.activePage) main.activePage = keep.activePage; v = JSON.stringify(main); } catch (e) {}
      }
      try { localStorage.setItem(k, v); } catch (e) { console.warn('Yerel kayıt yazılamadı:', k, e); }
    });
    try { if (typeof window.deleteNobetSnapshotFromIndexedDB === 'function') window.deleteNobetSnapshotFromIndexedDB(); } catch (e) {}
    return main;
  }
  function backupLocal(label) {
    try { localStorage.setItem(SYNC_BACKUP_KEY, JSON.stringify({ at: new Date().toISOString(), label: label, data: localSnapshot() })); } catch (e) { console.warn('Yerel yedek alınamadı (alan yetersiz olabilir):', e); }
  }
  async function fetchCloudData(withData) {
    var r = await C.getClient().from('app_data').select(withData ? 'data,version,client_id,updated_at' : 'version,client_id,updated_at').eq('id', 'main').maybeSingle();
    if (r.error) throw r.error;
    return r.data; // null: bulutta henüz yok
  }

  // Açılış: uygulama verisini yüklemeden önce buluttaki kopyayla karşılaştırılır
  var startupDone = null;
  function installStartupSync() {
    var orig = window.loadBestSavedNobetData;
    if (typeof orig !== 'function' || orig.__ncHooked) return;
    var wrapped = async function () {
      var local = await orig.apply(this, arguments);
      var res = null, expired = false;
      try {
        res = await Promise.race([startupSync(function () { return expired; }),
          new Promise(function (r) { setTimeout(function () { expired = true; r(null); }, 6000); })]);
      } catch (e) { console.warn('Bulut eşitlemesi yapılamadı:', e); }
      startupDone = true;
      setTimeout(afterAppLoad, 2500);
      return (res && res.data) ? res.data : local;
    };
    wrapped.__ncHooked = true;
    window.loadBestSavedNobetData = wrapped;
  }
  async function startupSync(isExpired) {
    var row = await fetchCloudData(true);
    S.dataReady = true;
    // Bulut geç yanıt verdiyse uygulama yerel veriyle açılmıştır: yerel kayda dokunmadan sonradan denetlenir
    if (isExpired()) { setTimeout(function () { if (row) checkRemoteData(); else { S.dataSeed = hasDocs(localSnapshot()); afterAppLoad(); } }, 3000); return null; }
    var snap = localSnapshot(), lh = snapshotHash(snap), st = syncRead();
    if (!row) { S.dataSeed = hasDocs(snap); return null; }            // bulutta yok: açılıştan sonra bu bilgisayardakiyle başlatılır
    var cloudSnap = (row.data && row.data.keys) || {}, ch = snapshotHash(cloudSnap);
    if (ch === lh) { syncWrite({ ver: row.version, hash: lh }); return null; }
    var localDirty = !st ? hasDocs(snap) : st.hash !== lh;
    if (!localDirty || !hasDocs(snap)) {                               // bu bilgisayarda gönderilmemiş değişiklik yok
      if (hasDocs(snap) && st && st.hash !== lh) backupLocal('buluttan yüklemeden önce');
      var main = writeLocalFromCloud(cloudSnap);
      syncWrite({ ver: row.version, hash: ch });
      refreshDailyMaps();
      if (hasDocs(snap)) setTimeout(function () { toast('Başka bir bilgisayardaki güncel nöbet verisi yüklendi', 'ok'); }, 1500);
      return { data: main };
    }
    if (st && st.ver === row.version) { S.dataPushAfterLoad = true; return null; } // yalnız bu bilgisayarda değişiklik var
    S.dataConflict = row;                                              // iki tarafta da değişiklik var: açılıştan sonra sorulur
    return null;
  }
  function refreshDailyMaps() {
    try { /* global gunlukServisAktifMap:true, gunlukServisEkstraMap:true */
      gunlukServisAktifMap = JSON.parse(localStorage.getItem(DATA_PREFIX + '_gunlukServisAktif') || '{}');
      gunlukServisEkstraMap = JSON.parse(localStorage.getItem(DATA_PREFIX + '_gunlukServisEkstra') || '{}');
    } catch (e) {}
  }
  // Açılıştan sonra yapılacaklar (uygulama verisi yüklendikten sonra)
  function afterAppLoad() {
    if (!S.dataReady) return;
    if (S.dataConflict) { var row = S.dataConflict; S.dataConflict = null; askConflict(row); return; }
    if (S.dataSeed || S.dataPushAfterLoad) { S.dataSeed = S.dataPushAfterLoad = false; pushDataNow(); }
  }
  function askConflict(row) {
    if (S._askingConflict) return; S._askingConflict = true;
    var when = row && row.updated_at ? C.fmtDateTime(row.updated_at) : '';
    C.dialog({
      title: 'Nöbet verisi iki yerde değişmiş',
      message: 'Bu bilgisayardaki nöbet verisi ile başka bir bilgisayardan kaydedilen ortak kopya (' + when + ') farklı.\n\n' +
        '• "Ortak kopyayı kullan": diğer bilgisayardaki güncel veri yüklenir; bu bilgisayardaki hâl yedeklenir.\n' +
        '• "Bu bilgisayardakini kullan": bu bilgisayardaki veri ortak kopya olur; diğer bilgisayarlar da bunu kullanır.',
      okText: 'Ortak kopyayı kullan', cancelText: 'Bu bilgisayardakini kullan', noDismiss: true
    }).then(async function (useCloud) {
      S._askingConflict = false;
      if (useCloud) { await applyCloudAndReload(true); }
      else { var r = await fetchCloudData(false).catch(function () { return null; }); syncWrite({ ver: r ? r.version : 0, hash: 'x' }); pushDataNow(true); }
    });
  }
  async function applyCloudAndReload(backup) {
    try {
      var row = await fetchCloudData(true); if (!row) return;
      S._reloading = true; // sayfa kapanırken yapılan otomatik kayıt yeni veriyi ezmesin
      clearTimeout(S._dataTimer);
      if (backup) backupLocal('ortak kopya yüklenmeden önce');
      writeLocalFromCloud((row.data && row.data.keys) || {});
      syncWrite({ ver: row.version, hash: snapshotHash((row.data && row.data.keys) || {}) });
      location.reload();
    } catch (e) { S._reloading = false; alertBox('Ortak kopya yüklenemedi', C.friendlyError(e)); }
  }
  // Bu bilgisayardaki değişiklikleri buluta yazar
  function pushDataSoon() {
    if (!S.dataReady || S._reloading) return;
    clearTimeout(S._dataTimer);
    S._dataTimer = setTimeout(pushDataNow, 2500);
  }
  async function pushDataNow(force) {
    if (!S.dataReady || S._reloading || S._askingConflict || S._pushing) { if (S._pushing) S._pushAgain = true; return; }
    var snap = localSnapshot(), h = snapshotHash(snap), st = syncRead();
    if (!force && st && st.hash === h) return;
    if (!hasDocs(snap) && !(st && st.ver)) return; // boş bir bilgisayar buluttaki veriyi ezmez
    S._pushing = true;
    try {
      var c = C.getClient(), value = { keys: snap, saved_at: new Date().toISOString() }, r;
      if (st && st.ver) r = await c.from('app_data').update({ data: value, client_id: CLIENT_ID }).eq('id', 'main').eq('version', st.ver).select('version');
      else r = await c.from('app_data').insert({ id: 'main', data: value, client_id: CLIENT_ID }).select('version');
      if (r.error && /23505|duplicate/i.test(String(r.error.code) + r.error.message)) r = { data: [] };
      if (r.error) throw r.error;
      if (!r.data || !r.data.length) {               // başka bir bilgisayar araya girdi
        var row = await fetchCloudData(false);
        if (row) askConflict(row);
        return;
      }
      syncWrite({ ver: r.data[0].version, hash: h });
      c.from('app_settings').upsert({ key: 'app_data_meta', value: { ver: r.data[0].version, client: CLIENT_ID, at: new Date().toISOString() } }, { onConflict: 'key' }).then(function () {});
      pulse();
    } catch (e) { console.warn('Nöbet verisi buluta yazılamadı:', e); }
    finally {
      S._pushing = false;
      if (S._pushAgain) { S._pushAgain = false; pushDataSoon(); }
    }
  }
  // Başka bir bilgisayar kaydettiğinde (canlı bildirim, sekmeye dönüş) güncel kopya alınır
  async function checkRemoteData() {
    if (!S.dataReady || S._reloading || S._askingConflict || !startupDone) return;
    try {
      var row = await fetchCloudData(false), st = syncRead();
      if (!row || (st && st.ver >= row.version)) return;
      if (row.client_id === CLIENT_ID && st && st.ver === row.version) return;
      var h = snapshotHash(localSnapshot());
      if (st && st.hash !== h) { askConflict(row); return; }     // bu bilgisayarda da gönderilmemiş değişiklik var
      toast('Başka bir bilgisayarda yapılan değişiklikler yükleniyor…', 'ok');
      setTimeout(function () { applyCloudAndReload(false); }, 1200);
    } catch (e) { console.warn('Ortak kopya denetlenemedi:', e); }
  }
  // "Sıfırla" ortak kopyayı da boşaltır (önceki hâli bu bilgisayarda yedeklenir)
  function hookClearData() {
    var orig = window.clearData; if (typeof orig !== 'function' || orig.__ncHooked) return;
    var wrapped = async function () {
      S._reloading = true; clearTimeout(S._dataTimer); // sayfa kapanırken eski veri yeniden kaydedilmesin
      try {
        if (S.dataReady) await C.getClient().from('app_data').update({ data: { keys: {}, cleared_at: new Date().toISOString() }, client_id: CLIENT_ID }).eq('id', 'main');
      } catch (e) { console.warn('Ortak kopya boşaltılamadı:', e); }
      return orig.apply(this, arguments);
    };
    wrapped.__ncHooked = true;
    window.clearData = wrapped;
  }

  // ---- 2. Asistanlar nöbet yerleri ve sayıları (app_settings 'duty_targets') — dışa aktarımın her bilgisayarda aynı olması için.
  // Yalnızca bu bilgisayarda sayılar gerçekten değiştirildiğinde (kayıttan önceki hâlle karşılaştırılarak) yazılır;
  // böylece eski veriyle açılan bir bilgisayar daha yeni bilgiyi ezmez. Uygulamanın kendi verisine dokunulmaz.
  function dutySnapshotOf(list) {
    var out = {};
    (Array.isArray(list) ? list : []).forEach(function (d) {
      if (!d || !d.name) return;
      var t = {};
      (d.allowed || []).forEach(function (pl) { var x = (d.targets || {})[pl] || {}; t[pl] = [+x.w || 0, +x.e || 0]; });
      out[d.name] = t;
    });
    return out;
  }
  function savedDocs() { try { var sd = JSON.parse(localStorage.getItem('nobetData') || 'null'); return sd && Array.isArray(sd.docs) ? sd.docs : []; } catch (e) { return []; } }
  /* global docs */
  function currentDocs() { return (typeof docs !== 'undefined' && Array.isArray(docs)) ? docs : []; }
  async function writeDutyTargets(people) {
    if (!S.isAdmin || !S.defs) return false;
    var c = C.getClient(), value = { updated_at: new Date().toISOString(), people: people };
    var r = S.defs.duty_targets_row ? await c.from('app_settings').update({ value: value }).eq('key', 'duty_targets').select()
                                     : await c.from('app_settings').insert({ key: 'duty_targets', value: value }).select();
    if (r.error || !r.data || !r.data.length) { if (r.error) console.warn('Nöbet sayıları eşitlenemedi:', r.error); return false; }
    S.defs.duty_targets = value; S.defs.duty_targets_row = r.data[0];
    pulse();
    return true;
  }
  function pushDutySoon(before) {
    var now = dutySnapshotOf(currentDocs());
    if (!Object.keys(now).length || sameRules(now, before)) return; // bu kayıtta değişiklik yok
    clearTimeout(S._dutyTimer);
    S._dutyTimer = setTimeout(function () {
      var cur = dutySnapshotOf(currentDocs());
      if (S.defs && S.defs.duty_targets && sameRules(cur, S.defs.duty_targets.people)) return;
      if (!S.defs) { S._dutyPending = true; return; }
      writeDutyTargets(cur);
    }, 1200);
  }
  // Bulutta henüz yoksa (ilk kullanım) ya da bekleyen değişiklik varsa bu bilgisayardaki sayılarla başlatılır
  function seedDutyTargets() {
    if (!S.isAdmin || !S.defs) return;
    var cur = dutySnapshotOf(currentDocs());
    if (!Object.keys(cur).length) return;
    if (S._dutyPending || !S.defs.duty_targets) { S._dutyPending = false; writeDutyTargets(cur); }
  }
  function hookSaveData() {
    var orig = window.saveData; if (typeof orig !== 'function' || orig.__ncHooked) return;
    var wrapped = function () {
      if (S._reloading) return; // ortak kopya yüklenirken / sıfırlanırken eski veri yeniden kaydedilmez
      var before = null; try { before = dutySnapshotOf(savedDocs()); } catch (e) {}
      var out = orig.apply(this, arguments);
      try { pushRulesSoon(); } catch (e) {}
      try { pushDutySoon(before); } catch (e) {}
      try { pushDataSoon(); } catch (e) {}
      try { archiveAppSoon(); } catch (e) {}
      try { pcRefresh(); } catch (e) {}
      return out;
    };
    wrapped.__ncHooked = true;
    window.saveData = wrapped;
  }

  function scheduleRefetch() {
    clearTimeout(S.refetchTimer);
    S.refetchTimer = setTimeout(fetchDefinitions, 250);
  }

  // ------------------------------------------------------------------ Realtime
  function teardownRealtime() {
    clearTimeout(S.reconnectTimer);
    var c = C.getClient();
    if (S.channel && c) { try { c.removeChannel(S.channel); } catch (e) {} }
    S.channel = null;
  }
  function subscribeRealtime() {
    var c = C.getClient();
    if (!c) return;
    teardownRealtime();
    setStatus('connecting');
    var ch = c.channel('nobet-defs-' + Math.random().toString(36).slice(2));
    // Asistan tablosu kişisel sütunlar içerdiğinden doğrudan değil, def_signals sinyali üzerinden izlenir.
    ['def_signals', 'special_units', 'work_places', 'app_settings'].forEach(function (t) {
      ch.on('postgres_changes', { event: '*', schema: 'public', table: t }, function (payload) {
        scheduleRefetch();
        var k = payload && ((payload.new && payload.new.key) || (payload.old && payload.old.key));
        if (t === 'app_settings' && (k === 'app_data_meta' || !k)) checkRemoteData();
      });
    });
    ch.subscribe(function (status) {
      if (status === 'SUBSCRIBED') {
        S.retry = 0; setStatus('live');
        scheduleRefetch(); // kopukluk sırasında kaçan değişiklikleri al
        checkRemoteData();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        if (S.channel !== ch) return;
        setStatus('offline');
        var delay = Math.min(30000, 2000 * Math.pow(2, S.retry++));
        clearTimeout(S.reconnectTimer);
        S.reconnectTimer = setTimeout(subscribeRealtime, delay);
      }
    });
    S.channel = ch;
  }

  // ------------------------------------------------------------------ oturum
  async function handleSession(session) {
    var c = C.getClient();
    // Şifresiz yönetim (kullanıcı kararı, 2026-11-27): oturum olmasa da yetki sunucuya sorulur (my_role);
    // oturumsuz ziyaretçi yönetici sayılır, personel oturumu sayılmaz.
    S.userEmail = (session && session.user && session.user.email) || '';
    clearTimeout(S.roleRetryTimer);
    try {
      var r = await c.rpc('my_role');
      if (r.error) throw r.error;
      S.isAdmin = !!(r.data && r.data.is_admin);
      S.roleRetry = 0;
    } catch (e) {
      console.warn('Rol okunamadı:', e);
      // Ağ hatasında önbellekle devam edilir ve bağlantı dönünce yeniden denenir; yetki her durumda sunucuda denetlenir.
      S.isAdmin = false;
      setStatus('offline');
      var delay = Math.min(60000, 3000 * Math.pow(2, S.roleRetry = (S.roleRetry || 0) + 1));
      S.roleRetryTimer = setTimeout(function () { c.auth.getSession().then(function (x) { handleSession(x.data.session); }); }, delay);
    }
    updateChrome();
    if (S.isAdmin) {
      if (!S.channel) subscribeRealtime();
      await fetchDefinitions();
      syncExtraDefinitions(); // uygulama ekranlarından / koddan eklenen yeni adları Supabase ile eşleştir
      if (S.pendingAfterLogin) { var f = S.pendingAfterLogin; S.pendingAfterLogin = null; f(); }
    }
  }

  // Kilit simgesi yönetici alanını şifresiz açar. Bu tarayıcıda bir kez açıldıktan sonra kilidin yerine
  // "Admin Paneli" düğmesi görünür.
  var UNLOCK_KEY = 'nobetAdminUnlocked';
  function isUnlocked() { try { return localStorage.getItem(UNLOCK_KEY) === '1'; } catch (e) { return false; } }
  function setUnlocked() { try { localStorage.setItem(UNLOCK_KEY, '1'); } catch (e) {} }
  function updateChrome() {
    var adminBtn = $('ncAdminBtn'), loginBtn = $('ncLoginBtn'), msgBtn = $('ncMessagesBtn');
    var shown = C.configured && isUnlocked();
    if (adminBtn) adminBtn.style.display = shown ? 'inline-flex' : 'none';
    if (loginBtn) { loginBtn.style.display = (C.configured && !shown) ? 'inline-flex' : 'none'; loginBtn.title = 'Admin Paneli'; loginBtn.setAttribute('aria-label', 'Admin Paneli'); }
    if (msgBtn) msgBtn.style.display = shown ? 'inline-flex' : 'none';
  }

  // ------------------------------------------------------------------ giriş penceresi
  // Şifresiz yönetim modunda giriş formu gösterilmez; yetki doğrudan sunucuya sorulur.
  function openLogin(after) {
    return ensureAdmin(after);
  }
  // (Eski yönetici giriş formu – şifreli yönetime dönülürse openLogin bunu çağıracak şekilde geri alınabilir.)
  function openLoginForm(after) {
    if (!C.configured) { alertBox('Bağlantı yok', 'Supabase bağlantısı henüz yapılandırılmadı.'); return; }
    S.pendingAfterLogin = after || null;
    ensureModal('ncLoginModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-user-shield" style="color:var(--primary)"></i> Yönetici Girişi</h2><span class="close-modal" onclick="NobetCloud.close(\'ncLoginModal\')">&times;</span></div>' +
      '<form id="ncLoginForm" autocomplete="on">' +
      '<label class="nc-label">E-posta</label><input class="nc-input" type="email" id="ncLoginEmail" autocomplete="username" required>' +
      '<label class="nc-label">Şifre</label><input class="nc-input" type="password" id="ncLoginPw" autocomplete="current-password" required>' +
      '<label class="nc-check"><input type="checkbox" id="ncLoginRemember"> Oturumu açık tut</label>' +
      '<div id="ncLoginErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button type="button" class="btn btn-ghost nc-ghost" id="ncForgotBtn">Şifremi unuttum</button><button type="submit" class="btn btn-primary" id="ncLoginSubmit"><i class="fas fa-sign-in-alt"></i> Giriş</button></div>' +
      '</form></div>');
    $('ncLoginRemember').checked = C.getRemember();
    $('ncLoginErr').textContent = '';
    $('ncLoginForm').onsubmit = async function (ev) {
      ev.preventDefault();
      var btn = $('ncLoginSubmit'); btn.disabled = true; $('ncLoginErr').textContent = '';
      try {
        C.setRemember($('ncLoginRemember').checked);
        var c = C.getClient();
        var r = await adminSignIn($('ncLoginEmail').value.trim(), $('ncLoginPw').value);
        if (r.error) throw r.error;
        var tok = r.data && r.data.session && r.data.session.access_token;
        C.setToken(tok); // depodan okunamasa bile sonraki istekler bu anahtarla gider
        var role = await c.rpc('my_role');
        if (role.error) {
          var d = await C.diagnose(tok);
          var de = new Error(C.friendlyError(role.error) + ' [Tanı: ' + Object.keys(d).map(function (k) { return k + '=' + d[k]; }).join(', ') + ']');
          de.isDiag = true;
          throw de;
        }
        if (!role.data || !role.data.is_admin) {
          await c.auth.signOut();
          throw new Error('Bu hesabın yönetici yetkisi yok. Personel girişi için personel sayfasını kullanın.');
        }
        $('ncLoginPw').value = '';
        NobetCloud.close('ncLoginModal');
        toast('Yönetici girişi yapıldı', 'ok');
        handleSession(r.data.session); // onAuthStateChange gecikse de paneli hemen aç
      } catch (e) { $('ncLoginErr').textContent = e && e.isDiag ? e.message : C.friendlyError(e); }
      finally { btn.disabled = false; }
    };
    $('ncForgotBtn').onclick = async function () {
      var email = $('ncLoginEmail').value.trim();
      if (!email) { $('ncLoginErr').textContent = 'Önce e-posta adresinizi yazın.'; return; }
      try {
        var r = await C.getClient().auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
        if (r.error) throw r.error;
        $('ncLoginErr').textContent = 'Bu adres kayıtlıysa şifre sıfırlama bağlantısı gönderildi.';
      } catch (e) { $('ncLoginErr').textContent = C.friendlyError(e); }
    };
    show('ncLoginModal');
    setTimeout(function () { $('ncLoginEmail').focus(); }, 50);
  }

  // Yönetici şifresi serbest: yeni şifreler ön ekle saklanır; eski (ön eksiz) şifre de kabul edilir.
  async function adminSignIn(email, pw) {
    var c = C.getClient();
    var r = await c.auth.signInWithPassword({ email: email, password: C.staffAuthPassword(pw) });
    if (r.error && /invalid login/i.test(r.error.message || '') && pw) r = await c.auth.signInWithPassword({ email: email, password: pw });
    return r;
  }

  // Yönetici hesap ayarları: giriş e-postası ve şifre (mevcut şifre ile doğrulanır)
  function openAccountSettings() {
    if (!S.isAdmin) return openLogin(openAccountSettings);
    ensureModal('ncAccModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-user-cog" style="color:var(--primary)"></i> Yönetici Hesap Ayarları</h2><span class="close-modal" onclick="NobetCloud.close(\'ncAccModal\')">&times;</span></div>' +
      '<label class="nc-label">Giriş e-postası</label><input class="nc-input" type="email" id="ncAccEmail" value="' + esc(S.userEmail) + '" autocomplete="username">' +
      '<label class="nc-label">Yeni şifre (değiştirmeyecekseniz boş bırakın)</label><input class="nc-input" type="password" id="ncAccPw1" autocomplete="new-password" maxlength="64">' +
      '<label class="nc-label">Yeni şifre (tekrar)</label><input class="nc-input" type="password" id="ncAccPw2" autocomplete="new-password" maxlength="64">' +
      '<p class="nc-hint">Şifrede uzunluk, harf veya rakam zorunluluğu yoktur.</p>' +
      '<label class="nc-label">Mevcut şifre (onay için)</label><input class="nc-input" type="password" id="ncAccCur" autocomplete="current-password">' +
      '<div id="ncAccErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncAccModal\')">Vazgeç</button><button class="btn btn-primary" id="ncAccSave"><i class="fas fa-save"></i> Kaydet</button></div></div>');
    $('ncAccSave').onclick = async function () {
      var err = $('ncAccErr'); err.textContent = '';
      var email = $('ncAccEmail').value.trim(), p1 = $('ncAccPw1').value, p2 = $('ncAccPw2').value, cur = $('ncAccCur').value;
      if (p1 !== p2) { err.textContent = 'Yeni şifreler aynı değil.'; return; }
      if (!cur) { err.textContent = 'Onay için mevcut şifrenizi yazın.'; return; }
      var emailChanged = email && email.toLowerCase() !== S.userEmail.toLowerCase();
      if (!emailChanged && !p1) { err.textContent = 'Değiştirilecek bir şey yok.'; return; }
      var btn = $('ncAccSave'); btn.disabled = true;
      try {
        var r = await C.callFunction('admin-accounts', { action: 'set_own_account', current_password: cur, email: emailChanged ? email : '', password: p1 || '' });
        // Oturumu yeni bilgilerle tazele
        var s = await adminSignIn(r.email || email, p1 || cur);
        if (!s.error) { C.setToken(s.data.session.access_token); S.userEmail = r.email || email; }
        updateChrome();
        NobetCloud.close('ncAccModal');
        toast('Hesap bilgileri güncellendi' + (emailChanged ? '; yeni giriş e-postası: ' + (r.email || email) : ''), 'ok');
      } catch (e) { err.textContent = C.friendlyError(e); }
      finally { btn.disabled = false; }
    };
    show('ncAccModal');
  }

  function openNewPasswordModal() {
    ensureModal('ncNewPwModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-key" style="color:var(--primary)"></i> Yeni Şifre Belirle</h2></div>' +
      '<label class="nc-label">Yeni şifre (istediğiniz şifre)</label><input class="nc-input" type="password" id="ncNewPw1" autocomplete="new-password">' +
      '<label class="nc-label">Yeni şifre (tekrar)</label><input class="nc-input" type="password" id="ncNewPw2" autocomplete="new-password">' +
      '<div id="ncNewPwErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button class="btn btn-primary" id="ncNewPwSave">Kaydet</button></div></div>');
    $('ncNewPwSave').onclick = async function () {
      var a = $('ncNewPw1').value, b = $('ncNewPw2').value;
      if (a !== b) { $('ncNewPwErr').textContent = 'Şifreler aynı değil.'; return; }
      if (!a) { $('ncNewPwErr').textContent = 'Şifre boş olamaz.'; return; }
      try { await C.callFunction('admin-accounts', { action: 'admin_set_password', password: a }); }
      catch (e) { $('ncNewPwErr').textContent = C.friendlyError(e); return; }
      S.adminCfg = null;
      NobetCloud.close('ncNewPwModal'); toast('Şifreniz güncellendi', 'ok');
    };
    show('ncNewPwModal');
  }

  async function logout() {
    var c = C.getClient();
    teardownRealtime();
    if (c) await c.auth.signOut();
    S.isAdmin = false; S.defs = null;
    closePanels(); updateChrome();
    toast('Çıkış yapıldı');
  }

  // ------------------------------------------------------------------ modal altyapısı
  // Dışına (karartılmış alana) tıklanınca kapanan pencereler. Form pencereleri yazılanlar kaybolmasın diye hariç.
  var CLOSE_ON_OUTSIDE = { ncAdminModal: 1, ncMsgModal: 1, ncCodesModal: 1, ncImportModal: 1 };
  function ensureModal(id, inner) {
    var m = $(id);
    if (!m) {
      m = document.createElement('div'); m.id = id; m.className = 'modal-overlay nc-overlay'; document.body.appendChild(m);
      if (CLOSE_ON_OUTSIDE[id]) {
        // Basış ve bırakış ikisi de dış alanda olmalı (pencere içinden sürükleyip dışarıda bırakınca kapanmasın)
        var downOutside = false;
        m.addEventListener('mousedown', function (e) { downOutside = e.target === m; });
        m.addEventListener('click', function (e) { if (downOutside && e.target === m) m.style.display = 'none'; downOutside = false; });
      }
    }
    if (inner != null) m.innerHTML = inner;
    return m;
  }
  function show(id) { var m = $(id); if (m) m.style.display = 'flex'; }
  function isPanelOpen() { var m = $('ncAdminModal'); return !!(m && m.style.display === 'flex'); }
  function closePanels() { ['ncAdminModal', 'ncMsgModal', 'ncCodesModal', 'ncEditModal'].forEach(function (id) { var m = $(id); if (m) m.style.display = 'none'; }); }

  function requireAdmin(fn) {
    if (S.isAdmin) return fn();
    ensureAdmin(fn);
  }
  // Şifresiz yönetim: yetkiyi sunucuya yeniden sorar; açılamıyorsa nedenini söyler (giriş formu yok)
  async function ensureAdmin(after) {
    var c = C.getClient(); if (!c) return;
    await handleSession((await c.auth.getSession()).data.session);
    if (S.isAdmin) { if (typeof after === 'function') after(); return; }
    try { var st = await C.callFunction('account-public', { action: 'admin_status' }); if (st && st.lock_enabled) { openAdminLogin(after); return; } } catch (e) { /* aşağıdaki uyarı */ }
    alertBox('Yönetici alanı açılamadı', 'Sunucuya ulaşılamadı veya bu tarayıcıda personel hesabıyla oturum açık. İnternet bağlantınızı kontrol edip sayfayı yenileyin.');
  }


  // ------------------------------------------------------------------ Yönetici Ayarları
  // Kullanıcı adı / şifre / "Admin ekranını şifrele". Kilit kapalıyken (varsayılan) admin ekranı şifresiz açılır.
  // Yönetici e-postası yalnızca sunucuda tutulur; şifre yenileme bağlantısı oraya gider.
  async function loadAdminCfg() {
    try { S.adminCfg = await C.callFunction('admin-accounts', { action: 'admin_status' }); }
    catch (e) { S.adminCfg = { error: C.friendlyError(e) }; }
    if (isPanelOpen() && S.tab === 'adminset') renderPanel();
  }
  function renderAdminSettings() {
    var a = S.adminCfg;
    if (!a) { loadAdminCfg(); return '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div>'; }
    if (a.error) return '<div class="nc-warn">' + esc(a.error) + '</div>';
    var b = function (on, icon, text, fn, cls) { return '<button class="btn ' + (cls || 'btn-primary') + '" ' + (on ? '' : 'disabled') + ' onclick="NobetCloud.adm(\'' + fn + '\')"><i class="fas ' + icon + '"></i> ' + text + '</button>'; };
    var ready = !!(a.username && a.has_password);
    var h = '<div class="nc-info"><b>Durum:</b> Kullanıcı adı: <b>' + (a.username ? esc(a.username) : 'yok') + '</b> · Şifre: <b>' + (a.has_password ? 'var' : 'yok') + '</b> · Admin ekranı: <b>' + (a.lock_enabled ? 'şifreli' : 'şifresiz') + '</b></div>';
    h += '<h3 class="nc-h3">Admin ekranı</h3><div class="nc-toolbar">' +
      (a.lock_enabled ? b(true, 'fa-lock-open', 'Admin ekranı şifresini aç', 'lockOff', 'btn-dark') : b(ready, 'fa-lock', 'Admin ekranını şifrele', 'lockOn', 'btn-dark')) +
      (S.userEmail ? b(true, 'fa-sign-out-alt', 'Yönetici oturumunu kapat', 'logout', 'btn-ghost nc-ghost') : '') + '</div>';
    h += '<p class="nc-hint">' + (a.lock_enabled ? 'Admin ekranı şifreli: Admin Paneli açılırken kullanıcı adı ve şifre sorulur.' :
      (ready ? 'Admin ekranı şu an şifresiz açılıyor. "Admin ekranını şifrele"ye basana kadar böyle kalır.' : '"Admin ekranını şifrele", yönetici kullanıcı adı ve şifresi oluşturulunca etkinleşir. O zamana kadar admin ekranı şifresiz açılır.')) + '</p>';
    h += '<h3 class="nc-h3">Yönetici kullanıcı adı</h3><div class="nc-toolbar">' + (a.username
      ? b(true, 'fa-user-edit', 'Yönetici kullanıcı adını değiştir', 'setUser') + b(true, 'fa-user-times', 'Yönetici kullanıcı adı ve şifresini kaldır', 'rmUser', 'nc-red')
      : b(true, 'fa-user-plus', 'Yönetici için kullanıcı adı oluştur', 'setUser')) + '</div>';
    h += '<h3 class="nc-h3">Yönetici şifresi</h3><div class="nc-toolbar">' + (a.has_password
      ? b(true, 'fa-key', 'Yönetici şifresini değiştir', 'setPw') + b(true, 'fa-unlock', 'Yönetici şifresini kaldır', 'rmPw', 'nc-red')
      : b(true, 'fa-key', 'Yönetici için şifre oluştur', 'setPw')) + '</div>';
    h += '<p class="nc-hint"><i class="fas fa-envelope"></i> Şifrenizi unutursanız giriş penceresindeki "Şifremi unuttum" düğmesi, yöneticinin kayıtlı e-posta adresine şifre yenileme bağlantısı gönderir. ' +
      'Şifre yoksa yönetici yalnızca kullanıcı adıyla giriş yapabilir.</p>';
    return h;
  }
  // Basit form penceresi; ok(values) hata fırlatırsa pencerede gösterilir
  function adminForm(title, fields, okText, ok) {
    ensureModal('ncAdmFormModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-user-shield" style="color:var(--primary)"></i> ' + esc(title) + '</h2><span class="close-modal" onclick="NobetCloud.close(\'ncAdmFormModal\')">&times;</span></div>' +
      '<form id="ncAdmForm">' + fields.map(function (f) {
        return '<label class="nc-label">' + esc(f.label) + '</label><input class="nc-input" id="ncAF_' + f.id + '" type="' + (f.type || 'text') + '" autocomplete="' + (f.ac || 'off') + '" autocapitalize="none" spellcheck="false" maxlength="64" value="' + esc(f.value || '') + '">';
      }).join('') + (fields.length ? '' : '<p>' + esc(okText.msg || '') + '</p>') +
      '<div id="ncAdmFormErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button type="button" class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncAdmFormModal\')">Vazgeç</button><button type="submit" class="btn btn-primary" id="ncAdmFormOk">' + esc(okText.text || okText) + '</button></div></form></div>');
    $('ncAdmForm').onsubmit = async function (ev) {
      ev.preventDefault();
      var v = {}; fields.forEach(function (f) { v[f.id] = $('ncAF_' + f.id).value; });
      var btn = $('ncAdmFormOk'); btn.disabled = true; $('ncAdmFormErr').textContent = '';
      try { await ok(v); NobetCloud.close('ncAdmFormModal'); }
      catch (e) { $('ncAdmFormErr').textContent = e && e.message && !e.status ? e.message : C.friendlyError(e); }
      finally { btn.disabled = false; }
    };
    show('ncAdmFormModal');
    setTimeout(function () { var x = fields.length ? $('ncAF_' + fields[0].id) : null; if (x) x.focus(); }, 50);
  }
  function needCurrent() { return !!(S.adminCfg && S.adminCfg.has_password && !S.userEmail); }
  var CUR_FIELD = { id: 'cur', label: 'Mevcut yönetici şifresi (onay için)', type: 'password', ac: 'current-password' };
  async function admCall(action, extra, msg) {
    var r = await C.callFunction('admin-accounts', Object.assign({ action: action }, extra || {}));
    if (r && r.access_token) await adminUseSession(r);
    S.adminCfg = { username: r.username, has_password: r.has_password, lock_enabled: r.lock_enabled };
    renderPanel(); if (msg) toast(msg, 'ok');
  }
  function adm(fn) {
    var a = S.adminCfg || {}, cur = needCurrent() ? [CUR_FIELD] : [];
    if (fn === 'setUser') return adminForm(a.username ? 'Yönetici Kullanıcı Adını Değiştir' : 'Yönetici Kullanıcı Adı Oluştur',
      [{ id: 'u', label: 'Yönetici kullanıcı adı', value: a.username || '', ac: 'username' }].concat(cur), 'Kaydet', function (v) {
        return admCall('admin_set_username', { username: v.u, current_password: v.cur }, 'Yönetici kullanıcı adı kaydedildi');
      });
    if (fn === 'setPw') return adminForm(a.has_password ? 'Yönetici Şifresini Değiştir' : 'Yönetici Şifresi Oluştur',
      cur.concat([{ id: 'p1', label: 'Yeni şifre', type: 'password', ac: 'new-password' }, { id: 'p2', label: 'Yeni şifre (tekrar)', type: 'password', ac: 'new-password' }]), 'Kaydet', function (v) {
        if (!v.p1) throw new Error('Şifre boş olamaz.');
        if (v.p1 !== v.p2) throw new Error('Şifreler aynı değil.');
        return admCall('admin_set_password', { password: v.p1, current_password: v.cur }, 'Yönetici şifresi kaydedildi');
      });
    if (fn === 'rmPw') return adminForm('Yönetici Şifresini Kaldır', cur, { text: 'Şifreyi kaldır', msg: 'Yönetici şifresi kaldırılacak; admin ekranı şifreliyse şifresi de açılır. Devam edilsin mi?' }, function (v) {
      return admCall('admin_remove_password', { current_password: v.cur }, 'Yönetici şifresi kaldırıldı');
    });
    if (fn === 'rmUser') return adminForm('Yönetici Kullanıcı Adı ve Şifresini Kaldır', cur, { text: 'Kaldır', msg: 'Yönetici kullanıcı adı ve şifresi kaldırılacak; admin ekranı şifreliyse şifresi de açılır. Devam edilsin mi?' }, function (v) {
      return admCall('admin_remove_username', { current_password: v.cur }, 'Yönetici kullanıcı adı ve şifresi kaldırıldı');
    });
    if (fn === 'lockOn') return adminForm('Admin Ekranını Şifrele', [{ id: 'pw', label: 'Yönetici şifresi', type: 'password', ac: 'current-password' }],
      { text: 'Şifrele', msg: '' }, function (v) {
        return admCall('admin_set_lock', { enabled: true, password: v.pw }, 'Admin ekranı şifrelendi; bu tarayıcıda yönetici oturumu açıldı');
      });
    if (fn === 'lockOff') return adminForm('Admin Ekranı Şifresini Aç', [], { text: 'Şifreyi aç', msg: 'Admin ekranı yeniden şifresiz açılacak. Devam edilsin mi?' }, function () {
      return admCall('admin_set_lock', { enabled: false }, 'Admin ekranı şifresiz açılıyor');
    });
    if (fn === 'logout') return logout();
  }
  async function adminUseSession(r) {
    var c = C.getClient();
    var s = await c.auth.setSession({ access_token: r.access_token, refresh_token: r.refresh_token });
    if (s.error) throw s.error;
    C.setToken(r.access_token);
    await handleSession(s.data.session);
  }
  // Admin ekranı şifreliyken: kullanıcı adı + şifre (şifre yoksa yalnızca kullanıcı adı) ve "Şifremi unuttum"
  function openAdminLogin(after) {
    ensureModal('ncAdmLoginModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-user-shield" style="color:var(--primary)"></i> Yönetici Girişi</h2><span class="close-modal" onclick="NobetCloud.close(\'ncAdmLoginModal\')">&times;</span></div>' +
      '<form id="ncAdmLoginForm" autocomplete="on"><label class="nc-label">Kullanıcı adı</label><input class="nc-input" id="ncAdmUser" autocomplete="username" autocapitalize="none" spellcheck="false" required>' +
      '<label class="nc-label">Şifre</label><input class="nc-input" type="password" id="ncAdmPw" autocomplete="current-password">' +
      '<div id="ncAdmErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button type="button" class="btn btn-ghost nc-ghost" id="ncAdmForgot">Şifremi unuttum</button><button type="submit" class="btn btn-primary" id="ncAdmGo"><i class="fas fa-sign-in-alt"></i> Giriş</button></div></form></div>');
    var err = $('ncAdmErr');
    $('ncAdmLoginForm').onsubmit = async function (ev) {
      ev.preventDefault(); err.textContent = ''; err.style.color = '';
      var btn = $('ncAdmGo'); btn.disabled = true;
      try {
        var r = await C.callFunction('account-public', { action: 'admin_login', username: C.normalizeUsername($('ncAdmUser').value), password: $('ncAdmPw').value });
        await adminUseSession(r);
        $('ncAdmPw').value = '';
        NobetCloud.close('ncAdmLoginModal');
        if (S.isAdmin) { toast('Yönetici girişi yapıldı', 'ok'); if (typeof after === 'function') after(); }
      } catch (e) { err.textContent = C.friendlyError(e); }
      finally { btn.disabled = false; }
    };
    $('ncAdmForgot').onclick = async function () {
      var u = C.normalizeUsername($('ncAdmUser').value);
      if (!u) { err.style.color = ''; err.textContent = 'Önce yönetici kullanıcı adınızı yazın.'; return; }
      try {
        var r = await C.callFunction('account-public', { action: 'admin_forgot', username: u, redirect_to: location.origin + location.pathname });
        err.style.color = '#166534'; err.textContent = r.message || 'Şifre yenileme bağlantısı gönderildi.';
      } catch (e) { err.style.color = ''; err.textContent = C.friendlyError(e); }
    };
    show('ncAdmLoginModal');
    setTimeout(function () { var x = $('ncAdmUser'); if (x) x.focus(); }, 50);
  }

  // ------------------------------------------------------------------ YÖNETİM PANELİ
  // Admin Paneli şifresiz açılır (kullanıcı kararı, 2026-11-27).
  function openAdminPanel(tab) {
    if (!C.configured) { alertBox('Bağlantı yok', 'Supabase bağlantısı henüz yapılandırılmadı.'); return; }
    setUnlocked(); updateChrome();
    if (!S.isAdmin) { ensureAdmin(function () { openAdminPanel(tab); }); return; }
    if (tab) S.tab = tab;
    ensureModal('ncAdminModal', '<div class="modal-content nc-modal-lg">' +
      '<div class="modal-header"><h2><i class="fas fa-user-shield" style="color:var(--primary)"></i> Admin Paneli</h2>' +
      '<div class="nc-head-right"><span class="nc-sync"><button class="nc-copylink" type="button" title="Personel giriş adresini kopyala" onclick="NobetCloud.copyStaffUrl()"><i class="fas fa-copy"></i></button> Personel giriş adresi:<a href="personel.html" target="_blank" rel="noopener">personel.html</a></span><button type="button" id="ncBellBtn" class="nc-bell" onclick="NobetCloud.togglePush()" title="Bildirimler"><i class="fas fa-bell-slash"></i> Bildirimler</button><button type="button" id="ncNotifySetBtn" class="nc-bell" onclick="NobetCloud.openNotifySettings()" title="Hangi durumlarda bildirim geleceğini seçin"><i class="fas fa-sliders-h"></i> Bildirim Ayarları</button><span id="ncSyncStatus" class="nc-sync"></span><span class="close-modal" onclick="NobetCloud.close(\'ncAdminModal\')">&times;</span></div></div>' +
      '<div class="nc-tabs" id="ncTabs"></div><div id="ncPanelBody"></div>' +
      '</div>');
    setStatus(S.status);
    refreshAdminBell();
    updateChrome();
    show('ncAdminModal');
    if (!S.defs) fetchDefinitions(); else renderPanel();
  }

  var TABS = [
    ['assistants', 'fa-user-md', 'Asistanlar'],
    ['special', 'fa-star', 'Özellikli Birimler'],
    ['work', 'fa-briefcase', 'Görev Yerleri'],
    ['joker', 'fa-sort-amount-down', 'Joker Öncelik Sıralaması'],
    ['rules', 'fa-map-marker-alt', 'Nöbet Yerleri ve Jokerler'],
    ['backup', 'fa-file-export', 'Yedekleme'],
    ['audit', 'fa-history', 'Değişiklik Kaydı'],
    ['archive', 'fa-archive', 'Eski Nöbet Kayıtları'],
    ['adminset', 'fa-user-shield', 'Yönetici Ayarları'],
    ['ideas', 'fa-lightbulb', 'Geliştirme Fikirleri']
  ];
  // Üst düzey düğmeler; birden çok alt sekmesi olanlar içte ikinci bir sıra gösterir
  var GROUPS = [
    ['assistants', 'fa-user-md', 'Asistanlar', ['assistants']],
    ['places', 'fa-map-marked-alt', 'Çalışma ve Nöbet Yerleri', ['special', 'work', 'rules', 'joker']],
    ['settings', 'fa-cog', 'Ayarlar', ['backup', 'audit', 'archive', 'adminset', 'ideas']]
  ];
  var GROUP_LAST = {};
  function groupOf(leaf) { for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i][3].indexOf(leaf) >= 0) return GROUPS[i]; return GROUPS[0]; }
  function leafLabel(id) { for (var i = 0; i < TABS.length; i++) if (TABS[i][0] === id) return TABS[i]; return null; }

  // ---- Nöbet yerleri (1. Ayarlar → Nöbet Yerleri) ve Joker sayısı (3. Çalışma Yerleri → Joker kutucukları)
  var JOKER_LABELS = { j2: '2. Joker', j3: '3. Joker', j4: '4. Joker', j5: 'İzin Jokeri' };
  var JOKER_EXTRA_MAX = 7; // 5.–11. Joker (iç numara j6–j12; j5 = İzin Jokeri)
  function jkLabel(k) { var id = +String(k).slice(1); return id === 5 ? 'İzin Jokeri' : (id >= 6 ? id - 1 : id) + '. Joker'; }
  function jkExtra(r) { return Math.max(0, Math.min(JOKER_EXTRA_MAX, parseInt(r.jokers.extra, 10) || 0)); }
  function jkExtraKeys(r) { var a = []; for (var i = 0; i < jkExtra(r); i++) a.push('j' + (6 + i)); return a; }
  function rulesNow() {
    var r = (S.defs && S.defs.app_rules) || currentRules() || { duty_places: [], jokers: {} };
    return JSON.parse(JSON.stringify({ duty_places: r.duty_places || [], jokers: r.jokers || {} }));
  }
  function renderRules() {
    var r = rulesNow(), n = r.duty_places.length;
    var jkBox = function (k) { return '<label class="nc-check nc-jk"><input type="checkbox" ' + (r.jokers[k] ? 'checked' : '') + ' onchange="NobetCloud.rulesJoker(\'' + k + '\', this.checked)"> ' + jkLabel(k) + '</label>'; };
    var h = '<div class="nc-info">Bu ayarlar uygulamadaki <b>1. Ayarlar → Nöbet Yerleri</b> penceresi ve <b>3. Çalışma Yerleri</b> sayfasındaki Joker kutucuklarıyla aynıdır. ' +
      'Nereden değiştirirseniz değiştirin diğer yerde ve diğer bilgisayarlarda otomatik güncellenir.</div>';
    h += '<h3 class="nc-h3">Nöbet Yerleri <span class="nc-count">' + n + '</span></h3>';
    h += '<div class="nc-toolbar"><input class="nc-input" id="ncNewPlace" placeholder="Yeni nöbet yeri adı" onkeydown="if(event.key===\'Enter\')NobetCloud.rulesAdd()">' +
      '<button class="btn btn-success" onclick="NobetCloud.rulesAdd()"><i class="fas fa-plus"></i> Ekle</button></div>';
    h += '<div class="nc-list">' + r.duty_places.map(function (p, i) {
      return '<div class="nc-item"><span class="nc-arrows"><button ' + (i === 0 ? 'disabled' : '') + ' onclick="NobetCloud.rulesMove(' + i + ',-1)"><i class="fas fa-chevron-up"></i></button>' +
        '<button ' + (i === n - 1 ? 'disabled' : '') + ' onclick="NobetCloud.rulesMove(' + i + ',1)"><i class="fas fa-chevron-down"></i></button></span>' +
        '<span class="nc-name">' + esc(p) + '</span><span class="nc-actions">' +
        (n > 1 ? '<button title="Kaldır" class="danger" onclick="NobetCloud.rulesDel(' + i + ')"><i class="fas fa-trash"></i></button>' : '') + '</span></div>';
    }).join('') + '</div>';
    h += '<h3 class="nc-h3">Jokerler</h3><p class="nc-hint">1. Joker her zaman açıktır. Açık olan Jokerler 3. Çalışma Yerleri sayfasında görünür; oradan ve 6. Joker sayfasından da eklenip çıkarılabilir, hepsi birlikte güncellenir.</p><div class="nc-toolbar">' +
      ['j2', 'j3', 'j4'].map(jkBox).join('') +
      jkExtraKeys(r).map(function (k) {
        return '<span class="nc-check nc-jk nc-jkx">' + jkLabel(k) + '<button type="button" title="Bu Jokeri kaldır" onclick="NobetCloud.rulesDelJoker(' + k.slice(1) + ')"><i class="fas fa-times"></i></button></span>';
      }).join('') + jkBox('j5') +
      (jkExtra(r) < JOKER_EXTRA_MAX ? '<button class="btn btn-success" onclick="NobetCloud.rulesAddJoker()"><i class="fas fa-plus"></i> Joker Ekle</button>' : '') + '</div>';
    return h;
  }
  async function saveRulesFromPanel(next) {
    if (!(await writeRules(next))) { alertBox('Kaydedilemedi', 'Ayar başka bir oturumda değiştirildi veya sunucuya ulaşılamadı; güncel hâli yüklendi.'); renderPanel(); return; }
    S._applyingRules = true;
    try { if (typeof window.__nobetApplyRules === 'function') window.__nobetApplyRules(next); } finally { S._applyingRules = false; }
    toast('Kaydedildi', 'ok'); renderPanel();
  }
  function rulesAdd() {
    var inp = $('ncNewPlace'); var name = titleCaseTR(inp && inp.value);
    if (!name) return;
    var r = rulesNow();
    if (name === 'Refakatçi' || r.duty_places.some(function (p) { return lc(p) === lc(name); })) { alertBox('Eklenemedi', 'Bu nöbet yeri zaten var.'); return; }
    r.duty_places.push(name); saveRulesFromPanel(r);
  }
  function rulesMove(i, dir) {
    var r = rulesNow(), j = i + dir; if (j < 0 || j >= r.duty_places.length) return;
    r.duty_places.splice(j, 0, r.duty_places.splice(i, 1)[0]); saveRulesFromPanel(r);
  }
  function rulesDel(i) {
    var r = rulesNow(), name = r.duty_places[i]; if (!name) return;
    confirmBox('Nöbet Yerini Kaldır', name + ' nöbet yeri kaldırılacak. Uygulamadaki "Nöbet Yerleri" penceresinden silmekle aynıdır: bu yerin kotaları tüm asistanlardan kaldırılır ve oluşturulmuş nöbet listesi sonuçları sıfırlanır. Devam edilsin mi?', function () {
      r.duty_places.splice(i, 1); saveRulesFromPanel(r);
    });
  }
  function rulesJoker(k, v) { var r = rulesNow(); r.jokers[k] = !!v; saveRulesFromPanel(r); }
  // Sıradaki kapalı Joker açılır; hepsi açıksa yeni bir Joker (5., 6. ...) eklenir.
  function rulesAddJoker() {
    var r = rulesNow(), off = ['j2', 'j3', 'j4'].filter(function (k) { return !r.jokers[k]; })[0];
    delete r.jokers.removed;
    if (off) { r.jokers[off] = true; saveRulesFromPanel(r); return; }
    var n = jkExtra(r); if (n >= JOKER_EXTRA_MAX) { alertBox('Eklenemedi', 'En fazla ' + (4 + JOKER_EXTRA_MAX) + ' Joker (İzin Jokeri hariç) eklenebilir.'); return; }
    r.jokers.extra = n + 1; r.jokers['j' + (6 + n)] = true; saveRulesFromPanel(r);
  }
  // Ek Joker (5., 6. ...) tamamen kaldırılır; sonrakiler bir sıra yukarı kayar, sayı azalır.
  function rulesDelJoker(id) {
    var r = rulesNow(), n = jkExtra(r); id = +id; if (id < 6 || id > 5 + n) return;
    var who = ''; try { who = typeof window.jokerSelName === 'function' ? window.jokerSelName(id) : ''; } catch (e) {}
    var go = function () {
      for (var k = id; k < 5 + n; k++) r.jokers['j' + k] = true;
      delete r.jokers['j' + (5 + n)];
      r.jokers.extra = n - 1; r.jokers.removed = id;
      if (!r.jokers.extra) delete r.jokers.extra;
      saveRulesFromPanel(r);
    };
    if (who) confirmBox('Joker Kaldır', who + ', "' + jkLabel('j' + id) + '" görevinden çıkarılacak ve bu Joker alanı kaldırılacak. Joker listesi yeniden hesaplanır. Devam edilsin mi?', go); else go();
  }

  // Uygulamanın kendi Dışa Aktar / İçe Aktar işlevleri (exportSettings / importSettings, index.html)
  // Eşitleme sırasında yerine başka kopya yüklenen hâlin yedeği (İçe Aktar ile geri yüklenebilir dosya olarak indirilir)
  function syncBackupHtml() {
    var b = null; try { b = JSON.parse(localStorage.getItem(SYNC_BACKUP_KEY) || 'null'); } catch (e) {}
    var info = '<p class="nc-hint" style="margin-top:10px"><i class="fas fa-sync-alt"></i> Nöbet verisi bilgisayarlar arasında Supabase üzerinden otomatik eşitlenir. Bir bilgisayarda yapılan değişiklik diğerlerinde de görünür.</p>';
    if (!b || !b.data) return info;
    return info + '<div class="nc-toolbar"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.downloadSyncBackup()"><i class="fas fa-history"></i> Eşitleme yedeğini indir (' + esc(C.fmtDateTime(b.at)) + ' · ' + esc(b.label || '') + ')</button></div>' +
      '<p class="nc-hint">Bu bilgisayardaki önceki hâl, başka bir kopya yüklenmeden önce burada saklandı. İndirdiğiniz dosyayı "İçe Aktar" ile geri yükleyebilirsiniz.</p>';
  }
  function downloadSyncBackup() {
    var b = null; try { b = JSON.parse(localStorage.getItem(SYNC_BACKUP_KEY) || 'null'); } catch (e) {}
    if (!b || !b.data) return;
    var blob = new Blob([JSON.stringify({ __nobetAyar: true, zaman: Date.parse(b.at) || Date.now(), veri: b.data }, null, 2)], { type: 'application/json' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'nobet_esitleme_yedegi_' + String(b.at || '').slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 200);
  }
  function refreshAdminBell() {
    var b = $('ncBellBtn'); if (!b) return;
    if (!(C.push && (C.push.supported() || C.push.isIos()))) { b.style.display = 'none'; return; }
    C.push.heal('admin').then(function () { return C.push.status('admin'); }).then(function (on) {
      b.innerHTML = '<i class="fas ' + (on ? 'fa-bell' : 'fa-bell-slash') + '"></i> Bildirimler ' + (on ? 'açık' : 'kapalı');
      b.classList.toggle('on', !!on);
    });
  }

  // ------------------------------------------------------------------ Eski Nöbet Kayıtları (duty_archive)
  // Her ay için nöbet listesi, görev yerleri listesi ve nöbet istekleri listesinin ayrı kopyası Supabase'te tutulur.
  // Programdan / dönemlerden silinse bile bu kopya kalır; yalnızca Ayarlar → Yedekleme → Eski Nöbet Kayıtları'ndan silinir.
  var ARCH_KINDS = [['schedule', 'Nöbet Listesi', 'fa-calendar-alt'], ['workplaces', 'Görev Yerleri Listesi', 'fa-briefcase'], ['requests', 'Nöbet İstekleri Listesi', 'fa-envelope-open-text']];
  var ARCH_TABLE_CSS = 'body{font-family:Arial,Helvetica,sans-serif;color:#000}h1{font-size:11pt;margin:0 0 3mm;color:#1e3a8a}' +
    'table{border-collapse:collapse;width:100%;font-size:8.5pt}th,td{border:0.3mm solid #94a3b8;padding:1mm 1.5mm;vertical-align:top}th{background:#e2e8f0}' +
    'select,input,button{display:none}';
  var archHash = {};
  function archLabel(kind) { var k = ARCH_KINDS.find(function (x) { return x[0] === kind; }); return k ? k[1] : kind; }
  function monthTitleOf(key) { var p = String(key).split('-'); return C.TR_MONTHS[+p[1] - 1] + ' ' + p[0]; }
  function strHash(t) { var h = 0; for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return h + ':' + t.length; }
  async function archivePut(monthKey, kind, html, css) {
    if (!S.isAdmin || !C.configured || !html || !/^\d{4}-\d{2}$/.test(monthKey || '')) return;
    var k = monthKey + '|' + kind, hh = strHash(html);
    if (archHash[k] === hh) return; // değişmediyse yazılmaz
    var r = await C.getClient().from('duty_archive').upsert({
      month_key: monthKey, kind: kind, source: 'auto', title: monthTitleOf(monthKey) + ' ' + archLabel(kind), html: html, css: css || null, updated_at: new Date().toISOString()
    }, { onConflict: 'month_key,kind,source' });
    if (r.error) { console.warn('Eski nöbet kaydı yazılamadı:', r.error); return; }
    archHash[k] = hh;
    if (S.archList) S.archList = null; // liste açıksa yenilensin
  }
  // Programdaki güncel nöbet listesi ve görev yerleri listesi (o ayın kopyası güncellenir; boşsa dokunulmaz)
  /* global dates, schedule, jokerSchedule */
  function appMonthKey() {
    var d = (typeof dates !== 'undefined' && Array.isArray(dates)) ? dates : [];
    var cnt = {}, best = null;
    d.forEach(function (x) { var k = String((x && x.str) || '').slice(0, 7); if (/^\d{4}-\d{2}$/.test(k)) cnt[k] = (cnt[k] || 0) + 1; });
    Object.keys(cnt).forEach(function (k) { if (!best || cnt[k] > cnt[best]) best = k; });
    return best;
  }
  function archiveAppSoon() { clearTimeout(S._archT); S._archT = setTimeout(archiveApp, 5000); }
  function archiveApp() {
    try {
      var mk = appMonthKey(); if (!mk) return;
      if (typeof schedule !== 'undefined' && Array.isArray(schedule) && schedule.length) {
        var t = $('resTable');
        if (t && t.innerHTML.trim()) archivePut(mk, 'schedule', '<h1>' + esc(monthTitleOf(mk) + ' Nöbet Listesi') + '</h1><table class="res-table">' + t.innerHTML + '</table>', ARCH_TABLE_CSS);
      }
      if (typeof jokerSchedule !== 'undefined' && Array.isArray(jokerSchedule) && jokerSchedule.length && typeof window.generateReadOnlyJokerTable === 'function') {
        var w = window.generateReadOnlyJokerTable();
        if (w && w.trim()) archivePut(mk, 'workplaces', '<h1>' + esc(monthTitleOf(mk) + ' Görev Yerleri Listesi') + '</h1>' + w, ARCH_TABLE_CSS);
      }
      pcRecordMonth(mk); // Görev Yeri Sayacı: bu ayın görev yerleri
    } catch (e) { console.warn('Eski nöbet kaydı hazırlanamadı:', e); }
  }
  // Bir dönemin istek listesi (çıktıdaki tabloyla aynı)
  async function archiveRequestsFor(period, rows) {
    if (!period || !period.start_date) return;
    var M = S.msg, keep = { periodId: M.periodId, rows: M.rows, filter: M.filter, search: M.search }, out = null;
    M.periodId = period.id; M.rows = rows || []; M.filter = 'all'; M.search = '';
    try { out = msgExport('archive'); } catch (e) { console.warn(e); }
    finally { M.periodId = keep.periodId; M.rows = keep.rows; M.filter = keep.filter; M.search = keep.search; }
    if (out) await archivePut(String(period.start_date).slice(0, 7), 'requests', out.html, out.css);
  }

  var ARCH_BUCKET = 'duty-archive';
  var ARCH_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.html,.htm';
  async function loadArchiveList() {
    var r = await C.getClient().from('duty_archive').select('id,month_key,kind,source,title,updated_at,file_path,file_name,file_type,file_size').order('month_key', { ascending: false });
    S.archList = r.error ? { error: C.friendlyError(r.error) } : (r.data || []);
    S.archSel = S.archSel || {};
    if (isPanelOpen() && S.tab === 'archive') renderPanel();
  }
  var ARCH_INFO = 'Her ayın nöbet listesi, görev yerleri listesi ve nöbet istekleri listesi burada ayrıca saklanır. ' +
    'Programdan veya istek dönemlerinden silinse bile burada kalır; yalnızca bu ekrandan (onayla) silinir. ' +
    'Program kaydedildikçe ve istekler görüntülendikçe o ayın kaydı kendiliğinden güncellenir. ' +
    '"Karşıya Yükle" ile bilgisayarınızdan PDF, Word, Excel veya resim olarak liste ekleyebilirsiniz (en fazla 20 MB); ' +
    'aynı ay ve liste için yeniden yüklerseniz onay sorulup yenisiyle değiştirilir.';
  function renderArchiveTab() {
    // Sağ üstte: italik "i" (üzerine gelince / telefonda dokununca açıklama) ve "Karşıya Yükle"
    var h = '<div class="nc-arch-top"><span class="nc-arch-info" onmouseenter="NobetCloud.archTipPlace()"><button type="button" class="nc-arch-i" aria-label="Bilgi" onclick="NobetCloud.archInfo(event)">i</button>' +
      '<span class="nc-arch-tip" id="ncArchTip" role="tooltip"><button type="button" class="nc-arch-tipx" aria-label="Kapat" onclick="NobetCloud.archInfo(event,false)">&times;</button>' + esc(ARCH_INFO) + '</span></span>' +
      '<button class="btn btn-primary" onclick="NobetCloud.archUploadOpen()"><i class="fas fa-cloud-upload-alt"></i> Karşıya Yükle</button></div>';
    if (!S.archList) { loadArchiveList(); return h + '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div>'; }
    if (S.archList.error) return h + '<div class="nc-warn">' + esc(S.archList.error) + '</div>';
    var months = {}; S.archList.forEach(function (x) { (months[x.month_key] = months[x.month_key] || []).push(x); });
    var keys = Object.keys(months).sort().reverse();
    if (!keys.length) return h + '<div class="nc-empty">Henüz kayıt yok. Nöbet listesi oluşturuldukça, istekler görüntülendikçe veya dosya yüklendikçe ay başlıkları burada açılır.</div>';
    // 12 aydan fazlaysa önce yıllar
    var years = []; keys.forEach(function (k) { var y = k.slice(0, 4); if (years.indexOf(y) < 0) years.push(y); });
    var byYear = keys.length > 12;
    if (!byYear || years.indexOf(S.archYear) < 0) { if (!byYear) S.archYear = null; else if (S.archYear) S.archYear = null; }
    if (byYear && !S.archYear) {
      return h + '<div class="nc-toolbar">' + years.map(function (y) {
        var n = keys.filter(function (k) { return k.slice(0, 4) === y; }).length;
        return '<button class="btn btn-dark" onclick="NobetCloud.archYear(\'' + y + '\')"><i class="fas fa-folder"></i> ' + y + ' <span class="nc-count" style="background:#fff;color:#0f172a">' + n + ' ay</span></button>';
      }).join('') + '</div>';
    }
    var shown = byYear ? keys.filter(function (k) { return k.slice(0, 4) === S.archYear; }) : keys;
    var shownItems = []; shown.forEach(function (k) { shownItems = shownItems.concat(months[k]); });
    var nSel = shownItems.filter(function (x) { return S.archSel[x.id]; }).length;
    h += '<div class="nc-toolbar">' + (byYear ? '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.archYear(null)"><i class="fas fa-arrow-left"></i> Yıllar</button><b style="align-self:center">' + esc(S.archYear) + '</b>' : '') +
      '<label class="nc-check" style="margin:0"><input type="checkbox" ' + (nSel && nSel === shownItems.length ? 'checked' : '') + ' onchange="NobetCloud.archSelAll(this.checked)"> Tümünü seç</label>' +
      '<button class="btn nc-red" ' + (nSel ? '' : 'disabled') + ' onclick="NobetCloud.archDelete()"><i class="fas fa-trash"></i> Seçilenleri sil (' + nSel + ')</button></div>';
    shown.forEach(function (mk) {
      var items = months[mk].slice().sort(function (a, b) { return ARCH_KINDS.findIndex(function (k) { return k[0] === a.kind; }) - ARCH_KINDS.findIndex(function (k) { return k[0] === b.kind; }) || (a.source < b.source ? -1 : 1); });
      h += '<div class="nc-item" style="flex-wrap:wrap;align-items:center"><span class="nc-name" style="min-width:110px">' + esc(monthTitleOf(mk)) + '</span><span style="display:flex;flex-wrap:wrap;gap:6px;flex:1">' +
        items.map(function (it) {
          var k = ARCH_KINDS.find(function (x) { return x[0] === it.kind; }) || ['', it.kind, 'fa-file'];
          var up = it.source === 'upload';
          return '<span class="nc-archit"><input type="checkbox" ' + (S.archSel[it.id] ? 'checked' : '') + ' onchange="NobetCloud.archSel(\'' + it.id + '\',this.checked)" title="Seç">' +
            '<button class="btn ' + (up ? 'btn-dark' : 'btn-primary') + '" style="padding:6px 10px;font-size:.8rem" title="' + esc((up ? 'Yüklenen dosya: ' + (it.file_name || '') + ' · ' : '') + 'Son güncelleme: ' + C.fmtDateTime(it.updated_at)) + '" onclick="NobetCloud.archOpen(\'' + it.id + '\')">' +
            '<i class="fas ' + (up ? 'fa-paperclip' : k[2]) + '"></i> ' + esc(k[1]) + (up ? ' (yüklenen)' : '') + '</button></span>';
        }).join('') + '</span><span class="nc-actions"><button title="Bu ayın tüm kayıtlarını sil" class="danger" onclick="NobetCloud.archDelete(\'' + mk + '\')"><i class="fas fa-trash"></i></button></span></div>';
    });
    return h;
  }
  function archUploadOpen() {
    var now = new Date(), defMonth = S.archUpMonth || (now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0'));
    ensureModal('ncArUpModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-cloud-upload-alt" style="color:#2563eb"></i> Bilgisayardan liste yükle</h2><span class="close-modal" onclick="NobetCloud.close(\'ncArUpModal\')">&times;</span></div>' +
      '<label class="nc-label">Ay</label><input class="nc-input" type="month" id="ncArUpMonth" value="' + esc(defMonth) + '">' +
      '<label class="nc-label">Liste</label><select class="nc-input" id="ncArUpKind">' + ARCH_KINDS.map(function (k) { return '<option value="' + k[0] + '"' + (S.archUpKind === k[0] ? ' selected' : '') + '>' + esc(k[1]) + '</option>'; }).join('') + '</select>' +
      '<label class="nc-label">Dosya (PDF, Word, Excel, resim)</label><input class="nc-input" type="file" id="ncArUpFile" accept="' + ARCH_ACCEPT + '">' +
      '<p class="nc-hint">Aynı ay ve liste için daha önce dosya yüklendiyse onay sorulup yenisiyle değiştirilir. En fazla 20 MB.</p>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncArUpModal\')">Vazgeç</button><button class="btn btn-success" id="ncArUpGo" onclick="NobetCloud.archUpload()"><i class="fas fa-cloud-upload-alt"></i> Yükle</button></div></div>');
    show('ncArUpModal');
  }
  // "i" açıklaması: bilgisayarda fare üzerindeyken (CSS), telefonda dokununca açılır; boş alana veya ×'e dokununca kapanır
  // Açıklama kutusu panelin kenarında kesilmesin: ekrana göre konumlanır
  function archTipPlace() {
    var tip = $('ncArchTip'), btn = document.querySelector('.nc-arch-i'); if (!tip || !btn) return;
    var r = btn.getBoundingClientRect(), w = Math.min(360, window.innerWidth * 0.82);
    tip.style.width = w + 'px';
    tip.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
    tip.style.top = (r.bottom + 8) + 'px';
  }
  function archInfo(ev, open) {
    if (ev) ev.stopPropagation();
    var tip = $('ncArchTip'); if (!tip) return;
    if (open === false) { tip.classList.remove('open'); return; }
    if (!isTouchDevice()) return;
    archTipPlace(); tip.classList.toggle('open');
  }
  document.addEventListener('click', function (e) {
    var tip = document.getElementById('ncArchTip');
    if (tip && tip.classList.contains('open') && !tip.contains(e.target)) tip.classList.remove('open');
  });
  async function archUpload() {
    var mon = ($('ncArUpMonth') || {}).value, kind = ($('ncArUpKind') || {}).value, fi = $('ncArUpFile'), f = fi && fi.files && fi.files[0];
    S.archUpMonth = mon; S.archUpKind = kind;
    if (!/^\d{4}-\d{2}$/.test(mon || '')) { alertBox('Yükleme', 'Önce ayı seçin.'); return; }
    if (!f) { alertBox('Yükleme', 'Önce bilgisayarınızdan bir dosya seçin.'); return; }
    if (f.size > 20 * 1024 * 1024) { alertBox('Yükleme', 'Dosya 20 MB\'tan büyük olamaz.'); return; }
    if (!/\.(pdf|docx?|xlsx?|jpe?g|png|html?)$/i.test(f.name)) { alertBox('Yükleme', 'Desteklenen dosyalar: PDF, Word, Excel, JPG, PNG, HTML.'); return; }
    var list = Array.isArray(S.archList) ? S.archList : [];
    var old = list.find(function (x) { return x.month_key === mon && x.kind === kind && x.source === 'upload'; });
    var go = async function () {
      var c = C.getClient(), ext = (f.name.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
      var path = mon + '/' + kind + '/' + Date.now() + ext;
      var up = await c.storage.from(ARCH_BUCKET).upload(path, f, { contentType: f.type || 'application/octet-stream', upsert: false });
      if (up.error) { alertBox('Yüklenemedi', C.friendlyError(up.error)); return; }
      var r = await c.from('duty_archive').upsert({ month_key: mon, kind: kind, source: 'upload', title: monthTitleOf(mon) + ' ' + archLabel(kind) + ' (yüklenen)',
        html: null, css: null, file_path: path, file_name: f.name.slice(0, 300), file_type: (f.type || '').slice(0, 200), file_size: f.size, updated_at: new Date().toISOString() }, { onConflict: 'month_key,kind,source' });
      if (r.error) { await c.storage.from(ARCH_BUCKET).remove([path]); alertBox('Yüklenemedi', C.friendlyError(r.error)); return; }
      if (old && old.file_path && old.file_path !== path) await c.storage.from(ARCH_BUCKET).remove([old.file_path]);
      toast(monthTitleOf(mon) + ' ' + archLabel(kind) + ' yüklendi', 'ok');
      if (fi) fi.value = '';
      NobetCloud.close('ncArUpModal');
      if (S.archYear && S.archYear !== mon.slice(0, 4)) S.archYear = mon.slice(0, 4);
      await loadArchiveList();
    };
    if (old) confirmBox('Dosyayı Değiştir', monthTitleOf(mon) + ' ' + archLabel(kind) + ' için daha önce yüklenen "' + (old.file_name || '') + '" dosyası yenisiyle değiştirilecek. Devam edilsin mi?', go);
    else go();
  }
  async function archOpen(id) {
    var r = await C.getClient().from('duty_archive').select('*').eq('id', id).maybeSingle();
    if (r.error || !r.data) { alertBox('Açılamadı', r.error ? C.friendlyError(r.error) : 'Kayıt bulunamadı.'); return; }
    var x = r.data, blob = null;
    ensureModal('ncArchModal', '<div class="modal-content nc-modal-lg">' +
      '<div class="modal-header"><h2><i class="fas fa-archive" style="color:var(--primary)"></i> ' + esc(x.title) + '</h2><span class="close-modal" onclick="NobetCloud.close(\'ncArchModal\')">&times;</span></div>' +
      '<p class="nc-hint">' + (x.source === 'upload' ? 'Yüklenen dosya: ' + esc(x.file_name || '') + ' · ' : '') + 'Son güncelleme: ' + esc(C.fmtDateTime(x.updated_at)) + '</p>' +
      '<div class="nc-toolbar"><button class="btn btn-primary" id="ncArchPrint"><i class="fas ' + (x.source === 'upload' ? 'fa-download' : 'fa-print') + '"></i> ' + (x.source === 'upload' ? 'İndir / Paylaş' : 'Yazdır / Paylaş') + '</button>' +
      '<button class="btn nc-red" id="ncArchDel"><i class="fas fa-trash"></i> Bu kaydı sil</button></div>' +
      '<div id="ncArchBody" style="overflow:auto;max-height:65vh;border:1px solid #e2e8f0;border-radius:10px;padding:8px;background:#fff"></div></div>');
    var body = $('ncArchBody');
    $('ncArchDel').onclick = function () { archDelete(null, x); };
    show('ncArchModal');
    if (x.source !== 'upload') {
      body.innerHTML = '<style>' + scopeCss(x.css || ARCH_TABLE_CSS, '#ncArchBody') + '</style>' + (x.html || ''); // çıktıdaki biçimle aynı
      body.querySelectorAll('select,input,button').forEach(function (el) { el.disabled = true; });
      $('ncArchPrint').onclick = function () { printDoc(x.title, x.css || ARCH_TABLE_CSS, x.html || ''); };
      return;
    }
    body.innerHTML = '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Dosya açılıyor…</div>';
    var d = await C.getClient().storage.from(ARCH_BUCKET).download(x.file_path);
    if (d.error || !d.data) { body.innerHTML = '<div class="nc-warn">Dosya okunamadı: ' + esc(d.error ? C.friendlyError(d.error) : '') + '</div>'; return; }
    blob = d.data;
    var url = URL.createObjectURL(blob), type = x.file_type || blob.type || '';
    if (/^image\//.test(type)) body.innerHTML = '<img src="' + url + '" alt="" style="max-width:100%;height:auto;display:block;margin:auto">';
    else if (/pdf/.test(type)) body.innerHTML = '<iframe src="' + url + '" style="width:100%;height:62vh;border:0"></iframe>';
    else if (/html/.test(type)) { var tx = await blob.text(); body.innerHTML = '<iframe sandbox="" style="width:100%;height:62vh;border:0"></iframe>'; body.querySelector('iframe').srcdoc = tx; }
    else body.innerHTML = '<div class="nc-empty"><i class="fas fa-file"></i> ' + esc(x.file_name || 'Dosya') + '<br>Bu dosya türü burada gösterilemiyor; "İndir / Paylaş" ile açın.</div>';
    $('ncArchPrint').onclick = function () { deliverFile(blob, x.file_name || 'dosya', type); };
  }
  function archDelete(monthKey, one) {
    var list = Array.isArray(S.archList) ? S.archList : [];
    var targets = one ? [one] : monthKey ? list.filter(function (x) { return x.month_key === monthKey; })
                              : list.filter(function (x) { return S.archSel && S.archSel[x.id]; });
    if (!targets.length) return;
    var names = targets.map(function (x) { return '• ' + x.title; }).join('\n');
    confirmBox(targets.length > 1 ? 'Eski Nöbet Kayıtlarını Sil' : 'Eski Nöbet Kaydını Sil',
      'Aşağıdaki kayıt' + (targets.length > 1 ? 'lar' : '') + ' Eski Nöbet Kayıtları\'ndan KALICI olarak silinecek (yüklenen dosyalar dahil). Bu işlem geri alınamaz.\n\n' + names + '\n\nDevam edilsin mi?', async function () {
      var c = C.getClient();
      var files = targets.map(function (x) { return x.file_path; }).filter(Boolean);
      if (files.length) { var fr = await c.storage.from(ARCH_BUCKET).remove(files); if (fr.error) console.warn('Dosya silinemedi:', fr.error); }
      var r = await c.from('duty_archive').delete().in('id', targets.map(function (x) { return x.id; })).select('id');
      if (r.error) alertBox('Silinemedi', C.friendlyError(r.error));
      else toast((r.data || []).length + ' kayıt silindi', 'ok');
      targets.forEach(function (x) { if (x.source !== 'upload') delete archHash[x.month_key + '|' + x.kind]; if (S.archSel) delete S.archSel[x.id]; });
      NobetCloud.close('ncArchModal');
      await loadArchiveList();
    });
  }

  function renderBackup() {
    var hasExport = typeof window.exportSettings === 'function';
    var hasImport = typeof window.importSettings === 'function' && !!$('importSettingsInput');
    return '<div class="nc-info"><b>Bu bilgisayardaki nöbet ayarlarının yedeği.</b> Asistanlar, istek işaretleri, kurallar, kısıtlamalar ve Joker ayarları tek bir dosyaya kaydedilir. ' +
      'Dosyayı başka bir bilgisayarda içe aktararak aynı duruma dönebilirsiniz.</div>' +
      '<div class="nc-toolbar">' +
      '<button class="btn btn-primary" ' + (hasExport ? '' : 'disabled') + ' onclick="NobetCloud.exportBackup()"><i class="fas fa-download"></i> Dışa Aktar</button>' +
      '<button class="btn btn-warning" ' + (hasImport ? '' : 'disabled') + ' onclick="NobetCloud.importBackup()"><i class="fas fa-upload"></i> İçe Aktar</button>' +
      '</div>' + syncBackupHtml() +
      '<p class="nc-hint"><i class="fas fa-exclamation-triangle"></i> İçe Aktar, bu bilgisayardaki mevcut nöbet verilerinin yerine dosyadakileri koyar (onay istenir). Önce Dışa Aktar ile güncel hâlin yedeğini almanız önerilir.</p>';
  }

  function renderPanel() {
    var tabs = $('ncTabs'), body = $('ncPanelBody');
    if (!tabs || !body) return;
    var g = groupOf(S.tab);
    GROUP_LAST[g[0]] = S.tab;
    body.setAttribute('data-nc-group', g[0]); // "Çalışma ve Nöbet Yerleri"nde cinsiyet simgesi gösterilmez
    tabs.innerHTML = '<div class="nc-tabrow">' + GROUPS.map(function (t) {
      return '<button class="nc-tab' + (t[0] === 'assistants' ? ' nc-tab-red' : '') + (g[0] === t[0] ? ' active' : '') + '" onclick="NobetCloud.tab(\'' + t[0] + '\')"><i class="fas ' + t[1] + '"></i> ' + t[2] + '</button>';
    }).join('') + '</div>' + (g[3].length > 1 ? '<div class="nc-subtabs">' + g[3].map(function (id) {
      var t = leafLabel(id);
      return '<button class="nc-subtab' + (S.tab === id ? ' active' : '') + '" onclick="NobetCloud.tab(\'' + id + '\')"><i class="fas ' + t[1] + '"></i> ' + t[2] + '</button>';
    }).join('') + '</div>' : '');
    if (!S.defs) { body.innerHTML = '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div>'; return; }
    if (S.tab === 'assistants') body.innerHTML = renderAssistants();
    else if (S.tab === 'special') body.innerHTML = renderUnits('special_units');
    else if (S.tab === 'work') body.innerHTML = renderUnits('work_places');
    else if (S.tab === 'joker') body.innerHTML = renderJoker();
    else if (S.tab === 'rules') body.innerHTML = renderRules();
    else if (S.tab === 'backup') body.innerHTML = renderBackup();
    else if (S.tab === 'adminset') body.innerHTML = renderAdminSettings();
    else if (S.tab === 'archive') body.innerHTML = renderArchiveTab();
    else if (S.tab === 'ideas') body.innerHTML = renderIdeas();
    else if (S.tab === 'audit') {
      if (!S.isAdmin) body.innerHTML = '<div class="nc-empty"><i class="fas fa-lock"></i> Değişiklik kaydı kişisel bilgiler içerdiği için yalnızca <a href="#" onclick="NobetCloud.openLogin(function(){NobetCloud.openAdminPanel(\'audit\')});return false;">yönetici girişiyle</a> görüntülenir. Kayıt her durumda tutulmaya devam eder.</div>';
      else { body.innerHTML = '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i></div>'; loadAudit(); }
    }
    bindDnD(); bindSenDrag();
  }

  // ---- Şifre kodu talepleri ("Kod İste"): Bekliyor → Kod Üretildi → Tamamlandı / İptal Edildi
  var REQ_TTL_MS = 24 * 3600e3;
  function reqExpired(q) { return (q.status === 'pending' || q.status === 'code_issued') && Date.now() - new Date(q.created_at).getTime() > REQ_TTL_MS; }
  function reqStatus(q) {
    if (reqExpired(q)) return '<span class="nc-badge gray">Süresi doldu</span>';
    if (q.status === 'pending') return '<span class="nc-badge amber">Bekliyor</span>';
    if (q.status === 'code_issued') return '<span class="nc-badge blue">Kod Üretildi' + (q.code_delivered ? ' · cihaza gönderildi' : '') + '</span>';
    if (q.status === 'completed') return '<span class="nc-badge green">Tamamlandı</span>';
    return '<span class="nc-badge gray" title="' + esc(q.cancel_reason || '') + '">İptal Edildi</span>';
  }
  function codeRequestsHtml() {
    var list = (S.defs && S.defs.code_requests) || [];
    if (!list.length) return '';
    var open = list.filter(function (q) { return (q.status === 'pending' || q.status === 'code_issued') && !reqExpired(q); }).length;
    if (!open && !S.showReqHistory) {
      return '<div class="nc-toolbar"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.toggleReqHistory()"><i class="fas fa-key"></i> Kod Talepleri (son 7 gün: ' + list.length + ')</button></div>';
    }
    var shown = S.showReqHistory ? list : list.filter(function (q) { return (q.status === 'pending' || q.status === 'code_issued') && !reqExpired(q); });
    var h = '<div class="nc-subbox" id="ncCodeReqs" style="margin-bottom:10px"><h3 class="nc-h3" style="margin-top:0"><i class="fas fa-key" style="color:#b91c1c"></i> Kod Talepleri' +
      (open ? ' <span class="nc-count">' + open + '</span>' : '') +
      ' <button class="btn btn-ghost nc-ghost" style="float:right;padding:3px 10px;font-size:.78rem" onclick="NobetCloud.toggleReqHistory()">' + (S.showReqHistory ? 'Yalnızca açık talepler' : 'Geçmişi göster') + '</button></h3>' +
      '<p class="nc-hint"><i class="fas fa-shield-alt"></i> Kişinin kayıtlı cihazı varsa kod beklemeden otomatik olarak o cihaza gider. Bekleyen taleplerde kod yalnızca talebi oluşturan cihaza gönderilir; üretmeden önce talep numarasını kişiyle doğrulayın.</p>';
    if (!shown.length) h += '<div class="nc-empty">Açık talep yok.</div>';
    shown.forEach(function (q) {
      var a = findAs(q.assistant_id) || {}, live = (q.status === 'pending' || q.status === 'code_issued') && !reqExpired(q);
      h += '<div class="nc-item" id="ncCR-' + q.id + '"><span class="nc-name">' + esc(a.full_name || '?') + (a.username ? '<small>@' + esc(a.username) + '</small>' : '') + '</span>' +
        '<span class="nc-muted" style="font-size:.8rem">' + esc(C.fmtDateTime(q.created_at)) + ' · Talep no <b>' + esc(q.short_no) + '</b> · ' +
        (q.has_device ? '<i class="fas fa-bell" title="Talep eden cihaz bildirim alabiliyor"></i>' : '<i class="fas fa-bell-slash" title="Talep eden cihaz bildirim alamıyor; kod size gösterilir"></i>') + '</span>' + reqStatus(q) +
        (live && S.reqCodes && S.reqCodes[q.id] ? '<span class="nc-badge" style="background:#0f172a;color:#fff;font-size:.85rem;letter-spacing:2px" title="Kişiye üretilen kod">Kod: ' + esc(S.reqCodes[q.id]) + '</span>' : '') +
        (live ? '<span class="nc-btns"><button class="btn btn-primary" style="padding:5px 10px;font-size:.8rem" onclick="NobetCloud.issueReqCode(\'' + q.id + '\')"><i class="fas fa-paper-plane"></i> ' + (q.status === 'code_issued' ? 'Yeniden Kod Üret' : 'Kod Üret ve Gönder') + '</button>' +
          '<button class="btn btn-ghost nc-ghost" style="padding:5px 10px;font-size:.8rem" onclick="NobetCloud.cancelReq(\'' + q.id + '\')">İptal</button></span>' : '') +
        '</div>';
    });
    return h + '</div>';
  }
  function findReq(id) { return ((S.defs && S.defs.code_requests) || []).find(function (q) { return q.id === id; }); }
  async function issueReqCode(id) {
    var q = findReq(id); if (!q) return;
    var a = findAs(q.assistant_id) || {};
    var pushOn = await staffNotifyOn('staff_request_code');
    confirmBox('Kod Üret' + (pushOn ? ' ve Gönder' : ''), (a.full_name || '?') + ' (@' + (a.username || '?') + ') için tek kullanımlık kod üretilecek' +
      (pushOn ? ' ve YALNIZCA bu talebi oluşturan cihaza bildirim olarak gönderilecek. ' : '. ') +
      'Talep no: ' + q.short_no + '. Talebin gerçekten bu kişiye ait olduğunu (kişinin ekranındaki talep numarasıyla) doğruladıysanız devam edin.' +
      (!pushOn ? ' ' + notifyOffMsg('Şifre kodu') + ' Kod size gösterilecek, kişiye kendiniz iletin.' : q.has_device ? '' : ' Bu cihaz bildirim alamıyor; kod size gösterilecek, kişiye kendiniz iletin.'), async function () {
      try {
        var r = await C.callFunction('admin-accounts', { action: 'issue_request_code', request_id: id });
        if (r.delivered) alertBox('Kod gönderildi', 'Kod ' + r.code + ' yalnızca talebi oluşturan cihaza bildirim olarak gönderildi (talep no ' + r.short_no + '). Son geçerlilik: ' + C.fmtDateTime(r.expires_at) + '.');
        else showCodes([r], pushOn ? 'Şifre Kodu (cihaza ulaşılamadı)' : 'Şifre Kodu');
      } catch (e) { alertBox('Kod üretilemedi', C.friendlyError(e)); }
      fetchDefinitions().then(loadReqCodes);
    });
  }
  function cancelReq(id) {
    var q = findReq(id); if (!q) return;
    confirmBox('Talebi İptal Et', 'Talep no ' + q.short_no + ' iptal edilecek. Bu talep için üretilmiş kod varsa geçersiz olur. Devam edilsin mi?', async function () {
      try { await C.callFunction('admin-accounts', { action: 'cancel_code_request', request_id: id }); toast('Talep iptal edildi', 'ok'); }
      catch (e) { alertBox('İptal edilemedi', C.friendlyError(e)); }
      fetchDefinitions();
    });
  }
  // Yönetici bildirimine dokununca: Admin Paneli → Asistanlar → ilgili talep
  function focusCodeRequest() {
    var id = S.focusReq; S.focusReq = null; if (!id) return;
    if (!S.isAdmin) return;
    var q = findReq(id);
    if (q && !((q.status === 'pending' || q.status === 'code_issued') && !reqExpired(q))) S.showReqHistory = true; // kapanmış talep de görünsün
    S.showCodeBtns = true; markCodesSeen(); loadReqCodes();
    openAdminPanel('assistants');
    setTimeout(function () {
      var el = document.getElementById('ncCR-' + id) || document.getElementById('ncCodeReqs');
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.style.outline = '3px solid #f59e0b'; setTimeout(function () { el.style.outline = ''; }, 4000); }
      else toast('Talep bulunamadı (kapanmış olabilir)', 'warn');
    }, 120);
  }
  function takeReqHash(h) {
    var m = /^#kod-talebi=([0-9a-f-]{36})$/i.exec(h || '');
    if (!m) return false;
    S.focusReq = m[1];
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    return true;
  }
  if (takeReqHash(location.hash)) { /* tanımlar yüklenince açılır */ }
  window.addEventListener('hashchange', function () { if (takeReqHash(location.hash)) fetchDefinitions(); });
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'nav-hash' && takeReqHash(e.data.hash)) fetchDefinitions();
    // Yönetici sayfası açıkken gelen bildirim (ör. kod talebi) sayfada da gösterilir; liste yenilenir
    else if (e.data && e.data.type === 'push-msg' && document.visibilityState === 'visible') { toast((e.data.title ? e.data.title + ': ' : '') + (e.data.body || ''), 'ok'); fetchDefinitions(); }
  });
  try { if (navigator.serviceWorker) navigator.serviceWorker.startMessages(); } catch (e) {}


  // ------------------------------------------------------------------ Duyuru gönder
  function openAnnounce() {
    S.annSel = {}; S.annQ = ''; S.annAll = true;
    ensureModal('ncAnnModal', '<div class="modal-content nc-modal-sm" style="max-width:600px">' +
      '<div class="modal-header"><h2><i class="fas fa-bullhorn" style="color:#7c3aed"></i> Duyuru Gönder</h2><span class="close-modal" onclick="NobetCloud.close(\'ncAnnModal\')">&times;</span></div>' +
      '<label class="nc-label">Başlık (isteğe bağlı)</label><input class="nc-input" id="ncAnnTitle" maxlength="120" placeholder="Duyuru">' +
      '<label class="nc-label">Duyuru metni</label><textarea class="nc-input" id="ncAnnBody" maxlength="2000" rows="5" placeholder="Asistanlara iletmek istediğiniz duyuruyu yazın…" style="resize:vertical;font:inherit"></textarea>' +
      '<div class="nc-hint" id="ncAnnCount" style="text-align:right">0 / 2000</div>' +
      '<label class="nc-label">Kime</label><div class="nc-toolbar" style="margin:4px 0">' +
      '<label class="nc-check" style="margin:0"><input type="radio" name="ncAnnTo" value="all" checked onchange="NobetCloud.annTo(true)"> Tüm asistanlar</label>' +
      '<label class="nc-check" style="margin:0"><input type="radio" name="ncAnnTo" value="sel" onchange="NobetCloud.annTo(false)"> Seçtiğim asistanlar</label></div>' +
      '<div id="ncAnnPick" style="display:none"><input class="nc-input" id="ncAnnSearch" placeholder="Ad yazarak arayın…" oninput="NobetCloud.annFilter(this.value)">' +
      '<div class="nc-toolbar" style="margin:6px 0"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.annAll(true)"><i class="fas fa-check-double"></i> Tümünü seç</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.annAll(false)"><i class="fas fa-times"></i> Seçimi temizle</button></div><div id="ncAnnList" class="nc-genlist"></div></div>' +
      '<p class="nc-hint">Duyuru, kişilerin bildirimleri açık telefonlarına bildirim olarak gider; dokununca tam metin açılır.</p>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncAnnModal\')">Vazgeç</button><button class="btn btn-primary" id="ncAnnGo" onclick="NobetCloud.annSend()"><i class="fas fa-paper-plane"></i> Gönder</button></div></div>');
    $('ncAnnBody').oninput = function () { $('ncAnnCount').textContent = this.value.length + ' / 2000'; };
    renderAnnList(); show('ncAnnModal');
    setTimeout(function () { var x = $('ncAnnBody'); if (x) x.focus(); }, 50);
  }
  function annVisible() { var q = lc(S.annQ || ''); return activeAssistants().filter(function (a) { return !q || lc(a.full_name).indexOf(q) >= 0; }); }
  function renderAnnList() {
    var el = $('ncAnnList'); if (!el) return;
    var vis = annVisible();
    el.innerHTML = vis.length ? vis.map(function (a) {
      return '<label class="nc-genitem"><input type="checkbox" ' + (S.annSel[a.id] ? 'checked' : '') + ' onchange="NobetCloud.annPick(\'' + a.id + '\',this.checked)"><span class="nc-name">' + esc(a.full_name) + '</span></label>';
    }).join('') : '<div class="nc-empty">Eşleşen asistan yok.</div>';
    var n = Object.keys(S.annSel).filter(function (k) { return S.annSel[k]; }).length;
    $('ncAnnGo').innerHTML = '<i class="fas fa-paper-plane"></i> Gönder' + (S.annAll ? ' (tümü)' : ' (' + n + ')');
  }
  function annSend() {
    var body = $('ncAnnBody').value.trim(), title = $('ncAnnTitle').value.trim();
    if (!body) { alertBox('Duyuru', 'Duyuru metnini yazın.'); return; }
    var ids = Object.keys(S.annSel).filter(function (k) { return S.annSel[k]; });
    if (!S.annAll && !ids.length) { alertBox('Duyuru', 'Duyurunun gideceği asistanları seçin.'); return; }
    var who = S.annAll ? 'tüm aktif asistanlara' : ids.length + ' asistana';
    if (S.annChecking) return;
    S.annChecking = true;
    staffNotifyOn('staff_announce').then(function (on) {
      S.annChecking = false;
      if (!on) { alertBox('Duyuru gönderilmedi', notifyOffMsg('Duyuru') + ' Göndermek için önce bu ayarı açın.'); return; }
      annConfirm(title, body, ids, who);
    }, function () { S.annChecking = false; });
  }
  function annConfirm(title, body, ids, who) {
    confirmBox('Duyuru Gönderilsin mi?', 'Duyuru ' + who + ' bildirim olarak gönderilecek.\n\n' + (title ? title + '\n' : '') + body, async function () {
      var btn = $('ncAnnGo'); if (btn) btn.disabled = true;
      try {
        var r = await C.callFunction('admin-accounts', { action: 'announce', title: title, body: body, all: !!S.annAll, assistant_ids: ids });
        NobetCloud.close('ncAnnModal');
        alertBox('Duyuru gönderildi', r.persons + ' kişiye gönderildi (' + r.delivered + ' cihaza ulaştı).' +
          (r.no_device && r.no_device.length ? '\n\nBildirimleri kapalı olduğu için ulaşmayanlar (' + r.no_device.length + '): ' + r.no_device.join(', ') : ''));
      } catch (e) { alertBox('Duyuru gönderilemedi', C.friendlyError(e)); }
      finally { if (btn) btn.disabled = false; }
    });
  }

  // ------------------------------------------------------------------ Bildirim Ayarları (app_settings 'admin_notify')
  // Yönetici cihazlarına hangi durumlarda bildirim gideceği. Sunucu (veritabanı tetikleyicisi ve push-notify) bu ayarı okur.
  // [anahtar, varsayılan, başlık, açıklama, grup]  grup: 'admin' = yöneticiye gelen, 'staff' = kullanıcıya giden
  var NOTIFY_OPTS = [
    ['code_manual', true, 'Şifre kodu talebi: kodu sizin üretmeniz gerektiğinde', 'Asistanın kayıtlı cihazı olmadığı için kod otomatik gönderilemedi; Kod Talepleri\'nden üretmeniz gerekir.'],
    ['code_auto', true, 'Şifre kodu talebi: kod otomatik gönderildiğinde', 'Kod asistanın kendi cihazına otomatik gitti; bilgi amaçlı bildirim.'],
    ['request_new', false, 'Yeni nöbet isteği gönderildiğinde', 'Bir asistan açık dönem için isteğini ilk kez gönderdiğinde.'],
    ['request_update', false, 'Nöbet isteği güncellendiğinde', 'Bir asistan gönderdiği isteği veya takvim işaretlerini değiştirdiğinde.'],
    ['staff_period_open', true, 'Yeni nöbet dönemi açıldığında', 'Dönem açılınca aktif asistanlara "Nöbet istekleri açıldı" bildirimi gider.', 'staff'],
    ['staff_announce', true, 'Duyuru gönderildiğinde', 'Duyurular düğmesiyle yazdığınız duyuru seçilen asistanlara bildirim olarak gider. Kapalıyken duyuru gönderilemez.', 'staff'],
    ['staff_son_dakika', true, 'Son Dakika İzni görevlendirmesi', 'Son Dakika İzni ekranındaki "Kullanıcılara Bildirim Gönder" düğmesiyle görevlendirilen asistana gider. Kapalıyken gönderilemez.', 'staff'],
    ['staff_own_code', true, 'Şifre kodu: "Kod İste" ile otomatik kod', 'Asistan "Kod İste" deyince kod kendi kayıtlı cihazına otomatik gider. Kapalıyken talep size düşer, kodu siz üretirsiniz.', 'staff'],
    ['staff_request_code', true, 'Şifre kodu: sizin ürettiğiniz kod', 'Kod Talepleri\'nden ürettiğiniz kod talebi oluşturan cihaza bildirim olarak gider. Kapalıyken kod yalnızca size gösterilir, kişiye kendiniz iletirsiniz.', 'staff']
  ];
  // Kullanıcı kararı 2026-12-30: asistanlara test bildirimi yalnızca yöneticinin "Test bildirimi gönder" düğmesiyle (onaylı) gider.
  // Kullanıcıya giden bir bildirim türü açık mı? Her seferinde güncel ayar okunur (başka cihazda değişmiş olabilir).
  async function staffNotifyOn(key) {
    var def = NOTIFY_OPTS.filter(function (x) { return x[0] === key; })[0];
    try {
      var r = await C.getClient().from('app_settings').select('*').eq('key', 'admin_notify').maybeSingle();
      if (!r.error) S.notifySet = { row: r.data, value: (r.data && r.data.value) || {} };
    } catch (e) {}
    var v = (S.notifySet && S.notifySet.value) || {};
    return typeof v[key] === 'boolean' ? v[key] : (def ? def[1] : true);
  }
  function notifyOffMsg(what) {
    return what + ' bildirimi Admin Paneli → Bildirim Ayarları → Kullanıcı Bildirim Ayarları bölümünde kapalı.';
  }
  function notifyValue() {
    var v = (S.notifySet && S.notifySet.value) || {}, o = {};
    NOTIFY_OPTS.forEach(function (x) { o[x[0]] = typeof v[x[0]] === 'boolean' ? v[x[0]] : x[1]; });
    return o;
  }
  async function loadNotifySettings() {
    var r = await C.getClient().from('app_settings').select('*').eq('key', 'admin_notify').maybeSingle();
    S.notifySet = r.error ? { error: C.friendlyError(r.error) } : { row: r.data, value: (r.data && r.data.value) || {} };
    renderNotifySettings();
  }
  async function saveNotifySettings(value) {
    var c = C.getClient(), row = S.notifySet && S.notifySet.row;
    S.notifySaving = true; if (S.notifySet && !S.notifySet.error) S.notifySet.value = value; renderNotifySettings(); // yeni hâl hemen görünür
    var r;
    try {
    r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'admin_notify').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'admin_notify', value: value }).select();
    } catch (e) { r = { error: e }; }
    S.notifySaving = false;
    if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Ayar başka bir oturumda değişti; güncel hâli yüklendi.'); return loadNotifySettings(); }
    S.notifySet = { row: r.data[0], value: r.data[0].value };
    renderNotifySettings();
    toast('Bildirim ayarı kaydedildi', 'ok');
  }
  function openNotifySettings() {
    ensureModal('ncNotifySetModal', '<div class="modal-content nc-modal-sm" style="max-width:560px">' +
      '<div class="modal-header"><h2><i class="fas fa-bell" style="color:var(--primary)"></i> Bildirim Ayarları</h2><span class="close-modal" onclick="NobetCloud.close(\'ncNotifySetModal\')">&times;</span></div>' +
      '<div id="ncNotifySetBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
    $('ncNotifySetModal').style.zIndex = 4000;
    S.notifyView = null;
    show('ncNotifySetModal');
    loadNotifySettings();
  }
  // Bildirim Ayarları: önce iki büyük düğme (Yönetici / Kullanıcı); seçilen bölümün ayarları açılır.
  // Kaydedilirken anahtarlar kilitlenir; art arda dokunuşlar birbirine girmez. Ayar değiştirmek kimseye bildirim göndermez.
  var NOTIFY_GROUPS = {
    admin: { icon: 'fa-user-shield', title: 'Yönetici Bildirim Ayarları', sub: 'Yönetici cihazlarına gelen bildirimler',
      hint: 'Bildirim almak istediğiniz durumları seçin. Ayar, bildirimleri açık olan bütün yönetici cihazları için geçerlidir. Bir cihazda bildirimleri açıp kapatmak için Admin Paneli üstündeki <b>Bildirimler</b> düğmesini kullanın.' },
    staff: { icon: 'fa-users', title: 'Kullanıcı Bildirim Ayarları', sub: 'Asistanlara giden bildirimler',
      hint: 'Kapattığınız bildirim hiçbir asistana gönderilmez. Ayarı değiştirmek kimseye bildirim göndermez.' }
  };
  function notifyOptsOf(g) { return NOTIFY_OPTS.filter(function (x) { return (x[4] === 'staff' ? 'staff' : 'admin') === g; }); }
  function renderNotifySettings() {
    var box = $('ncNotifySetBody'); if (!box) return;
    var st = S.notifySet; if (!st) return;
    if (st.error) { box.innerHTML = '<div class="nc-warn">' + esc(st.error) + '</div>'; return; }
    var v = notifyValue(), g = S.notifyView, dis = S.notifySaving ? ' disabled' : '';
    if (!g || !NOTIFY_GROUPS[g]) {
      box.innerHTML = '<div class="nc-notify-home">' + ['admin', 'staff'].map(function (k) {
        var G = NOTIFY_GROUPS[k], opts = notifyOptsOf(k), on = opts.filter(function (x) { return v[x[0]]; }).length;
        return '<button type="button" class="nc-notify-big" onclick="NobetCloud.notifyView(\'' + k + '\')"><i class="fas ' + G.icon + '"></i>' +
          '<span><b>' + esc(G.title) + '</b><small>' + esc(G.sub) + ' · ' + on + ' / ' + opts.length + ' açık</small></span><i class="fas fa-chevron-right nc-notify-go"></i></button>';
      }).join('') + '</div>';
      return;
    }
    var G = NOTIFY_GROUPS[g], opts = notifyOptsOf(g);
    var allOn = opts.every(function (x) { return v[x[0]]; });
    var h = '<button type="button" class="btn btn-ghost nc-ghost nc-notify-back" onclick="NobetCloud.notifyView(null)"><i class="fas fa-arrow-left"></i> Geri</button>' +
      '<h3 class="nc-notify-h"><i class="fas ' + G.icon + '"></i> ' + esc(G.title) + '</h3>' +
      '<p class="nc-hint"><i class="fas fa-info-circle"></i> ' + G.hint + '</p>' +
      '<label class="nc-switch-row nc-switch-all"><span><b>Tüm bildirimler</b><br><small>' + (allOn ? 'Hepsi açık. Kapatırsanız bu bölümdeki bütün bildirimler kapanır.' : 'Bir kısmı veya hepsi kapalı. Açarsanız bu bölümdeki bütün bildirimler açılır.') + '</small></span>' +
      '<input type="checkbox" class="nc-switch" ' + (allOn ? 'checked' : '') + dis + ' onchange="NobetCloud.notifySetAll(\'' + g + '\',this.checked)"></label>';
    h += opts.map(function (x) {
      return '<label class="nc-switch-row"><span><b>' + esc(x[2]) + '</b><br><small>' + esc(x[3]) + '</small></span>' +
        '<input type="checkbox" class="nc-switch" ' + (v[x[0]] ? 'checked' : '') + dis + ' onchange="NobetCloud.notifySet(\'' + x[0] + '\',this.checked)"></label>';
    }).join('');
    if (g === 'staff') h += '<div class="nc-subbox nc-ntest"><b><i class="fas fa-paper-plane"></i> Test bildirimi</b>' +
      '<p class="nc-hint" style="margin:4px 0 8px">Bildirimleri açmak ya da ayar değiştirmek kimseye test bildirimi göndermez. Test bildirimi yalnızca bu düğmeyle, onayınızdan sonra gider.</p>' +
      '<div class="nc-toolbar" style="margin:0"><select class="nc-input" id="ncNTestWho"><option value="">Bildirimi açık bütün asistanlar</option>' +
      activeAssistants().map(function (a) { return '<option value="' + esc(a.id) + '">' + esc(a.full_name) + '</option>'; }).join('') + '</select>' +
      '<button type="button" class="btn btn-warning" id="ncNTestBtn"' + dis + ' onclick="NobetCloud.notifyStaffTest()"><i class="fas fa-paper-plane"></i> Test bildirimi gönder</button></div></div>';
    box.innerHTML = h;
  }
  function notifyStaffTest() {
    var sel = $('ncNTestWho'), id = sel ? sel.value : '', a = id ? findAs(id) : null;
    var who = a ? a.full_name + ' adlı asistanın' : 'bildirimleri açık bütün asistanların';
    confirmBox('Test bildirimi gönderilsin mi?', who + ' cihazlarına "Bildirimler açık" test bildirimi gönderilecek. Onaylıyor musunuz?', async function () {
      var btn = $('ncNTestBtn'); if (btn) btn.disabled = true;
      try {
        // Eski "deneme bildirimi" anahtarı kapalı kaldıysa test bildirimi engellenmesin diye kaldırılır (kimseye bildirim göndermez)
        var raw = (S.notifySet && S.notifySet.value) || {};
        if (raw.staff_test === false && S.notifySet.row) {
          var nv = JSON.parse(JSON.stringify(raw)); delete nv.staff_test;
          var u = await C.getClient().from('app_settings').update({ value: nv }).eq('key', 'admin_notify').eq('version', S.notifySet.row.version).select();
          if (!u.error && u.data && u.data.length) S.notifySet = { row: u.data[0], value: u.data[0].value };
        }
        var r = await C.getClient().rpc('admin_push_test_staff', { p_assistant: id || null });
        if (r.error) throw r.error;
        alertBox('Test bildirimi', r.data ? r.data + ' cihaza test bildirimi gönderildi.' : 'Bildirimi açık cihaz bulunamadı; kimseye gönderilmedi.');
      } catch (e) { alertBox('Gönderilemedi', C.friendlyError(e)); }
      finally { if (btn) btn.disabled = false; }
    });
  }
  function notifyView(g) { S.notifyView = g || null; renderNotifySettings(); }
  function notifySet(k, on) { if (S.notifySaving) return; var v = notifyValue(); v[k] = !!on; saveNotifySettings(v); }
  function notifySetAll(g, on) {
    if (S.notifySaving) return;
    var v = notifyValue(); notifyOptsOf(g).forEach(function (x) { v[x[0]] = !!on; });
    saveNotifySettings(v);
  }

  // ------------------------------------------------------------------ Eski Joker Listesi (6. Joker → "Eski Joker Listesini Yükle")
  // Uygulamanın ürettiği Joker PNG / PDF / Word dosyası okunur, tablo ve not düzeltilip yeniden çıktı alınır.
  // Bu sürümden sonra üretilen joker çıktılarına listenin kendisi gizli veri olarak eklenir (birebir geri okunur):
  // PDF → belge bilgisi (Subject), PNG → tEXt bilgisi, Word → HTML açıklaması. Eski dosyalarda PDF/Word metinden,
  // PNG görüntüden (OCR, tesseract.js) okunur; bu durumda kullanıcıdan kontrol etmesi istenir.
  // Program verisine (6. Joker sayfasındaki liste) dokunulmaz.
  var OJ_TAG = 'NOBET-JOKER:', OJ_PNG_KEY = 'NobetJoker';
  function ojEnc(m) { return btoa(unescape(encodeURIComponent(JSON.stringify(m)))); }
  function ojDec(t) {
    try {
      t = String(t || ''); var i = t.indexOf(OJ_TAG); if (i < 0) return null;
      var m = JSON.parse(decodeURIComponent(escape(atob(t.slice(i + OJ_TAG.length).replace(/[^A-Za-z0-9+/=]/g, '')))));
      return m && m.kind === 'joker' && Array.isArray(m.head) && Array.isArray(m.rows) ? ojNorm(m) : null;
    } catch (e) { return null; }
  }
  function ojNorm(m) {
    var head = (m.head || []).map(function (x) { return String(x == null ? '' : x); }), n = head.length;
    var rows = (m.rows || []).map(function (r) { var a = (r || []).slice(0, n).map(function (x) { return String(x == null ? '' : x); }); while (a.length < n) a.push(''); return a; });
    return { v: 1, kind: 'joker', title: String(m.title || ''), head: head, rows: rows, note: String(m.note || '') };
  }
  function ojText(c) { if (c == null) return ''; if (typeof c === 'string' || typeof c === 'number') return String(c); if (Array.isArray(c)) return c.map(ojText).join(''); return ojText(c.text); }
  function ojModelFromDD(dd) {
    var content = (dd && dd.content) || [], tbl = content.filter(function (x) { return x && x.table; })[0]; if (!tbl) return null;
    var title = ''; content.forEach(function (x) { var t = x && typeof x.text === 'string' ? x.text.trim() : ''; if (!title && /^\S+ \d{4}$/.test(t)) title = t; });
    var note = ''; try { if (typeof window.getExportNote === 'function') note = window.getExportNote('joker') || ''; } catch (e) {}
    var b = tbl.table.body || [];
    return ojNorm({ kind: 'joker', title: title, head: (b[0] || []).map(ojText), rows: b.slice(1).map(function (r) { return r.map(ojText); }), note: note });
  }
  // PNG tEXt bilgisi
  var OJ_CRC = null;
  function ojCrc(bytes) {
    if (!OJ_CRC) { OJ_CRC = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; OJ_CRC[n] = c >>> 0; } }
    var crc = 0xFFFFFFFF; for (var i = 0; i < bytes.length; i++) crc = OJ_CRC[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8); return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  function ojPngChunks(u8) {
    var out = [], p = 8, dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    while (p + 8 <= u8.length) { var len = dv.getUint32(p), type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]); out.push({ type: type, at: p, len: len }); p += 12 + len; if (type === 'IEND') break; }
    return out;
  }
  function ojPngRead(u8) {
    var r = null;
    ojPngChunks(u8).forEach(function (c) {
      if (r || c.type !== 'tEXt') return;
      var d = u8.subarray(c.at + 8, c.at + 8 + c.len), s = ''; for (var i = 0; i < d.length; i++) s += String.fromCharCode(d[i]);
      if (s.indexOf(OJ_PNG_KEY + '\0') === 0) r = ojDec(s.slice(OJ_PNG_KEY.length + 1));
    });
    return r;
  }
  function ojPngWrite(u8, m) {
    var iend = ojPngChunks(u8).filter(function (c) { return c.type === 'IEND'; })[0]; if (!iend) return u8;
    var txt = OJ_PNG_KEY + '\0' + OJ_TAG + ojEnc(m), data = new Uint8Array(txt.length);
    for (var i = 0; i < txt.length; i++) data[i] = txt.charCodeAt(i) & 0xFF;
    var ch = new Uint8Array(12 + data.length), dv = new DataView(ch.buffer);
    dv.setUint32(0, data.length); ch.set([116, 69, 88, 116], 4); ch.set(data, 8);
    dv.setUint32(8 + data.length, ojCrc(ch.subarray(4, 8 + data.length)));
    var out = new Uint8Array(u8.length + ch.length);
    out.set(u8.subarray(0, iend.at), 0); out.set(ch, iend.at); out.set(u8.subarray(iend.at), iend.at + ch.length);
    return out;
  }
  async function ojEmbed(blob, name, m) {
    if (/\.png$/i.test(name)) { var u8 = new Uint8Array(await blob.arrayBuffer()); if (ojPngRead(u8)) return blob; return new Blob([ojPngWrite(u8, m)], { type: 'image/png' }); }
    var t = await blob.text(); if (t.indexOf(OJ_TAG) >= 0) return blob;
    var tag = '<!--' + OJ_TAG + ojEnc(m) + '-->';
    return new Blob([/<\/body>/i.test(t) ? t.replace(/<\/body>/i, tag + '</body>') : t + tag], { type: blob.type || 'application/msword' });
  }
  // Programın joker çıktılarına gizli veri eklenir (görünüşleri değişmez)
  function hookJokerExports() {
    if (typeof window.getJokerPdfDocDefinition === 'function' && !window.getJokerPdfDocDefinition.__oj) {
      var o = window.getJokerPdfDocDefinition;
      var w = function () {
        var dd = o.apply(this, arguments);
        try { var m = ojModelFromDD(dd); if (m) { S.ojLast = m; dd.info = Object.assign({}, dd.info || {}, { title: 'Joker Çalışma Listesi', subject: OJ_TAG + ojEnc(m) }); } } catch (e) {}
        return dd;
      };
      w.__oj = true; window.getJokerPdfDocDefinition = w;
    }
    if (typeof window.nbSaveFile === 'function' && !window.nbSaveFile.__oj) {
      var f = window.nbSaveFile;
      var g = function (blob, name, type) {
        var self = this, args = arguments, m = null;
        if (/^joker_listesi(_duzeltilmis)?\.(png|doc)$/.test(String(name))) {
          try { m = /_duzeltilmis/.test(name) ? S.ojOut : /\.png$/.test(name) ? S.ojLast : ojModelFromDD(window.getJokerPdfDocDefinition()); } catch (e) { m = null; }
        }
        if (!m) return f.apply(self, args);
        ojEmbed(blob, name, m).then(function (b) { f.call(self, b, name, type); }, function () { f.apply(self, args); });
      };
      g.__oj = true; window.nbSaveFile = g;
    }
  }
  function ojLoadScript(src, test) {
    return new Promise(function (res, rej) {
      if (test()) return res();
      var s = document.createElement('script'); s.src = src; s.onload = function () { test() ? res() : rej(new Error('Kitaplık yüklenemedi')); }; s.onerror = function () { rej(new Error('Kitaplık yüklenemedi (internet bağlantısını kontrol edin).')); };
      document.head.appendChild(s);
    });
  }
  async function ojPdfjs() {
    await ojLoadScript('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js', function () { return typeof window.pdfjsLib !== 'undefined'; });
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    return window.pdfjsLib;
  }
  // Konumlu metin parçalarından (PDF metni ya da OCR sözcükleri) joker tablosu çıkarılır
  var OJ_DATE = /^\d{1,2}\.\d{1,2}\.\d{4}$/;
  function ojFromItems(items) {
    items = items.filter(function (t) { return t.s && t.s.trim(); }).map(function (t) { return { s: t.s.trim(), x: t.x, y: t.y, w: Math.max(1, t.w), h: Math.max(1, t.h) }; });
    if (!items.length) return null;
    var hs = items.map(function (t) { return t.h; }).sort(function (a, b) { return a - b; }), H = hs[Math.floor(hs.length / 2)] || 10, tol = H * 0.55;
    // aynı satırdaki bitişik parçalar birleştirilir (OCR sözcükleri, bölünmüş PDF metni)
    items.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
    var lines = [];
    items.forEach(function (t) {
      var L = null, bd = tol; lines.forEach(function (l) { var d = Math.abs(l.y - t.y); if (d < bd) { bd = d; L = l; } });
      if (!L) { L = { y: t.y, it: [] }; lines.push(L); }
      L.it.push(t); L.y = L.it.reduce(function (a, x) { return a + x.y; }, 0) / L.it.length;
    });
    var ph = [];
    lines.forEach(function (L) {
      L.it.sort(function (a, b) { return a.x - b.x; });
      var cur = null;
      L.it.forEach(function (t) {
        if (cur && t.x - (cur.x + cur.w) < H * 0.6 && !OJ_DATE.test(t.s) && !OJ_DATE.test(cur.s)) { cur.s += ' ' + t.s; cur.w = t.x + t.w - cur.x; }
        else { cur = { s: t.s, x: t.x, y: L.y, w: t.w, h: t.h }; ph.push(cur); }
      });
    });
    var dates = ph.filter(function (t) { return OJ_DATE.test(t.s); }).sort(function (a, b) { return a.y - b.y; });
    var tarih = ph.filter(function (t) { return /^tarih$/i.test(t.s); })[0];
    if (!dates.length || !tarih) return null;
    // başlık hücreleri "Tarih" ile ilk tarih arasında; dikey ortalanmış hücreler için "Tarih"in biraz üstü de alınır (ana başlık hariç)
    var y0 = tarih.y - H * 2.5, y1 = dates[0].y - tol;
    var hdr = ph.filter(function (t) { return t.y >= y0 && t.y < y1 && !/ÇALIŞMA L[İI]STES[İI]|Anabilim|^\S+ \d{4}$/i.test(t.s); });
    // başlık parçaları yatay olarak çakışanlar aynı sütunda
    var cols = [];
    hdr.sort(function (a, b) { return a.x - b.x; }).forEach(function (t) {
      var c = cols.filter(function (c) { return t.x < c.x1 + H * 0.3 && t.x + t.w > c.x0 - H * 0.3; })[0];
      if (!c) { c = { x0: t.x, x1: t.x + t.w, it: [] }; cols.push(c); }
      c.x0 = Math.min(c.x0, t.x); c.x1 = Math.max(c.x1, t.x + t.w); c.it.push(t);
    });
    cols.sort(function (a, b) { return a.x0 - b.x0; });
    var ti = cols.findIndex(function (c) { return c.it.indexOf(tarih) >= 0; }); if (ti > 0) cols = cols.slice(ti);
    cols.forEach(function (c) { c.cx = (c.x0 + c.x1) / 2; });
    var head = cols.map(function (c) { return c.it.sort(function (a, b) { return a.y - b.y || a.x - b.x; }).map(function (t) { return t.s; }).join('\n'); });
    var near = function (t) { var cx = t.x + t.w / 2, bi = 0, bd = Infinity; cols.forEach(function (c, i) { var d = Math.abs(c.cx - cx); if (d < bd) { bd = d; bi = i; } }); return bi; };
    // Her satır kendi tarihinden bir sonrakine kadar uzanır (hücreye sığmayıp alt satıra kayan yazılar da alınır)
    var lastY = dates[dates.length - 1].y;
    var rows = dates.map(function (d, k) {
      var r = head.map(function () { return ''; }); r[0] = d.s;
      var top = d.y - tol, bot = k + 1 < dates.length ? dates[k + 1].y - tol : lastY + H * 1.8;
      ph.forEach(function (t) { if (t === d || t.y < top || t.y >= bot || OJ_DATE.test(t.s)) return; var i = near(t); if (i > 0) r[i] = r[i] ? r[i] + ' ' + t.s : t.s; });
      return r;
    });
    // "Serviste Aktif Çalışan Asistan Sayısı" sütununda yalnızca sayı kalır (görüntüden okumada karışan işaretler atılır)
    head.forEach(function (t, i) { if (/serviste\s+aktif/i.test(t)) rows.forEach(function (r) { r[i] = (String(r[i]).match(/\d+/) || [''])[0]; }); });
    var titleIt = ph.filter(function (t) { return t.y < tarih.y - tol && /^\S+ \d{4}$/.test(t.s); })[0];
    var after = lines.filter(function (l) { return l.y >= lastY + H * 1.8; }).sort(function (a, b) { return a.y - b.y; }).map(function (l) { return l.it.map(function (t) { return t.s; }).join(' '); });
    var ni = after.findIndex(function (s) { return /^not\s*:/i.test(s); });
    var note = ni >= 0 ? after.slice(ni).join(' ').replace(/^not\s*:\s*/i, '') : '';
    return ojNorm({ kind: 'joker', title: titleIt ? titleIt.s : ojTitleFromDate(dates[0].s), head: head, rows: rows, note: note });
  }
  var OJ_AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  function ojTitleFromDate(d) { var m = /^\d{1,2}\.(\d{1,2})\.(\d{4})$/.exec(d || ''); return m ? (OJ_AYLAR[+m[1] - 1] || '') + ' ' + m[2] : ''; }
  async function ojReadPdf(buf) {
    var lib = await ojPdfjs(), pdf = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
    try { var meta = await pdf.getMetadata(); var m = ojDec(meta && meta.info && meta.info.Subject); if (m) return { m: m, how: 'data' }; } catch (e) {}
    var items = [], off = 0;
    for (var p = 1; p <= pdf.numPages; p++) {
      var page = await pdf.getPage(p), vh = page.view[3] - page.view[1], tc = await page.getTextContent();
      tc.items.forEach(function (it) { var tr = it.transform, h = Math.hypot(tr[2], tr[3]) || it.height || 10; items.push({ s: it.str, x: tr[4], y: off + vh - tr[5], w: it.width, h: h }); });
      off += vh + 50;
    }
    var m2 = ojFromItems(items); return m2 ? { m: m2, how: 'text' } : null;
  }
  async function ojReadWord(text) {
    var m = ojDec((/<!--\s*(NOBET-JOKER:[^-]+)-->/.exec(text) || [])[1]); if (m) return { m: m, how: 'data' };
    var doc = new DOMParser().parseFromString(text, 'text/html'), tb = doc.querySelector('table'); if (!tb) return null;
    var trs = [].slice.call(tb.querySelectorAll('tr')); if (trs.length < 2) return null;
    var cell = function (td) { return String(td.textContent || '').replace(/\r/g, '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean).join('\n'); };
    var head = [].slice.call(trs[0].children).map(cell);
    var rows = trs.slice(1).map(function (tr) { return [].slice.call(tr.children).map(cell); }).filter(function (r) { return OJ_DATE.test(r[0] || ''); });
    if (!rows.length) return null;
    var nt = doc.querySelector('.joker-note'), note = nt ? String(nt.textContent || '').replace(/^not\s*:\s*/i, '').trim() : '';
    return { m: ojNorm({ kind: 'joker', title: ojTitleFromDate(rows[0][0]), head: head, rows: rows, note: note }), how: 'text' };
  }
  async function ojReadPng(file) {
    var u8 = new Uint8Array(await file.arrayBuffer());
    var m = ojPngRead(u8); if (m) return { m: m, how: 'data' };
    ojStatus('<i class="fas fa-spinner fa-spin"></i> Bu PNG eski sürümde üretilmiş; görüntüden okunuyor (ilk seferde dil verisi indirilir, biraz sürebilir)…');
    await ojLoadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js', function () { return typeof window.Tesseract !== 'undefined'; });
    var worker = await window.Tesseract.createWorker('tur');
    try {
      var res = await worker.recognize(file), words = (res && res.data && res.data.words) || [];
      var items = words.map(function (wd) { var b = wd.bbox; return { s: wd.text, x: b.x0, y: (b.y0 + b.y1) / 2, w: b.x1 - b.x0, h: b.y1 - b.y0 }; });
      var m2 = ojFromItems(items); return m2 ? { m: m2, how: 'ocr' } : null;
    } finally { try { await worker.terminate(); } catch (e) {} }
  }
  function ojStatus(h) { var el = $('ncOjStatus'); if (el) el.innerHTML = h; }
  function openOldJoker() {
    ensureModal('ncOjModal', '<div class="modal-content nc-oj-modal">' +
      '<div class="modal-header"><h2><i class="fas fa-file-upload" style="color:#7c3aed"></i> Eski Joker Listesini Yükle</h2><span class="close-modal" onclick="NobetCloud.close(\'ncOjModal\')">&times;</span></div>' +
      '<div id="ncOjBody"></div></div>');
    $('ncOjModal').style.zIndex = 4000;
    show('ncOjModal');
    renderOldJoker();
  }
  function ojOptions() {
    var o = ['Servis', 'İzinli', 'Nöbet Ertesi', '-'];
    var add = function (u) { u = String(u || '').trim(); if (u && o.indexOf(u) < 0) o.push(u); };
    try { (window.specialUnits || []).forEach(function (u) { add(/^Yoğun Bakım [12]$/.test(u) ? 'Yoğun Bakım' : u); }); } catch (e) {}
    try { (typeof specialUnits !== 'undefined' ? specialUnits : []).forEach(function (u) { add(/^Yoğun Bakım [12]$/.test(u) ? 'Yoğun Bakım' : u); }); } catch (e) {}
    try { (typeof workplaceUnits !== 'undefined' ? workplaceUnits : []).forEach(add); } catch (e) {}
    return o;
  }
  function renderOldJoker() {
    var box = $('ncOjBody'); if (!box) return;
    var m = S.oj;
    var h = '<p class="nc-hint"><i class="fas fa-info-circle"></i> Uygulamanın ürettiği <b>Joker PNG</b>, <b>Joker PDF</b> ya da <b>Joker Word</b> dosyasını seçin. Liste ve varsa not yüklenir; ' +
      'kutulara yazarak düzeltip yeniden PNG, PDF ya da Word olarak alabilirsiniz. Programdaki güncel joker listesi değişmez.</p>' +
      '<div class="nc-toolbar"><label class="btn btn-primary" style="cursor:pointer"><i class="fas fa-folder-open"></i> Dosya seç (PNG, PDF, Word)' +
      '<input type="file" accept=".png,.pdf,.doc,.docx,.htm,.html,image/png,application/pdf,application/msword" style="display:none" onchange="NobetCloud.ojFile(this)"></label></div>' +
      '<div id="ncOjStatus" class="nc-oj-status">' + (S.ojHow ? ojHowText(S.ojHow) : '') + '</div>';
    if (!m) { box.innerHTML = h; return; }
    var opts = ojOptions();
    h += '<datalist id="ncOjOpts">' + opts.map(function (x) { return '<option value="' + esc(x) + '">'; }).join('') + '</datalist>' +
      '<label class="nc-label">Başlık (ay ve yıl)</label><input class="nc-input" maxlength="40" value="' + esc(m.title) + '" oninput="NobetCloud.ojSet(\'title\',-1,-1,this.value)">' +
      '<div class="nc-oj-wrap"><table class="nc-oj-table"><thead><tr>' + m.head.map(function (t, c) {
        return '<th><textarea rows="2" oninput="NobetCloud.ojSet(\'head\',-1,' + c + ',this.value)">' + esc(t) + '</textarea></th>';
      }).join('') + '<th></th></tr></thead><tbody>' + m.rows.map(function (r, i) {
        return '<tr>' + r.map(function (v, c) {
          return '<td><input value="' + esc(v) + '"' + (c ? ' list="ncOjOpts"' : '') + ' oninput="NobetCloud.ojSet(\'cell\',' + i + ',' + c + ',this.value)"></td>';
        }).join('') + '<td><button type="button" class="nc-pc-pen nc-pc-del" title="Bu satırı sil" onclick="NobetCloud.ojRow(' + i + ')"><i class="fas fa-trash"></i></button></td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<label class="nc-label">Not (çıktının altında görünür; boş bırakırsanız not eklenmez)</label><textarea class="nc-input" rows="3" maxlength="2000" oninput="NobetCloud.ojSet(\'note\',-1,-1,this.value)">' + esc(m.note) + '</textarea>' +
      '<div class="nc-toolbar" style="margin-top:10px;justify-content:flex-end">' +
      '<button class="btn" style="background:#059669;color:#fff" onclick="NobetCloud.ojExport(\'png\')"><i class="fas fa-file-image"></i> Joker PNG</button>' +
      '<button class="btn btn-primary" style="background:#1e40af" onclick="NobetCloud.ojExport(\'word\')"><i class="fas fa-file-word"></i> Joker Word</button>' +
      '<button class="btn btn-danger" style="background:#b91c1c" onclick="NobetCloud.ojExport(\'pdf\')"><i class="fas fa-file-pdf"></i> Joker PDF</button></div>';
    box.innerHTML = h;
  }
  function ojHowText(how) {
    if (how === 'data') return '<span class="nc-oj-ok"><i class="fas fa-check-circle"></i> Liste dosyadaki kayıttan birebir yüklendi.</span>';
    if (how === 'text') return '<span class="nc-oj-warn"><i class="fas fa-exclamation-triangle"></i> Bu dosya eski sürümde üretilmiş; liste dosyadaki yazılardan okundu. Lütfen kontrol edin.</span>';
    if (how === 'ocr') return '<span class="nc-oj-warn"><i class="fas fa-exclamation-triangle"></i> Bu PNG eski sürümde üretilmiş; liste görüntüden okundu. Okuma hataları olabilir, lütfen her satırı kontrol edip düzeltin.</span>';
    return '';
  }
  async function ojFile(inp) {
    var f = inp && inp.files && inp.files[0]; if (inp) inp.value = ''; if (!f) return;
    var go = async function () {
      ojStatus('<i class="fas fa-spinner fa-spin"></i> Dosya okunuyor…');
      try {
        var r = null, nm = f.name.toLowerCase();
        if (/\.pdf$/.test(nm) || f.type === 'application/pdf') r = await ojReadPdf(await f.arrayBuffer());
        else if (/\.png$/.test(nm) || f.type === 'image/png') r = await ojReadPng(f);
        else if (/\.docx$/.test(nm)) { alertBox('Okunamadı', 'Uygulamanın Word çıktısı .doc dosyasıdır. Bu .docx dosyası uygulamada üretilmemiş görünüyor; uygulamanın verdiği .doc, .pdf ya da .png dosyasını seçin.'); ojStatus(''); return; }
        else r = await ojReadWord(await f.text());
        if (!r || !r.m || !r.m.rows.length) { ojStatus(''); alertBox('Okunamadı', 'Bu dosyada joker listesi bulunamadı. Uygulamanın "Joker PNG", "Joker PDF" ya da "Joker Word" düğmeleriyle ürettiği dosyayı seçin.'); return; }
        S.oj = r.m; S.ojHow = r.how; renderOldJoker();
        toast('Joker listesi yüklendi', 'ok');
      } catch (e) { ojStatus(''); alertBox('Okunamadı', (e && e.message) || C.friendlyError(e)); }
    };
    if (S.oj) confirmBox('Yeni dosya yüklensin mi?', 'Ekrandaki liste ve yaptığınız düzeltmeler yerine seçtiğiniz dosya yüklenecek. Devam edilsin mi?', go); else go();
  }
  function ojSet(what, i, c, v) {
    var m = S.oj; if (!m) return;
    if (what === 'title') m.title = v; else if (what === 'note') m.note = v;
    else if (what === 'head' && c >= 0) m.head[c] = v; else if (what === 'cell' && m.rows[i]) m.rows[i][c] = v;
  }
  function ojRow(i) {
    var m = S.oj; if (!m || !m.rows[i]) return;
    confirmBox('Satırı sil', '"' + (m.rows[i][0] || '') + '" satırı listeden çıkarılacak. Devam edilsin mi?', function () { m.rows.splice(i, 1); renderOldJoker(); });
  }
  function ojDD(m) {
    var fs = 10, cnt = function (i) { return /serviste aktif/i.test(m.head[i] || ''); }, plain = ['servis', 'izinli', 'nöbet ertesi', '-', ''];
    var body = [m.head.map(function (t, i) { return { text: t, bold: i === 0, fontSize: i === 0 ? fs + 2 : cnt(i) ? fs : fs + 1, fillColor: '#dcfce7', alignment: 'center' }; })];
    m.rows.forEach(function (r) {
      body.push(r.map(function (v, i) {
        if (i === 0) return { text: v, fontSize: fs, alignment: 'center' };
        if (cnt(i)) return { text: v, fontSize: fs, color: '#475569', alignment: 'center' };
        var sp = plain.indexOf(String(v).trim().toLocaleLowerCase('tr')) < 0;
        return { text: v, fontSize: fs, bold: sp, color: sp ? '#7c3aed' : '#334155', alignment: 'center' };
      }));
    });
    var dd = {
      pageSize: 'A4', pageOrientation: 'portrait', pageMargins: [20, 20, 20, 20],
      info: { title: 'Joker Çalışma Listesi', subject: OJ_TAG + ojEnc(m) },
      content: [
        { text: 'Selçuk Üniversitesi Nöroloji Anabilim Dalı', fontSize: 12, bold: true, alignment: 'center', margin: [0, 0, 0, 2] },
        { text: m.title || ' ', fontSize: 12, bold: true, alignment: 'center', margin: [0, 0, 0, 2] },
        { text: 'JOKER ÇALIŞMA LİSTESİ', fontSize: 12, bold: true, alignment: 'center', margin: [0, 0, 0, 10] },
        { table: { headerRows: 1, widths: m.head.map(function (t, i) { return i === 0 || cnt(i) ? 'auto' : '*'; }), body: body },
          layout: { hLineWidth: function () { return 0.5; }, vLineWidth: function () { return 0.5; }, hLineColor: function () { return '#aaa'; }, vLineColor: function () { return '#aaa'; },
            paddingTop: function () { return 4.5; }, paddingBottom: function () { return 4.5; } } }
      ]
    };
    if (m.note.trim()) { dd.content.push({ text: [{ text: 'Not: ', bold: true }, m.note.trim()], fontSize: 11, alignment: 'left', color: '#000000', margin: [0, 8, 0, 0] }); dd.pageSize = { width: 595.28, height: 'auto' }; }
    return dd;
  }
  function ojExport(kind) {
    var m = S.oj; if (!m) return;
    m = ojNorm(m); S.ojOut = m;
    if (typeof pdfMake === 'undefined') { alertBox('Çıktı alınamadı', 'PDF kitaplığı yüklenemedi; sayfayı yenileyip tekrar deneyin.'); return; }
    if (kind === 'pdf') { var p = pdfMake.createPdf(ojDD(m)); if (typeof window.nbPdfDownload === 'function') window.nbPdfDownload(p, 'joker_listesi_duzeltilmis.pdf'); else p.download('joker_listesi_duzeltilmis.pdf'); return; }
    if (kind === 'png') { if (typeof window.downloadPdfMakeAsPng === 'function') window.downloadPdfMakeAsPng(ojDD(m), 'joker_listesi_duzeltilmis.png'); return; }
    var e = function (v) { return esc(v).replace(/\n/g, '<br>'); }, plain = ['servis', 'izinli', 'nöbet ertesi', '-', ''];
    var html = '<html><head><meta charset="utf-8"></head><body>' + (m.title ? '<p style="text-align:center;font-weight:bold">' + esc(m.title) + ' — JOKER ÇALIŞMA LİSTESİ</p>' : '') +
      '<table border="1" style="border-collapse:collapse; width:100%;"><thead><tr style="background:#f3e8ff;">' + m.head.map(function (t, i) { return '<th' + (i ? ' style="font-weight:normal;"' : '') + '>' + e(t) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      m.rows.map(function (r) { return '<tr style="border-bottom: 1px solid #ddd;">' + r.map(function (v, i) { var sp = i > 0 && !/serviste aktif/i.test(m.head[i] || '') && plain.indexOf(String(v).trim().toLocaleLowerCase('tr')) < 0; return '<td style="' + (sp ? 'color:#7c3aed; font-weight:bold;' : '') + (i && /serviste aktif/i.test(m.head[i] || '') ? 'text-align:center;' : '') + '">' + e(v) + '</td>'; }).join('') + '</tr>'; }).join('') +
      '</tbody></table>' + (m.note.trim() ? '<p class="joker-note"><b>Not:</b> ' + e(m.note.trim()) + '</p>' : '') + '<!--' + OJ_TAG + ojEnc(m) + '--></body></html>';
    var b = new Blob([html], { type: 'application/msword' });
    if (typeof window.nbSaveFile === 'function') window.nbSaveFile(b, 'joker_listesi_duzeltilmis.doc', 'application/msword'); else deliverFile(b, 'joker_listesi_duzeltilmis.doc', 'application/msword');
  }

  // ------------------------------------------------------------------ Cinsiyet (app_settings 'assistant_gender', yalnızca yönetici)
  // Sistem adın ilk adından (Türkçe ad sözlüğü) kadın/erkek bulur; bulamazsa ya da ad iki cinsiyette de kullanılıyorsa boş bırakır.
  // Yöneticinin elle atadığı değer her zaman önce gelir: { set: { asistanId: 'K' | 'E' } }.
  // Asistan Listesi'nde adın solunda pembe kadın / mavi erkek simgesi; belirsizse gri "?" (tıklayınca atanır).
  // Süt İzni listesinde yalnızca kadın asistanlar görünür.
  var GENDER_F = ('ayşe fatma zeynep elif emine hatice merve büşra esra kübra zehra meryem sümeyye rabia tuğba özlem derya ebru gamze gül gülşen ' +
    'gülsüm hülya sevgi sevim songül şule tülay yasemin yeliz zerrin aslı aslıhan aylin aysel ayten aynur ayla aysu aybüke ayça ayçin aydan ' +
    'buse burcu betül beyza başak banu bahar berna berrin bilge birsen buket büşra canan cansu ceren cemile damla dilek dilara dilan didem ' +
    'duygu dudu ecem ece ecrin eda edanur ezgi elçin elvan emel esin esma eylül feride filiz funda fadime fatmanur fulya gizem gonca gökçe ' +
    'gözde gülay gülbahar gülcan güler gülizar gülnur gülsen gülten günay gizem hacer hande havva hilal hümeyra hazal ilknur ipek irem ' +
    'kader kevser kezban leyla lale melek melike meltem mine nazlı nazan nesrin neslihan nihal nilay nilgün nilüfer nur nuray nurcan nurten ' +
    'nursel öykü özge özden pelin pınar rukiye saadet sabriye sadiye safiye sakine selda selin selma semra serap seda sedef sema semiha ' +
    'serpil sevda sevil sevinç seyhan sibel simge sinem süheyla sultan şeyma şebnem şenay şerife şükran tuba tülin türkan ülkü ümran yağmur ' +
    'yıldız zeliha zübeyde zuhal nisa nisanur azra defne ela elanur eslem esila asya beren berra buğlem cemre duru ecrin elif iclal irmak ' +
    'meltem miray nehir nesibe öznur rümeysa sudenaz sude sena senanur şevval tuana zümra hilal hüsniye müzeyyen nermin perihan saliha ' +
    'serra şeyda tijen yaren yeşim zerrin aysun aysima ayşegül ayşenur fatmagül gülseren hatun hayriye kamile mukaddes münevver nazife ' +
    'necla nevin raziye refika rahime reyhan rüveyda sevtap tülay ümmühan vildan zekiye zehranur aleyna bengisu begüm berfin berivan ' +
    'beril çağla çiğdem dicle dilşad ebrar esmanur fadimana gülhan gülümser hanife hatice ilayda ilkay işıl kardelen kumru mehtap mihriban ' +
    'müge naz nagihan nilsu nurgül nurşen pakize rana reşide ruken sare semanur sena sennur sevcan sıla simay şeyma şilan tanyeli tuğçe ' +
    'yonca zahide zara zeynepnur esengül gülnaz gülşah hümeyra cennet cemre feyza feyzanur hira kübranur nursena rabianur ' +
    'sümeyra tuğba melisa melis mira nazlıcan yağız-k').split(/\s+/);
  var GENDER_M = ('ahmet mehmet mustafa ali hüseyin hasan ibrahim ismail osman yusuf murat ömer ramazan halil süleyman abdullah mahmut recep ' +
    'salih fatih kemal kadir emre burak serkan hakan erkan gökhan volkan onur oğuz okan orhan özkan cem can cengiz cihan coşkun erdem erdal ' +
    'ercan erhan erol ersin ertan ertuğrul ferhat fikret furkan gürkan harun hayati ilhan ilker kaan kerem koray levent mert metin muhammed ' +
    'muhammet musa nail necati nevzat nihat oktay orçun ozan rıza sedat selim selçuk semih serdar sinan şahin şükrü tamer taner tarık ' +
    'tayfun tolga tuncay turgay uğur ufuk ünal yakup yasin yavuz yılmaz yiğit yunus zafer ziya abdulkadir abdurrahman adem adnan alper alp ' +
    'arda aslan atakan avni aziz bahadır batuhan bekir bilal bora bülent caner celal cemal cevdet cüneyt davut doğan doğukan efe egemen ' +
    'emin emrah enes engin enver eren ergün eyüp faruk fevzi galip gazi güven haluk hamza hikmet hilmi hulusi irfan kamil kenan kubilay ' +
    'kürşat lütfü mazlum medeni mesut mithat muammer muharrem nazım nuri nusret oğuzhan ömür özgür polat rahmi rasim remzi rüştü sabri ' +
    'sadık sait salim sami samet savaş seçkin selahattin sercan sezer sezgin şenol şeref şevket tahir talat tamer taylan tekin tevfik ' +
    'turan tuncer turgut ulaş umut-e vahit vedat veli yahya yalçın yaşar yücel zekeriya zeki berkay berk barış baran batu berkan berkant ' +
    'bilgehan boran burhan çağatay çağlar çetin deniz-e doruk ekrem eray erdi erdinç erman ertunç eyüphan göktuğ gökay görkem-e hakkı halit ' +
    'hamdi hayrettin hüsnü işık-e kağan kazım kerim kutay mehmetali melih mücahit nebi necip nedim nejat numan oğulcan onurcan orkun ' +
    'resul rıdvan sefa serhat serhan sertaç soner suat taha talha tayyip tuğrul utku yağız yasir yekta yetkin yusufcan zübeyir alican ' +
    'emirhan emir eymen kuzey miraç ömerfaruk poyraz ensar ayhan aykut aytaç aytekin bayram bünyamin cafer celil cumali dursun ' +
    'enis fahri feridun haydar hıdır ilyas kadri kasım kudret lokman maksut mevlüt muzaffer nurettin nurullah orhun reşat sadettin ' +
    'seyfettin seyit şaban şakir şemsettin tufan ümit-e veysel yalın zülfikar abdülkadir abdulsamet anıl arif asım atilla aydın-e baki ' +
    'barlas besim cemil cumhur ediz egehan eser-e fehmi feyzullah gökmen güray hilmi ihsan kayhan kerimcan mertcan necmettin oruç ' +
    'özcan ozgur rauf rüzgar-e sabahattin samed sefer sırrı şükrü tahsin tuna-e uğurcan yüksel zahit').split(/\s+/);
  // Hem kadın hem erkek adı olarak kullanılanlar: sistem atamaz, yöneticiye bırakır
  var GENDER_U = 'deniz umut ümit evren özgür aydın eser ilkay ilke tuna derin ege doğa bilge görkem ışık rüzgar yağız aytaç'.split(' ');
  var GENDER_MAP = null;
  function genderMap() {
    if (GENDER_MAP) return GENDER_MAP;
    var m = {}, u = {};
    GENDER_U.forEach(function (n) { u[n] = 1; });
    GENDER_F.forEach(function (n) { n = n.replace(/-.*$/, ''); if (n && !u[n]) m[n] = 'K'; });
    GENDER_M.forEach(function (n) { n = n.replace(/-.*$/, ''); if (!n || u[n]) return; m[n] = m[n] === 'K' ? 'U' : 'E'; });
    Object.keys(u).forEach(function (n) { m[n] = 'U'; });
    GENDER_MAP = m; return m;
  }
  // Addan tahmin: ilk ad (ve soyad hariç diğer adlar) sözlükte aranır. 'K' | 'E' | '' (belirsiz)
  function genderGuess(fullName) {
    var t = String(fullName || '').replace(/\b(dr|uzm|prof|doç|op)\.?\s+/gi, ' ').trim().toLocaleLowerCase('tr-TR').split(/\s+/).filter(Boolean);
    if (!t.length) return '';
    var names = t.length > 1 ? t.slice(0, -1) : t, m = genderMap(), seen = '';
    for (var i = 0; i < names.length; i++) {
      var g = m[names[i]];
      if (g === 'K' || g === 'E') { if (seen && seen !== g) return ''; seen = g; if (i === 0) break; }
    }
    return seen;
  }
  async function loadGender() {
    try {
      var r = await C.getClient().from('app_settings').select('*').eq('key', 'assistant_gender').maybeSingle();
      if (r.error) return;
      var set = (r.data && r.data.value && r.data.value.set && typeof r.data.value.set === 'object') ? r.data.value.set : {};
      S.gender = { row: r.data || null, set: set };
    } catch (e) { return; }
    gicoRefresh();
    if (isPanelOpen() && S.tab === 'assistants') renderPanel();
    if ($('ncMilkBody') && !S.milkDirty) renderMilk();
  }
  // Atanmış (elle) ya da tahmin edilen cinsiyet: { g: 'K'|'E'|'', manual: bool }
  function genderOf(a) {
    var set = (S.gender && S.gender.set) || {}, v = a && set[a.id];
    if (v === 'K' || v === 'E') return { g: v, manual: true };
    return { g: genderGuess(a && a.full_name), manual: false };
  }
  function genderIcon(a) {
    var x = genderOf(a);
    var tip = x.g === 'K' ? 'Kadın' : x.g === 'E' ? 'Erkek' : 'Cinsiyet belirlenemedi — atamak için tıklayın';
    if (x.g) tip += x.manual ? ' (sizin atamanız) — değiştirmek için tıklayın' : ' (isimden) — değiştirmek için tıklayın';
    return '<button type="button" class="nc-gender ' + (x.g === 'K' ? 'k' : x.g === 'E' ? 'e' : 'u') + '" title="' + esc(tip) + '" data-a="' + esc(a.id) + '" onclick="NobetCloud.genderEdit(this.getAttribute(\'data-a\'))">' +
      '<i class="fas ' + (x.g === 'K' ? 'fa-person-dress' : x.g === 'E' ? 'fa-person' : 'fa-question') + '"></i></button>';
  }
  function genderEdit(id) {
    var a = findAs(id); if (!a) return;
    if (!S.isAdmin) return openLogin(function () { genderEdit(id); });
    var x = genderOf(a), guess = genderGuess(a.full_name);
    ensureModal('ncGenderModal', '<div class="modal-content nc-modal-sm nc-gender-modal"><div class="modal-header"><h2><i class="fas fa-venus-mars" style="color:#7c3aed"></i> Cinsiyet</h2><span class="close-modal" onclick="NobetCloud.close(\'ncGenderModal\')">&times;</span></div><div id="ncGenderBody"></div></div>');
    $('ncGenderModal').style.zIndex = 4100;
    $('ncGenderBody').innerHTML = '<p style="margin:0 0 6px"><b>' + esc(a.full_name) + '</b></p>' +
      '<p class="nc-hint" style="margin:0 0 10px">' + (guess ? 'Sistem isimden <b>' + (guess === 'K' ? 'Kadın' : 'Erkek') + '</b> olarak belirledi.' : 'Sistem bu isimden cinsiyeti belirleyemedi.') +
      (x.manual ? ' Şu an sizin atamanız geçerli: <b>' + (x.g === 'K' ? 'Kadın' : 'Erkek') + '</b>.' : '') + '</p>' +
      '<div class="nc-gender-pick">' +
      '<button type="button" class="nc-gpick k' + (x.g === 'K' ? ' sel' : '') + '" onclick="NobetCloud.genderSet(\'' + a.id + '\',\'K\')"><i class="fas fa-person-dress"></i> Kadın</button>' +
      '<button type="button" class="nc-gpick e' + (x.g === 'E' ? ' sel' : '') + '" onclick="NobetCloud.genderSet(\'' + a.id + '\',\'E\')"><i class="fas fa-person"></i> Erkek</button></div>' +
      (x.manual ? '<button type="button" class="btn btn-ghost nc-ghost" style="margin-top:10px;width:100%" onclick="NobetCloud.genderSet(\'' + a.id + '\',\'\')"><i class="fas fa-undo"></i> Atamamı kaldır, isimden belirlensin</button>' : '');
    show('ncGenderModal');
  }
  async function genderSet(id, g) {
    var c = C.getClient(), row = S.gender && S.gender.row;
    var set = JSON.parse(JSON.stringify((S.gender && S.gender.set) || {}));
    if (g === 'K' || g === 'E') set[id] = g; else delete set[id];
    var r = row ? await c.from('app_settings').update({ value: { set: set } }).eq('key', 'assistant_gender').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'assistant_gender', value: { set: set } }).select();
    if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Başka bir oturumda değişti; güncel hâli yüklendi, tekrar deneyin.'); return loadGender(); }
    S.gender = { row: r.data[0], set: set };
    gicoRefresh();
    NobetCloud.close('ncGenderModal'); toast('Cinsiyet kaydedildi', 'ok');
    if (isPanelOpen() && S.tab === 'assistants') renderPanel();
    if ($('ncMilkBody') && !S.milkDirty) renderMilk();
  }
  // Ekranda asistan adı geçen her yerde (admin paneli ve nöbet programı) adın soluna pembe kadın / mavi erkek simgesi.
  // Simge yalnızca ekran içindir: PNG/PDF/Word çıktıları veriden üretilir (simge girmez), yazdırmada da gizlenir.
  // Hariç: 3. Çalışma Yerleri sayfası, admin panelinde "Çalışma ve Nöbet Yerleri", seçim kutuları ve yazı alanları.
  // Simgenin metni yoktur ve tıklamayı geçirir; programın okuduğu ad ve tıklama davranışı değişmez.
  var GICO_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, SELECT: 1, OPTION: 1, INPUT: 1, TEXTAREA: 1, NOSCRIPT: 1, svg: 1, SVG: 1 };
  var GICO_SKIP_AREA = '#p3, #finalJokerPreview, [data-nc-group="places"], [data-no-gico], [contenteditable=""], [contenteditable="true"], .nc-gender-pick, #ncGenderModal';
  var gicoTimer = null, gicoObs = null, gicoRx = null, gicoKey = '';
  function gicoIndex() {
    var list = (S.defs && S.defs.assistants) || [], by = {}, names = [];
    list.forEach(function (a) {
      var g = genderOf(a).g, n = String(a.full_name || '').trim(); if (!g || n.length < 3) return;
      var k = n.toLocaleUpperCase('tr-TR'); if (by[k] && by[k] !== g) { by[k] = 'X'; return; } by[k] = g; names.push(n);
    });
    var key = names.map(function (n) { return n + by[n.toLocaleUpperCase('tr-TR')]; }).sort().join('|');
    if (key !== gicoKey) {
      gicoKey = key;
      var esc2 = function (x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
      names.sort(function (a, b) { return b.length - a.length; });
      gicoRx = names.length ? new RegExp('^(' + names.map(esc2).join('|') + ')(?=$|[\\s,(:\\-–])', 'i') : null;
    }
    return by;
  }
  function gicoMake(g) {
    var i = document.createElement('i');
    i.className = 'nc-gico fas ' + (g === 'K' ? 'fa-person-dress k' : 'fa-person e');
    i.setAttribute('aria-hidden', 'true'); i.setAttribute('data-g', g);
    return i;
  }
  function gicoScan() {
    gicoTimer = null;
    var by = gicoIndex(); if (!gicoRx || !document.body) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null), todo = [], node;
    // Sonuç sayfasındaki Joker Listesi Önizlemesi'nde simge gösterilmez (daha önce eklenmiş olanlar da kaldırılır)
    try { var jp = document.getElementById('finalJokerPreview'); if (jp) jp.querySelectorAll('.nc-gico').forEach(function (x) { x.remove(); }); } catch (e) {}
    while ((node = walker.nextNode())) {
      var t = node.nodeValue; if (!t || t.length < 3 || t.length > 120) continue;
      var tt = t.replace(/^\s+/, ''); var m = gicoRx.exec(tt); if (!m) continue;
      var p = node.parentNode; if (!p || p.nodeType !== 1 || GICO_SKIP_TAGS[p.nodeName]) continue;
      var g = by[m[1].toLocaleUpperCase('tr-TR')]; if (g !== 'K' && g !== 'E') continue;
      var prev = node.previousSibling;
      while (prev && prev.nodeType === 3 && !prev.nodeValue.trim()) prev = prev.previousSibling;
      if (prev && prev.nodeType === 1 && prev.classList && prev.classList.contains('nc-gico')) { if (prev.getAttribute('data-g') !== g) todo.push([node, g, prev]); continue; }
      if (prev && prev.nodeType === 1 && prev.classList && prev.classList.contains('nc-gender')) continue; // Asistan Listesi'nde tıklanır simge zaten var
      if (p.closest && (p.closest(GICO_SKIP_AREA) || p.closest('.nc-name') && p.closest('.nc-item') && p.closest('.nc-item').querySelector('.nc-gender'))) continue;
      todo.push([node, g, null]);
    }
    if (!todo.length) return;
    if (gicoObs) gicoObs.disconnect();
    todo.forEach(function (x) { if (x[2]) x[2].remove(); if (x[0].parentNode) x[0].parentNode.insertBefore(gicoMake(x[1]), x[0]); });
    gicoObserve();
  }
  function gicoSoon() { if (!gicoTimer) gicoTimer = setTimeout(gicoScan, 150); }
  function gicoObserve() {
    if (!window.MutationObserver || !document.body) return;
    if (!gicoObs) gicoObs = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var t = muts[i].target;
        if (muts[i].type === 'characterData' || (muts[i].addedNodes && muts[i].addedNodes.length) ) { gicoSoon(); return; }
        if (t && t.classList && t.classList.contains('nc-gico')) continue;
      }
    });
    gicoObs.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  function gicoStart() { gicoObserve(); gicoSoon(); }
  // Cinsiyet ya da asistan listesi değişince simgeler yenilenir
  function gicoRefresh() { gicoKey = ''; document.querySelectorAll('.nc-gico').forEach(function (e) { e.remove(); }); gicoSoon(); }

  function genderUnknown() { return activeAssistants().filter(function (a) { return !genderOf(a).g; }); }

  // ------------------------------------------------------------------ Süt İzni (app_settings 'milk_leave', yalnızca yönetici)
  // { list: { asistanId: '13:30' | '15:30' | '' }, days: { asistanId: { 'YYYY-MM-DD': '13:30' | '15:30' } } }
  // list: her hafta içi gün geçerli saat (boş = yalnızca takvimde işaretli günler). days: takvimden güne özel saat (list'in önüne geçer).
  // Hafta sonu takvimde işaretlenemez. 6. Joker sayfası: süt iznindeki asistan özellikli bir birimde tek başına çalışıyorsa,
  // o gün çıkış saatinden sonra birimin boş kaldığı kırmızı uyarıyla gösterilir (ilerlemeyi engellemez).
  var MILK_TIMES = ['13:30', '15:30'];
  var MILK_DOW = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'];
  var MILK_AY = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  function milkClean(v) {
    var list = {}, days = {};
    var L = (v && v.list && typeof v.list === 'object') ? v.list : {}, D = (v && v.days && typeof v.days === 'object') ? v.days : {};
    Object.keys(L).forEach(function (id) { list[id] = MILK_TIMES.indexOf(L[id]) >= 0 ? L[id] : ''; });
    Object.keys(D).forEach(function (id) {
      var o = {}; Object.keys(D[id] || {}).forEach(function (k) { if (/^\d{4}-\d{2}-\d{2}$/.test(k) && MILK_TIMES.indexOf(D[id][k]) >= 0 && !milkIsWeekend(k)) o[k] = D[id][k]; });
      if (Object.keys(o).length) { days[id] = o; if (list[id] === undefined) list[id] = ''; }
    });
    return { list: list, days: days };
  }
  function milkIsWeekend(ds) { var p = ds.split('-'), d = new Date(+p[0], +p[1] - 1, +p[2]).getDay(); return d === 0 || d === 6; }
  async function loadMilk() {
    try {
      var r = await C.getClient().from('app_settings').select('*').eq('key', 'milk_leave').maybeSingle();
      if (r.error) return;
      var c = milkClean(r.data && r.data.value);
      S.milk = { row: r.data || null, list: c.list, days: c.days };
    } catch (e) { return; }
    milkChanged();
  }
  function milkChanged() {
    try { if (typeof window.refreshYbJokerWarnings === 'function') window.refreshYbJokerWarnings(); } catch (e) {}
    if ($('ncMilkBody') && !S.milkDirty) { S.milkDraft = null; renderMilk(); }
  }
  // Program (index.html) için: o gün (YYYY-MM-DD) süt izninde olanların adı → çıkış saati. Tarih verilmezse varsayılan saatler.
  window.__nobetMilkByName = function (ds) {
    var out = {}, m = S.milk || {}, list = m.list || {}, days = m.days || {};
    if (ds && /^\d{4}-\d{2}-\d{2}$/.test(ds) && milkIsWeekend(ds)) return out; // hafta sonu süt izni yok
    ((S.defs && S.defs.assistants) || []).forEach(function (a) {
      if (!a.is_active || list[a.id] === undefined || genderOf(a).g === 'E') return;
      var t = (ds && days[a.id] && days[a.id][ds]) || list[a.id];
      if (MILK_TIMES.indexOf(t) >= 0) out[String(a.full_name || '').trim()] = t;
    });
    return out;
  };
  function milkStartMonth() {
    var el = document.getElementById('startDate'), v = el && el.value;
    var m = /^(\d{4})-(\d{2})/.exec(v || ''); if (m) return { y: +m[1], m: +m[2] - 1 };
    var d = new Date(); return { y: d.getFullYear(), m: d.getMonth() };
  }
  function openMilk() {
    S.milkDraft = null; S.milkDirty = false; S.milkCal = null;
    ensureModal('ncMilkModal', '<div class="modal-content nc-modal-sm nc-milk-modal">' +
      '<div class="modal-header"><h2><i class="fas fa-baby" style="color:#db2777"></i> Süt İzni</h2><span class="close-modal" onclick="NobetCloud.close(\'ncMilkModal\')">&times;</span></div>' +
      '<div id="ncMilkBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
    $('ncMilkModal').style.zIndex = 4000;
    show('ncMilkModal');
    loadMilk().then(renderMilk);
  }
  function milkDayCount(id) { var d = S.milkDraft && S.milkDraft.days[id]; return d ? Object.keys(d).length : 0; }
  function renderMilkCal(id) {
    var c = S.milkCal, d = (S.milkDraft.days[id] = S.milkDraft.days[id] || {}), brush = c.brush;
    var first = new Date(c.y, c.m, 1), lead = (first.getDay() + 6) % 7, n = new Date(c.y, c.m + 1, 0).getDate();
    var pad = function (x) { return String(x).padStart(2, '0'); };
    var h = '<div class="nc-milk-cal"><div class="nc-milk-calbar">' +
      '<button type="button" class="nc-milk-nav" onclick="NobetCloud.milkMonth(-1)" title="Önceki ay"><i class="fas fa-chevron-left"></i></button>' +
      '<b>' + MILK_AY[c.m] + ' ' + c.y + '</b>' +
      '<button type="button" class="nc-milk-nav" onclick="NobetCloud.milkMonth(1)" title="Sonraki ay"><i class="fas fa-chevron-right"></i></button>' +
      '<span class="nc-milk-brush">İşaretle: ' + ['13:30', '15:30', ''].map(function (x) {
        return '<button type="button" class="nc-milk-b' + (brush === x ? ' sel' : '') + (x ? '' : ' del') + '" data-t="' + x + '" onclick="NobetCloud.milkBrush(this.getAttribute(\'data-t\'))">' + (x || '<i class="fas fa-eraser"></i> Sil') + '</button>';
      }).join('') + '</span></div>' +
      '<div class="nc-milk-grid">' + MILK_DOW.map(function (w, i) { return '<div class="nc-milk-dow' + (i > 4 ? ' we' : '') + '">' + w + '</div>'; }).join('');
    for (var i = 0; i < lead; i++) h += '<div></div>';
    for (var day = 1; day <= n; day++) {
      var ds = c.y + '-' + pad(c.m + 1) + '-' + pad(day), dow = new Date(c.y, c.m, day).getDay(), we = dow === 0 || dow === 6, t = d[ds];
      if (we) h += '<div class="nc-milk-day we" title="Hafta sonu işaretlenemez"><span>' + day + '</span></div>';
      else h += '<button type="button" class="nc-milk-day' + (t ? ' t' + t.slice(0, 2) : '') + '" data-d="' + ds + '" onclick="NobetCloud.milkDay(this.getAttribute(\'data-d\'))"><span>' + day + '</span><small>' + (t || '') + '</small></button>';
    }
    h += '</div><p class="nc-hint" style="margin:6px 0 0">Üstten saati seçip günlere dokunun; aynı saate tekrar dokunmak o günü temizler. Yalnızca işaretli günler süt izni sayılır.' +
      (S.milkDraft.list[id] ? ' Şu an her hafta içi gün <b>' + S.milkDraft.list[id] + '</b> seçili; takvimden gün işaretlerseniz bu sabit saatin kaldırılması sorulur.' : '') +
      ' Hafta sonları işaretlenemez.</p></div>';
    return h;
  }
  function renderMilk() {
    var box = $('ncMilkBody'); if (!box) return;
    if (!S.milkDraft) S.milkDraft = JSON.parse(JSON.stringify({ list: (S.milk && S.milk.list) || {}, days: (S.milk && S.milk.days) || {} }));
    var d = S.milkDraft, act = milkAssistants(), unk = genderUnknown();
    var n = act.filter(function (a) { return d.list[a.id] !== undefined; }).length;
    var h = '<p class="nc-hint"><i class="fas fa-info-circle"></i> Süt izninde olan asistanları seçin. Her gün aynı saatte çıkıyorsa <b>13:30</b> ya da <b>15:30</b> seçin; günlere göre değişiyorsa <b>Takvim</b>\'den gün gün işaretleyin. Bir kişi için ikisinden yalnızca biri kullanılır; birinden diğerine geçerken size sorulur. ' +
      'Süt iznindeki asistan bir özellikli birimde tek başına çalışıyorsa <b>6. Joker</b> sayfasında o saatten sonra birimin boş kaldığı kırmızı uyarıyla gösterilir; liste hazırlamanız engellenmez. ' +
      'Değişiklikler en altta <b>Onayla</b> deyince kaydedilir.</p>' +
      (unk.length ? '<p class="nc-hint" style="color:#b45309"><i class="fas fa-venus-mars"></i> Bu listede yalnızca kadın asistanlar var. Cinsiyeti belirlenemeyen ' + unk.length + ' kişi listede görünmüyor (' + unk.map(function (a) { return esc(a.full_name); }).join(', ') + '); Asistan Listesi\'nde adın solundaki ? simgesinden atayabilirsiniz.</p>' : '') +
      '<h3 class="nc-h3">Kadın asistanlar <span class="nc-count">' + n + ' seçili</span></h3>' + (act.length ? '' : '<p class="nc-empty">Kadın asistan yok.</p>') + '<div class="nc-genlist nc-milk-list">' +
      act.map(function (a) {
        var on = d.list[a.id] !== undefined, t = d.list[a.id], dc = milkDayCount(a.id), open = S.milkCal && S.milkCal.id === a.id;
        return '<div class="nc-milk-row' + (on ? ' on' : '') + '"><label class="nc-milk-nm"><input type="checkbox" ' + (on ? 'checked' : '') + ' data-a="' + esc(a.id) + '" onchange="NobetCloud.milkPick(this.getAttribute(\'data-a\'),this.checked)"> ' + esc(a.full_name) + '</label>' +
          '<span class="nc-milk-times">' + MILK_TIMES.map(function (x) {
            return '<button type="button" class="nc-milk-t' + (on && t === x ? ' sel' : '') + '"' + (on ? '' : ' disabled') + ' data-a="' + esc(a.id) + '" data-t="' + x + '" onclick="NobetCloud.milkTime(this.getAttribute(\'data-a\'),this.getAttribute(\'data-t\'))"><i class="far fa-clock"></i> ' + x + '</button>';
          }).join('') +
          '<button type="button" class="nc-milk-t nc-milk-calbtn' + (open ? ' sel' : '') + '"' + (on ? '' : ' disabled') + ' data-a="' + esc(a.id) + '" onclick="NobetCloud.milkCal(this.getAttribute(\'data-a\'))"><i class="far fa-calendar-alt"></i> Takvim' + (dc ? ' (' + dc + ' gün)' : '') + '</button></span>' +
          (on && open ? renderMilkCal(a.id) : '') + '</div>';
      }).join('') + '</div>' +
      '<div class="nc-row-end" style="margin-top:12px"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncMilkModal\')">Vazgeç</button>' +
      '<button class="btn btn-primary" id="ncMilkSave" onclick="NobetCloud.milkSave()"><i class="fas fa-check"></i> Onayla</button></div>';
    var sc = box.querySelector('.nc-milk-list'), top = sc ? sc.scrollTop : 0;
    box.innerHTML = h;
    sc = box.querySelector('.nc-milk-list'); if (sc) sc.scrollTop = top;
  }
  function milkPick(id, on) {
    if (!S.milkDraft) return; S.milkDirty = true;
    if (on) { if (S.milkDraft.list[id] === undefined) S.milkDraft.list[id] = ''; }
    else { delete S.milkDraft.list[id]; delete S.milkDraft.days[id]; if (S.milkCal && S.milkCal.id === id) S.milkCal = null; }
    renderMilk();
  }
  // Varsayılan saat: aynı saate tekrar basmak kaldırır (yalnızca takvim günleri kalır)
  // Bir kişi için ya sabit saat (her hafta içi gün) ya da takvimden gün gün saat kullanılır; ikisi karışmaz.
  // Takvimde işaretli gün varken sabit saat seçilirse önce takvim günlerinin kaldırılması sorulur.
  function milkTime(id, t) {
    if (!S.milkDraft || MILK_TIMES.indexOf(t) < 0 || S.milkDraft.list[id] === undefined) return;
    var go = function () { S.milkDirty = true; S.milkDraft.list[id] = S.milkDraft.list[id] === t ? '' : t; renderMilk(); };
    var n = milkDayCount(id);
    if (!n || S.milkDraft.list[id] === t) return go();
    var a = findAs(id);
    C.dialog({ title: 'Takvimdeki günler kaldırılsın mı?', message: (a ? a.full_name + ' için t' : 'T') + 'akvimde ' + n + ' gün işaretli (' + milkSummaryDays(S.milkDraft.days[id]) + ').\n\n' +
      'Her hafta içi gün ' + t + ' seçmek için takvimdeki işaretli günler kaldırılacak. Onaylıyor musunuz?', okText: 'Evet, kaldır', cancelText: 'Vazgeç' })
      .then(function (ok) { if (!ok) return; delete S.milkDraft.days[id]; if (S.milkCal && S.milkCal.id === id) S.milkCal = null; go(); });
  }
  function milkCal(id) {
    if (!S.milkDraft || S.milkDraft.list[id] === undefined) return;
    if (S.milkCal && S.milkCal.id === id) S.milkCal = null;
    else { var s = milkStartMonth(); S.milkCal = { id: id, y: s.y, m: s.m, brush: S.milkCal ? S.milkCal.brush : '13:30' }; }
    renderMilk();
  }
  function milkMonth(k) { var c = S.milkCal; if (!c) return; var d = new Date(c.y, c.m + k, 1); c.y = d.getFullYear(); c.m = d.getMonth(); renderMilk(); }
  function milkBrush(t) { if (!S.milkCal) return; S.milkCal.brush = MILK_TIMES.indexOf(t) >= 0 ? t : ''; renderMilk(); }
  function milkDay(ds) {
    var c = S.milkCal; if (!c || !S.milkDraft || !/^\d{4}-\d{2}-\d{2}$/.test(ds) || milkIsWeekend(ds)) return;
    var id = c.id, fixed = S.milkDraft.list[id];
    var go = function () {
      var d = (S.milkDraft.days[id] = S.milkDraft.days[id] || {});
      S.milkDirty = true;
      if (!c.brush || d[ds] === c.brush) delete d[ds]; else d[ds] = c.brush;
      if (!Object.keys(d).length) delete S.milkDraft.days[id];
      renderMilk();
    };
    // Sabit saat seçiliyken takvimden gün işaretlenirse önce sabit saatin kaldırılması sorulur (ikisi karışmaz)
    if (fixed && c.brush) {
      var a = findAs(id);
      return C.dialog({ title: 'Sabit saat kaldırılsın mı?', message: (a ? a.full_name + ' için h' : 'H') + 'er hafta içi gün ' + fixed + ' seçili.\n\nTakvimden gün gün saat seçmek için bu sabit saat kaldırılacak; yalnızca takvimde işaretlediğiniz günler geçerli olur. Onaylıyor musunuz?', okText: 'Evet, kaldır', cancelText: 'Vazgeç' })
        .then(function (ok) { if (!ok) return; S.milkDraft.list[id] = ''; go(); });
    }
    go();
  }
  function milkSummaryDays(o) {
    var by = { '13:30': [], '15:30': [] };
    Object.keys(o || {}).sort().forEach(function (k) { var p = k.split('-'); by[o[k]].push(+p[2] + '.' + (+p[1])); });
    return MILK_TIMES.filter(function (t) { return by[t].length; }).map(function (t) { return t + ': ' + by[t].join(', '); }).join('; ');
  }
  // Süt İzni yalnızca kadın asistanlar için (elle atanmış ya da isimden belirlenmiş)
  function milkAssistants() { return activeAssistants().filter(function (a) { return genderOf(a).g === 'K'; }); }
  function milkSave() {
    var d = S.milkDraft || { list: {}, days: {} }, act = milkAssistants();
    var sel = act.filter(function (a) { return d.list[a.id] !== undefined; });
    var none = sel.filter(function (a) { return !d.list[a.id] && !milkDayCount(a.id); });
    if (none.length) { alertBox('Saat seçin', 'Şu asistanlar için çıkış saati (13:30 ya da 15:30) seçilmedi, takvimde de gün işaretlenmedi: ' + none.map(function (a) { return a.full_name; }).join(', ') + '.'); return; }
    var value = milkClean({ list: d.list, days: d.days });
    Object.keys(value.list).forEach(function (id) { if (!sel.some(function (a) { return a.id === id; })) { delete value.list[id]; delete value.days[id]; } });
    var msg = sel.length ? 'Süt izninde olacak asistanlar:\n' + sel.map(function (a) {
      var parts = []; if (d.list[a.id]) parts.push('her hafta içi gün ' + d.list[a.id] + '\'da çıkar');
      if (milkDayCount(a.id)) parts.push((d.list[a.id] ? 'takvimdeki günler — ' : 'yalnızca takvimdeki günler — ') + milkSummaryDays(value.days[a.id]));
      return '• ' + a.full_name + ': ' + parts.join('; ');
    }).join('\n') : 'Hiçbir asistan süt izninde olmayacak.';
    C.dialog({ title: 'Süt İzni onayı', message: msg + '\n\nKaydedilsin mi?', okText: 'Onayla', cancelText: 'Vazgeç' }).then(async function (ok) {
      if (!ok) return;
      var c = C.getClient(), row = S.milk && S.milk.row;
      var r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'milk_leave').eq('version', row.version).select()
                  : await c.from('app_settings').insert({ key: 'milk_leave', value: value }).select();
      if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Süt izni başka bir oturumda değişti; güncel hâli yüklendi.'); S.milkDirty = false; S.milkDraft = null; return loadMilk().then(renderMilk); }
      S.milk = { row: r.data[0], list: value.list, days: value.days }; S.milkDirty = false; S.milkDraft = null; S.milkCal = null;
      toast('Süt izni kaydedildi', 'ok');
      NobetCloud.close('ncMilkModal');
      milkChanged();
    });
  }

  // ------------------------------------------------------------------ Tarih seçme penceresi (telefonda da sorunsuz)
  // Tarayıcının kendi tarih seçicisi telefonda her kaydırmada "değişti" bildirip pencereyi kapattığı için kullanılmaz.
  // Elle yazma (01.01.2026, 01,01,2026, 01-01-2026, 01/01/2026, 01:01:2026, 1.1.26) + ay/yıl seçimi + gün tablosu.
  // Pencere yalnızca güne dokununca ya da "Kaydet"e basınca kapanır.
  function parseTrDate(s) {
    s = String(s == null ? '' : s).trim(); if (!s) return null;
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s), y, mo, d;
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else {
      m = /^(\d{1,2})\s*[.,\-\/:\s]\s*(\d{1,2})\s*[.,\-\/:\s]\s*(\d{2}|\d{4})$/.exec(s);
      if (!m) { m = /^(\d{2})(\d{2})(\d{4})$/.exec(s); }   // 01012026
      if (!m) return null;
      d = +m[1]; mo = +m[2]; y = +m[3]; if (m[3].length === 2) y += 2000;
    }
    if (y < 1950 || y > 2100 || mo < 1 || mo > 12 || d < 1) return null;
    var dt = new Date(y, mo - 1, d); if (dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  function isoToTr(iso) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? m[3] + '.' + m[2] + '.' + m[1] : ''; }
  var DP_AY = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
  // opts: { title, value (ISO), allowClear, minYear, maxYear, onPick(iso|'') }
  function datePick(opts) {
    opts = opts || {};
    var now = new Date(), cur = parseTrDate(opts.value);
    var y = cur ? +cur.slice(0, 4) : now.getFullYear(), m = cur ? +cur.slice(5, 7) - 1 : now.getMonth();
    S.dp = { opts: opts, y: y, m: m, sel: cur };
    ensureModal('ncDateModal', '<div class="modal-content nc-modal-sm nc-dp-modal"><div class="modal-header"><h2><i class="far fa-calendar-alt" style="color:var(--primary)"></i> <span id="ncDpTitle"></span></h2><span class="close-modal" onclick="NobetCloud.close(\'ncDateModal\')">&times;</span></div><div id="ncDpBody"></div></div>');
    $('ncDateModal').style.zIndex = 4300;
    $('ncDpTitle').textContent = opts.title || 'Tarih seçin';
    renderDatePick(true);
    show('ncDateModal');
  }
  function renderDatePick(first) {
    var st = S.dp, box = $('ncDpBody'); if (!st || !box) return;
    var o = st.opts, minY = o.minYear || 1990, maxY = o.maxYear || (new Date().getFullYear() + 3);
    if (st.y < minY) minY = st.y; if (st.y > maxY) maxY = st.y;
    var lead = (new Date(st.y, st.m, 1).getDay() + 6) % 7, n = new Date(st.y, st.m + 1, 0).getDate();
    var pad = function (x) { return String(x).padStart(2, '0'); }, today = new Date(), tIso = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
    var top = '<label class="nc-label">Elle yazın (gün.ay.yıl)</label>' +
      '<div class="nc-toolbar" style="margin:0 0 4px"><input class="nc-input" id="ncDpTxt" inputmode="numeric" autocomplete="off" placeholder="ör. 01.01.2026" value="' + esc(isoToTr(st.sel)) + '" onkeydown="if(event.key===\'Enter\')NobetCloud.dpSave()" oninput="NobetCloud.dpTyped(this.value)">' +
      '<button type="button" class="btn btn-primary" onclick="NobetCloud.dpSave()"><i class="fas fa-check"></i> Kaydet</button></div>' +
      '<div id="ncDpErr" class="nc-err" style="min-height:1em"></div>' +
      '<p class="nc-hint" style="margin:0 0 8px">01.01.2026 · 01,01,2026 · 01-01-2026 · 01/01/2026 · 01:01:2026 biçimlerinin hepsi olur. Ya da aşağıdan ay ve yılı seçip güne dokunun.</p><div id="ncDpCal"></div>' +
      '<div class="nc-row-end" style="margin-top:10px">' + (o.allowClear && st.sel ? '<button type="button" class="btn btn-ghost nc-ghost" onclick="NobetCloud.dpPick(\'\')"><i class="fas fa-eraser"></i> Tarihi sil</button>' : '') +
      '<button type="button" class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncDateModal\')">Vazgeç</button></div>';
    if (first) box.innerHTML = top;
    var h = '<div class="nc-dp-bar"><button type="button" class="nc-milk-nav" onclick="NobetCloud.dpMonth(-1)" title="Önceki ay"><i class="fas fa-chevron-left"></i></button>' +
      '<select class="nc-input nc-dp-sel" onchange="NobetCloud.dpSet(\'m\',this.value)">' + DP_AY.map(function (a, i) { return '<option value="' + i + '"' + (i === st.m ? ' selected' : '') + '>' + a + '</option>'; }).join('') + '</select>' +
      '<select class="nc-input nc-dp-sel" onchange="NobetCloud.dpSet(\'y\',this.value)">';
    for (var yy = maxY; yy >= minY; yy--) h += '<option value="' + yy + '"' + (yy === st.y ? ' selected' : '') + '>' + yy + '</option>';
    h += '</select><button type="button" class="nc-milk-nav" onclick="NobetCloud.dpMonth(1)" title="Sonraki ay"><i class="fas fa-chevron-right"></i></button></div>' +
      '<div class="nc-milk-grid nc-dp-grid">' + MILK_DOW.map(function (w, i) { return '<div class="nc-milk-dow' + (i > 4 ? ' we' : '') + '">' + w + '</div>'; }).join('');
    for (var i = 0; i < lead; i++) h += '<div></div>';
    for (var d = 1; d <= n; d++) {
      var iso = st.y + '-' + pad(st.m + 1) + '-' + pad(d);
      h += '<button type="button" class="nc-dp-day' + (iso === st.sel ? ' sel' : '') + (iso === tIso ? ' today' : '') + '" data-d="' + iso + '" onclick="NobetCloud.dpPick(this.getAttribute(\'data-d\'))">' + d + '</button>';
    }
    h += '</div>';
    var cal = $('ncDpCal'); if (cal) cal.innerHTML = h;
    if (first) setTimeout(function () { var t = $('ncDpTxt'); if (t && !('ontouchstart' in window)) t.focus(); }, 30);
  }
  function dpSet(k, v) { var st = S.dp; if (!st) return; st[k] = +v; renderDatePick(); }
  function dpMonth(k) { var st = S.dp; if (!st) return; var d = new Date(st.y, st.m + k, 1); st.y = d.getFullYear(); st.m = d.getMonth(); renderDatePick(); }
  // Yazarken geçerli bir tarih olunca takvim o aya gider (kaydetmez)
  function dpTyped(v) {
    var st = S.dp, iso = parseTrDate(v), e = $('ncDpErr'); if (e) e.textContent = '';
    if (!st || !iso) return;
    var y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1;
    st.sel = iso; st.y = y; st.m = m;
    renderDatePick();   // yalnızca takvim kısmı yenilenir; yazı kutusu (ve telefon klavyesi) yerinde kalır
  }
  function dpSave() {
    var t = $('ncDpTxt'), v = t ? t.value.trim() : '', iso = parseTrDate(v);
    if (!v && S.dp && S.dp.opts.allowClear) return dpPick('');
    if (!iso) { var e = $('ncDpErr'); if (e) e.textContent = 'Tarih anlaşılamadı. Gün.ay.yıl olarak yazın (ör. 01.01.2026).'; return; }
    dpPick(iso);
  }
  function dpPick(iso) {
    var st = S.dp; if (!st) return;
    NobetCloud.close('ncDateModal'); S.dp = null;
    try { if (typeof st.opts.onPick === 'function') st.opts.onPick(iso || ''); } catch (e) { console.warn(e); }
  }

  // ------------------------------------------------------------------ İcapçı Öğretim Üyesi (app_settings 'oncall_faculty', yalnızca yönetici)
  // { faculty: [{ id, title, name }], weeks: [{ s: 'YYYY-MM-DD', e: 'YYYY-MM-DD', f: facultyId }], source: { file, at } }
  // Bir hafta s gününden (pazartesi 08:00) e gününe kadar sürer; e günü bir sonraki haftanındır.
  // Dosyadan (Word .docx, Excel, PDF, resim) yalnızca "Kliniği" başlıklı tablo okunur; "Polikliniği" tablosu yok sayılır.
  // Nöbet Word / PNG / PDF çıktılarındaki "İcapçı Öğretim Üyesi" sütunu buradan doldurulur.
  var ICAP_TITLES = ['Prof. Dr.', 'Doç. Dr.', 'Dr. Öğr. Üyesi', 'Uzm. Dr.', 'Dr.', ''];
  var ICAP_CACHE = 'nobetIcapCache_v1';
  function icapNorm(v) {
    v = v && typeof v === 'object' ? v : {};
    var fac = Array.isArray(v.faculty) ? v.faculty.filter(function (f) { return f && f.id && String(f.name || '').trim(); }).map(function (f) { return { id: String(f.id), title: String(f.title || ''), name: String(f.name).trim() }; }) : [];
    var ids = {}; fac.forEach(function (f) { ids[f.id] = 1; });
    var weeks = Array.isArray(v.weeks) ? v.weeks.filter(function (w) { return w && /^\d{4}-\d{2}-\d{2}$/.test(w.s) && /^\d{4}-\d{2}-\d{2}$/.test(w.e) && w.e > w.s; })
      .map(function (w) { return { s: w.s, e: w.e, f: ids[w.f] ? String(w.f) : '' }; }) : [];
    weeks.sort(function (a, b) { return a.s < b.s ? -1 : a.s > b.s ? 1 : 0; });
    return { faculty: fac, weeks: weeks, source: v.source && typeof v.source === 'object' ? { file: String(v.source.file || ''), at: String(v.source.at || '') } : null };
  }
  function icapData() {
    if (S.icap && S.icap.value) return S.icap.value;
    try { var c = JSON.parse(localStorage.getItem(ICAP_CACHE) || 'null'); if (c) return icapNorm(c); } catch (e) {}
    return icapNorm(null);
  }
  async function loadIcap() {
    try {
      var r = await C.getClient().from('app_settings').select('*').eq('key', 'oncall_faculty').maybeSingle();
      if (r.error) return;
      if (!r.data && !S.isAdmin && S.icap) return;   // yönetici değilken boş yanıt eldeki listeyi silmesin
      S.icap = { row: r.data || null, value: icapNorm(r.data && r.data.value) };
      try { localStorage.setItem(ICAP_CACHE, JSON.stringify(S.icap.value)); } catch (e) {}
    } catch (e) { return; }
    icapWarnRefresh();
    if ($('ncIcapBody') && S.icapLoaded && !S.icapDirty) { S.icapDraft = null; renderIcap(); }
  }
  function icapLabel(f) { return f ? ((f.title ? f.title + ' ' : '') + f.name).trim() : ''; }
  function icapIso(x) { var m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(x || '').trim()); return m ? m[3] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[1]).padStart(2, '0') : (/^\d{4}-\d{2}-\d{2}$/.test(x) ? x : ''); }
  function icapAddDays(iso, n) { var p = iso.split('-'), d = new Date(+p[0], +p[1] - 1, +p[2] + n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function icapWeekOf(v, iso) { for (var i = 0; i < v.weeks.length; i++) { var w = v.weeks[i]; if (iso >= w.s && iso < w.e) return w; } return null; }
  // Program (index.html) için: tarih (gg.aa.yyyy ya da YYYY-AA-GG) → icapçı öğretim üyesi adı
  window.__nobetIcapByDate = function (d) {
    var iso = icapIso(d); if (!iso) return '';
    var v = icapData(), w = icapWeekOf(v, iso); if (!w || !w.f) return '';
    return icapLabel(v.faculty.filter(function (f) { return f.id === w.f; })[0]);
  };
  function icapScheduleMissing() {
    var sch = [];
    try { sch = (typeof schedule !== 'undefined' && Array.isArray(schedule)) ? schedule.map(function (r) { return r && r.date && r.date.full; }).filter(Boolean) : []; } catch (e) { sch = []; }
    if (!sch.length) return [];
    var pres = window.preservedIcapciMap || {};
    return sch.filter(function (full) { return !(pres[full] && String(pres[full]).trim()) && !window.__nobetIcapByDate(full); });
  }
  function icapRangesText(list) {
    if (!list.length) return '';
    var out = [], st = list[0], prev = list[0];
    for (var i = 1; i <= list.length; i++) {
      var cur = list[i];
      if (cur && icapIso(cur) === icapAddDays(icapIso(prev), 1)) { prev = cur; continue; }
      out.push(st === prev ? st : st + ' – ' + prev); st = prev = cur;
    }
    return out.join(', ');
  }
  // 7. Sonuç sayfasında uyarı kutusu
  function icapWarnRefresh() {
    var box = document.getElementById('ncIcapWarn'); if (!box) return;
    var miss = icapScheduleMissing();
    if (!miss.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
    box.innerHTML = '<i class="fas fa-user-tie"></i> <b>İcapçı öğretim üyesi bulunamadı:</b> ' + esc(icapRangesText(miss)) + ' (' + miss.length + ' gün). Bu günler çıktılarda boş kalır. Eklensin mi?' +
      ' <button type="button" class="btn btn-warning nc-icap-addbtn" onclick="NobetCloud.openIcap()"><i class="fas fa-plus"></i> İcapçı Ekle</button>';
    box.style.display = 'block';
  }
  // Nöbet çıktıları: eksik gün varsa önce sorulur
  function hookIcapExports() {
    ['exportWord', 'exportPDF', 'exportNobetPNG'].forEach(function (fn) {
      var o = window[fn]; if (typeof o !== 'function' || o.__icap) return;
      var w = function () {
        var self = this, args = arguments, miss = [];
        try { miss = icapScheduleMissing(); } catch (e) { miss = []; }
        if (!miss.length) return o.apply(self, args);
        C.dialog({ title: 'İcapçı öğretim üyesi bulunamadı', message: icapRangesText(miss) + ' (' + miss.length + ' gün) için icapçı öğretim üyesi kayıtlı değil; çıktıda bu günler boş kalır.\n\nŞimdi eklensin mi?', okText: 'İcapçı Ekle', cancelText: 'Eklemeden devam et' })
          .then(function (ok) { if (ok) openIcap(); else o.apply(self, args); });
      };
      w.__icap = true; window[fn] = w;
    });
    var nv = window.nav;
    if (typeof nv === 'function' && !nv.__icap) { var nw = function () { var r = nv.apply(this, arguments); setTimeout(icapWarnRefresh, 0); return r; }; nw.__icap = true; window.nav = nw; }
  }
  // --- Ad ve unvan ayrıştırma
  function icapFold(s) { return String(s || '').toLocaleLowerCase('tr-TR').replace(/[çğıöşüâîû]/g, function (c) { return { 'ç': 'c', 'ğ': 'g', 'ı': 'i', 'ö': 'o', 'ş': 's', 'ü': 'u', 'â': 'a', 'î': 'i', 'û': 'u' }[c]; }).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim(); }
  function icapParseName(raw) {
    var s = String(raw || '').replace(/\s+/g, ' ').trim(); if (!s) return null;
    var t = s.replace(/\./g, '. ').replace(/\s+/g, ' ').trim().split(' ');
    var low = function (x) { return icapFold(x).replace(/\s/g, ''); };
    var TT = { prof: 'p', doc: 'd', dr: 'r', ou: 'o', ogr: 'o', uyesi: 'o', uye: 'o', uzm: 'u', op: 'r', yrd: 'd', yard: 'd' }, seen = {}, i = 0;
    while (i < t.length) {
      var k = low(t[i]);
      if (TT[k]) { seen[TT[k]] = 1; i++; continue; }
      if ((k === 'o') && t[i + 1] && low(t[i + 1]) === 'u') { seen.o = 1; i += 2; continue; }
      break;
    }
    var name = t.slice(i).join(' ').replace(/\s+\./g, '.').trim(); if (!name) return null;
    var title = seen.p ? 'Prof. Dr.' : seen.d ? 'Doç. Dr.' : seen.o ? 'Dr. Öğr. Üyesi' : seen.u ? 'Uzm. Dr.' : seen.r ? 'Dr.' : '';
    return { title: title, name: name };
  }
  function icapKey(name) {
    var t = icapFold(name).split(' ').filter(function (x) { return x.length > 1; });
    return { last: t.length ? t[t.length - 1] : '', first: t.slice(0, -1) };
  }
  function icapFindFaculty(list, name) {
    var k = icapKey(name); if (!k.last) return null;
    var c = list.filter(function (f) { return icapKey(f.name).last === k.last; });
    if (c.length <= 1) return c[0] || null;
    return c.filter(function (f) { return icapKey(f.name).first.some(function (x) { return k.first.indexOf(x) >= 0; }); })[0] || null;
  }
  // --- Dosya okuma: her biçim satırlara ({s, cx} hücreleri) çevrilir, sonra aynı kuralla haftalar çıkarılır
  var ICAP_DATE = /(\d{1,2})\s*[.\/,]\s*(\d{1,2})\s*[.\/,]\s*(\d{4})/g;
  function icapCellDates(s) {
    var out = [], m; ICAP_DATE.lastIndex = 0;
    while ((m = ICAP_DATE.exec(String(s || '')))) { var iso = parseTrDate(m[1] + '.' + m[2] + '.' + m[3]); if (iso) out.push(iso); }
    return out;
  }
  function icapWeeksFromRows(rows) {
    var mode = '', pend = null, found = [], polSeen = false;
    var flush = function () { if (pend) pend.forEach(function (p) { if (p.names.length) found.push({ s: p.s, e: p.e, raw: p.names.join(' ').trim() }); }); pend = null; };
    rows.forEach(function (row) {
      var cells = row.filter(function (c) { return String(c.s || '').trim(); });
      if (!cells.length) return;
      var up = cells.map(function (c) { return c.s; }).join(' ').toLocaleUpperCase('tr-TR');
      if (/POL[İI]KL[İI]N/.test(up)) { flush(); mode = 'poli'; polSeen = true; return; }
      if (/KL[İI]N[İI][ĞG][İI]|SERV[İI]S[İI]/.test(up) && !icapCellDates(up).length) { flush(); mode = 'klinik'; return; }
      if (mode === 'poli') return;
      if (/^\s*(NOT|RAPORLAR)\s*:/.test(up)) { flush(); return; }
      var dc = cells.filter(function (c) { return icapCellDates(c.s).length; });
      if (dc.length && dc.length * 2 >= cells.length) {
        flush();
        pend = dc.map(function (c) { var d = icapCellDates(c.s); return { cx: c.cx, s: d.length > 1 ? d[0] : null, e: d.length > 1 ? d[1] : d[0], names: [] }; });
        return;
      }
      if (!pend) return;
      cells.forEach(function (c) {
        if (icapCellDates(c.s).length) return;
        var best = null, bd = Infinity; pend.forEach(function (p) { var dd = Math.abs(p.cx - c.cx); if (dd < bd) { bd = dd; best = p; } });
        if (best) best.names.push(String(c.s).replace(/\s+/g, ' ').trim());
      });
    });
    flush();
    // eksik/bozuk başlangıç tarihi: bir önceki haftanın bitişi (yoksa bitişten 7 gün önce)
    found.sort(function (a, b) { return (a.e < b.e ? -1 : 1); });
    for (var i = 0; i < found.length; i++) {
      var w = found[i];
      if (!w.s || w.s >= w.e) w.s = (i && found[i - 1].e < w.e) ? found[i - 1].e : icapAddDays(w.e, -7);
    }
    return { weeks: found, polSeen: polSeen };
  }
  async function icapRowsDocx(buf) {
    if (typeof JSZip === 'undefined') await ojLoadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js', function () { return typeof window.JSZip !== 'undefined'; });
    var zip = await JSZip.loadAsync(buf), f = zip.file('word/document.xml'); if (!f) throw new Error('Word dosyasının içi okunamadı.');
    var xml = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
    var W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    var txt = function (el) { return [].slice.call(el.getElementsByTagNameNS(W, 'p')).map(function (p) { return [].slice.call(p.getElementsByTagNameNS(W, 't')).map(function (t) { return t.textContent; }).join(''); }).join('\n'); };
    var body = xml.getElementsByTagNameNS(W, 'body')[0], rows = [];
    var walk = function (node) {
      [].slice.call(node.childNodes).forEach(function (ch) {
        if (ch.namespaceURI !== W) return;
        if (ch.localName === 'p') rows.push([{ s: txt({ getElementsByTagNameNS: function (ns, n) { return n === 'p' ? [ch] : []; } }), cx: 0 }]);
        else if (ch.localName === 'tbl') {
          [].slice.call(ch.childNodes).filter(function (r) { return r.localName === 'tr'; }).forEach(function (tr) {
            var cx = 0;
            rows.push([].slice.call(tr.childNodes).filter(function (c) { return c.localName === 'tc'; }).map(function (tc) {
              var span = tc.getElementsByTagNameNS(W, 'gridSpan')[0], n = span ? (+span.getAttributeNS(W, 'val') || +span.getAttribute('w:val') || 1) : 1;
              var cell = { s: txt(tc), cx: cx + (n - 1) / 2 }; cx += n; return cell;
            }));
          });
        } else if (ch.localName === 'sdt' || ch.localName === 'sdtContent') walk(ch);
      });
    };
    walk(body);
    return rows;
  }
  async function icapRowsXlsx(buf) {
    await ojLoadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js', function () { return typeof window.XLSX !== 'undefined'; });
    var wb = XLSX.read(buf, { type: 'array', cellDates: false }), rows = [];
    wb.SheetNames.forEach(function (sn) {
      XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false, defval: '' }).forEach(function (r) { rows.push(r.map(function (v, i) { return { s: String(v == null ? '' : v), cx: i }; })); });
    });
    return rows;
  }
  // Konumlu sözcüklerden (PDF metni / OCR) satır ve hücre
  function icapRowsFromItems(items) {
    items = items.filter(function (t) { return t.s && t.s.trim(); });
    if (!items.length) return [];
    var hs = items.map(function (t) { return t.h; }).sort(function (a, b) { return a - b; }), H = hs[Math.floor(hs.length / 2)] || 10;
    items.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
    var lines = [];
    items.forEach(function (t) {
      var L = null, bd = H * 0.55; lines.forEach(function (l) { var d = Math.abs(l.y - t.y); if (d < bd) { bd = d; L = l; } });
      if (!L) { L = { y: t.y, it: [] }; lines.push(L); } L.it.push(t); L.y = L.it.reduce(function (a, x) { return a + x.y; }, 0) / L.it.length;
    });
    lines.sort(function (a, b) { return a.y - b.y; });
    return lines.map(function (L) {
      L.it.sort(function (a, b) { return a.x - b.x; });
      var cells = [], cur = null;
      L.it.forEach(function (t) {
        if (cur && t.x - cur.x1 < H * 1.1) { cur.s += ' ' + t.s.trim(); cur.x1 = t.x + t.w; }
        else { cur = { s: t.s.trim(), x0: t.x, x1: t.x + t.w }; cells.push(cur); }
      });
      return cells.map(function (c) { return { s: c.s, cx: (c.x0 + c.x1) / 2 }; });
    });
  }
  async function icapRowsPdf(buf) {
    var lib = await ojPdfjs(), pdf = await lib.getDocument({ data: new Uint8Array(buf) }).promise, items = [], off = 0;
    for (var p = 1; p <= pdf.numPages; p++) {
      var page = await pdf.getPage(p), vh = page.view[3] - page.view[1], tc = await page.getTextContent();
      tc.items.forEach(function (it) { var tr = it.transform, h = Math.hypot(tr[2], tr[3]) || it.height || 10; items.push({ s: it.str, x: tr[4], y: off + vh - tr[5], w: it.width, h: h }); });
      off += vh + 50;
    }
    return icapRowsFromItems(items);
  }
  async function icapRowsImage(file) {
    await ojLoadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js', function () { return typeof window.Tesseract !== 'undefined'; });
    var worker = await window.Tesseract.createWorker('tur');
    try {
      var res = await worker.recognize(file), words = (res && res.data && res.data.words) || [];
      return icapRowsFromItems(words.map(function (wd) { var b = wd.bbox; return { s: wd.text, x: b.x0, y: (b.y0 + b.y1) / 2, w: b.x1 - b.x0, h: b.y1 - b.y0 }; }));
    } finally { try { await worker.terminate(); } catch (e) {} }
  }
  // --- Pencere
  // İlk açılışta (hiç kayıt yokken) bilinen öğretim üyeleri hazır gelir; unvan ve adlar düzenlenebilir
  var ICAP_SEED = [['Doç. Dr.', 'Fettah Eren'], ['Prof. Dr.', 'Gökhan Özdemir'], ['Prof. Dr.', 'A. Hakan Ekmekçi'], ['Prof. Dr.', 'Şerefnur Öztürk'],
    ['Prof. Dr.', 'Recep Aygül'], ['Prof. Dr.', 'Haluk Gümüş'], ['Dr. Öğr. Üyesi', 'Cihat Özgüncü']];
  function icapDraft() {
    if (!S.icapDraft) {
      S.icapDraft = JSON.parse(JSON.stringify(icapData()));
      if (!(S.icap && S.icap.row) && !S.icapDraft.faculty.length) {
        S.icapDraft.faculty = ICAP_SEED.map(function (x, i) { return { id: 'f0' + i, title: x[0], name: x[1] }; });
        S.icapDirty = true;
      }
    }
    return S.icapDraft;
  }
  function openIcap() {
    if (!S.isAdmin) return openLogin(function () { openIcap(); });
    S.icapDraft = null; S.icapDirty = false; S.icapImport = null; S.icapLoaded = false;
    ensureModal('ncIcapModal', '<div class="modal-content nc-icap-modal"><div class="modal-header"><h2><i class="fas fa-user-tie" style="color:#0f766e"></i> İcapçı Öğretim Üyesi</h2><span class="close-modal" onclick="NobetCloud.icapClose()">&times;</span></div><div id="ncIcapBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
    $('ncIcapModal').style.zIndex = 4000;
    show('ncIcapModal');
    loadIcap().then(function () { S.icapLoaded = true; renderIcap(); });
  }
  function icapClose() {
    if (!S.icapDirty) return NobetCloud.close('ncIcapModal');
    C.dialog({ title: 'Kaydedilmemiş değişiklik', message: 'İcapçı öğretim üyesi listesinde kaydedilmemiş değişiklikler var. Kaydetmeden kapatılsın mı?', okText: 'Kaydetmeden kapat', cancelText: 'Geri dön' })
      .then(function (ok) { if (ok) { S.icapDirty = false; S.icapDraft = null; NobetCloud.close('ncIcapModal'); } });
  }
  function icapCoverage(v) {
    if (!v.weeks.length) return null;
    var s = v.weeks[0].s, e = v.weeks[v.weeks.length - 1].e;
    return { s: s, last: icapAddDays(e, -1) };
  }
  function renderIcap() {
    var box = $('ncIcapBody'); if (!box || !S.icapLoaded) return;
    var d = icapDraft(), cov = icapCoverage(d), today = new Date(), pad = function (x) { return String(x).padStart(2, '0'); };
    var tIso = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
    var facOpts = function (sel) { return '<option value="">— seçin —</option>' + d.faculty.map(function (f) { return '<option value="' + esc(f.id) + '"' + (f.id === sel ? ' selected' : '') + '>' + esc(icapLabel(f)) + '</option>'; }).join(''); };
    var h = '<p class="nc-hint"><i class="fas fa-info-circle"></i> Öğretim üyesi icap listesini (Word, Excel, PDF ya da resim) yükleyin. Dosyadaki <b>Kliniği</b> tablosu okunur; <b>Polikliniği</b> tablosu dikkate alınmaz. ' +
      'Nöbet Word, PNG ve PDF çıktılarındaki <b>İcapçı Öğretim Üyesi</b> sütunu buradan doldurulur. Değişiklikler en altta <b>Kaydet</b> deyince kaydedilir.</p>';
    // Kapsam ve uyarı
    if (cov) {
      var left = Math.round((new Date(+cov.last.slice(0, 4), +cov.last.slice(5, 7) - 1, +cov.last.slice(8, 10)) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
      h += '<div class="nc-icap-cov' + (left < 0 ? ' bad' : left <= 30 ? ' warn' : '') + '"><i class="fas ' + (left < 0 ? 'fa-exclamation-triangle' : 'fa-calendar-check') + '"></i> Kayıtlı icap listesi: <b>' + isoToTr(cov.s) + ' – ' + isoToTr(cov.last) + '</b>' +
        (left < 0 ? ' · liste bitti; yeni icap listesini yükleyin ya da hafta ekleyin.' : left <= 30 ? ' · liste ' + (left ? left + ' gün sonra' : 'bugün') + ' bitiyor; yeni listeyi yüklemeyi unutmayın.' : '') +
        (d.source && d.source.file ? '<br><small>Son yüklenen dosya: ' + esc(d.source.file) + (d.source.at ? ' (' + esc(C.fmtDate(d.source.at.slice(0, 10))) + ')' : '') + '</small>' : '') + '</div>';
    } else h += '<div class="nc-icap-cov bad"><i class="fas fa-exclamation-triangle"></i> Kayıtlı icap listesi yok. Dosya yükleyin ya da hafta ekleyin.</div>';
    h += '<div class="nc-toolbar"><label class="btn btn-primary" style="cursor:pointer;background:#0f766e;border-color:#0f766e"><i class="fas fa-file-upload"></i> İcap listesi yükle (Word, Excel, PDF, resim)' +
      '<input type="file" accept=".docx,.xlsx,.xls,.csv,.pdf,.png,.jpg,.jpeg,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf,image/*" style="display:none" onchange="NobetCloud.icapFile(this)"></label>' +
      '<span id="ncIcapStatus" class="nc-oj-status"></span></div>';
    // İçe aktarma önizlemesi
    var imp = S.icapImport;
    if (imp) {
      h += '<div class="nc-subbox nc-icap-imp"><h3 class="nc-h3" style="margin-top:0"><i class="fas fa-file-import"></i> Dosyadan okunan haftalar <span class="nc-count">' + imp.weeks.length + '</span></h3>' +
        '<p class="nc-hint" style="margin:0 0 6px">' + esc(imp.file) + (imp.how === 'ocr' ? ' · resimden okundu, lütfen her satırı kontrol edin' : imp.how === 'pdf' ? ' · PDF yazılarından okundu, lütfen kontrol edin' : '') +
        (imp.newFac ? ' · listede olmayan ' + imp.newFac + ' öğretim üyesi aşağıdaki listeye eklendi; unvan ve adlarını kontrol edin.' : '') + '</p>' +
        '<div class="nc-icap-wl">' + imp.weeks.map(function (w, i) {
          return '<div class="nc-icap-w"><span class="nc-icap-dt">' + isoToTr(w.s) + ' – ' + isoToTr(w.e) + '</span><small class="nc-icap-raw" title="Dosyadaki yazı">' + esc(w.raw) + '</small>' +
            '<select class="nc-input" onchange="NobetCloud.icapImpSet(' + i + ',this.value)">' + facOpts(w.f) + '</select></div>';
        }).join('') + '</div>' +
        '<div class="nc-row-end" style="margin-top:8px"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.icapImpCancel()">Vazgeç</button>' +
        '<button class="btn btn-success" onclick="NobetCloud.icapImpApply()"><i class="fas fa-check"></i> Bu haftaları listeye al</button></div></div>';
    }
    // Öğretim üyeleri
    h += '<h3 class="nc-h3">Öğretim üyeleri <span class="nc-count">' + d.faculty.length + '</span></h3><div class="nc-icap-fl">' +
      (d.faculty.length ? d.faculty.map(function (f) {
        var used = d.weeks.filter(function (w) { return w.f === f.id; }).length;
        return '<div class="nc-icap-f"><select class="nc-input nc-icap-title" data-f="' + esc(f.id) + '" onchange="NobetCloud.icapFac(this.getAttribute(\'data-f\'),\'title\',this.value)">' +
          ICAP_TITLES.concat(ICAP_TITLES.indexOf(f.title) < 0 ? [f.title] : []).map(function (t) { return '<option value="' + esc(t) + '"' + (t === f.title ? ' selected' : '') + '>' + (t ? esc(t) : '(unvansız)') + '</option>'; }).join('') + '</select>' +
          '<input class="nc-input" maxlength="80" value="' + esc(f.name) + '" data-f="' + esc(f.id) + '" onchange="NobetCloud.icapFac(this.getAttribute(\'data-f\'),\'name\',this.value)">' +
          '<small class="nc-muted" title="Atandığı hafta sayısı">' + used + ' hafta</small>' +
          '<button type="button" class="nc-pc-pen nc-pc-del" title="Öğretim üyesini çıkar" data-f="' + esc(f.id) + '" onclick="NobetCloud.icapFacDel(this.getAttribute(\'data-f\'))"><i class="fas fa-trash"></i></button></div>';
      }).join('') : '<div class="nc-empty">Henüz öğretim üyesi yok. İcap listesini yükleyince otomatik eklenir ya da aşağıdan ekleyin.</div>') + '</div>' +
      '<div class="nc-toolbar" style="margin-top:6px"><select class="nc-input nc-icap-title" id="ncIcapNewT">' + ICAP_TITLES.map(function (t) { return '<option value="' + esc(t) + '">' + (t ? esc(t) : '(unvansız)') + '</option>'; }).join('') + '</select>' +
      '<input class="nc-input" id="ncIcapNewN" maxlength="80" placeholder="Ad Soyad" onkeydown="if(event.key===\'Enter\')NobetCloud.icapFacAdd()">' +
      '<button type="button" class="btn btn-success" onclick="NobetCloud.icapFacAdd()"><i class="fas fa-plus"></i> Öğretim üyesi ekle</button></div>';
    // Haftalar
    h += '<h3 class="nc-h3">İcap haftaları <span class="nc-count">' + d.weeks.length + '</span></h3>' +
      '<p class="nc-hint" style="margin:0 0 6px">Her hafta başlangıç günü (pazartesi 08:00) ile bitiş günü arasındadır; bitiş günü sonraki haftanın hocasına aittir.</p>' +
      '<div class="nc-icap-wl">' + (d.weeks.length ? d.weeks.map(function (w, i) {
        var now = tIso >= w.s && tIso < w.e;
        return '<div class="nc-icap-w' + (now ? ' now' : '') + (!w.f ? ' empty' : '') + '"><span class="nc-icap-dt">' + isoToTr(w.s) + ' – ' + isoToTr(w.e) + (now ? ' <em>bu hafta</em>' : '') + '</span>' +
          '<select class="nc-input" onchange="NobetCloud.icapWeekSet(' + i + ',this.value)">' + facOpts(w.f) + '</select>' +
          '<button type="button" class="nc-pc-pen nc-pc-del" title="Haftayı sil" onclick="NobetCloud.icapWeekDel(' + i + ')"><i class="fas fa-trash"></i></button></div>';
      }).join('') : '<div class="nc-empty">Kayıtlı hafta yok.</div>') + '</div>' +
      '<div class="nc-toolbar" style="margin-top:6px"><button type="button" class="btn btn-dark" onclick="NobetCloud.icapWeekAdd()"><i class="fas fa-plus"></i> Hafta ekle</button></div>';
    h += '<div class="nc-row-end" style="margin-top:12px"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.icapClose()">Kapat</button>' +
      '<button class="btn btn-primary" onclick="NobetCloud.icapSave()"' + (S.icapDirty ? '' : ' disabled') + '><i class="fas fa-save"></i> Kaydet</button></div>';
    var sc = box.closest('.modal-content'), top = sc ? sc.scrollTop : 0;
    box.innerHTML = h;
    if (sc) sc.scrollTop = top;
  }
  function icapNewId() { return 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function icapFac(id, k, val) {
    var d = icapDraft(), f = d.faculty.filter(function (x) { return x.id === id; })[0]; if (!f) return;
    val = String(val || '').replace(/\s+/g, ' ').trim();
    if (k === 'name' && !val) { renderIcap(); return; }
    f[k] = val; S.icapDirty = true; renderIcap();
  }
  function icapFacAdd() {
    var n = $('ncIcapNewN'), t = $('ncIcapNewT'), name = n ? n.value.replace(/\s+/g, ' ').trim() : '';
    if (name.length < 3) { toast('Ad soyad yazın', 'warn'); return; }
    var d = icapDraft(), p = icapParseName(name) || { title: '', name: name };
    if (icapFindFaculty(d.faculty, p.name)) { alertBox('Zaten var', p.name + ' listede zaten var.'); return; }
    d.faculty.push({ id: icapNewId(), title: (t && t.value) || p.title, name: p.name }); S.icapDirty = true; renderIcap();
  }
  function icapFacDel(id) {
    var d = icapDraft(), f = d.faculty.filter(function (x) { return x.id === id; })[0]; if (!f) return;
    var used = d.weeks.filter(function (w) { return w.f === id; }).length;
    C.dialog({ title: 'Öğretim üyesi çıkarılsın mı?', message: icapLabel(f) + ' listeden çıkarılacak.' + (used ? ' Atandığı ' + used + ' hafta boş kalacak (başka bir hoca seçebilirsiniz).' : '') + ' Kaydet\'e basınca kesinleşir.', okText: 'Çıkar', cancelText: 'Vazgeç' })
      .then(function (ok) { if (!ok) return; d.faculty = d.faculty.filter(function (x) { return x.id !== id; }); d.weeks.forEach(function (w) { if (w.f === id) w.f = ''; }); S.icapDirty = true; renderIcap(); });
  }
  function icapWeekSet(i, fid) { var d = icapDraft(); if (!d.weeks[i]) return; d.weeks[i].f = fid; S.icapDirty = true; renderIcap(); }
  function icapWeekDel(i) {
    var d = icapDraft(), w = d.weeks[i]; if (!w) return;
    C.dialog({ title: 'Hafta silinsin mi?', message: isoToTr(w.s) + ' – ' + isoToTr(w.e) + ' haftası listeden çıkarılacak. Kaydet\'e basınca kesinleşir.', okText: 'Sil', cancelText: 'Vazgeç' })
      .then(function (ok) { if (!ok) return; d.weeks.splice(i, 1); S.icapDirty = true; renderIcap(); });
  }
  // Hafta ekle: başlangıç günü sorulur (son haftanın bitişi önerilir), bitiş 7 gün sonrası
  function icapWeekAdd() {
    var d = icapDraft(), last = d.weeks.length ? d.weeks[d.weeks.length - 1].e : '';
    datePick({ title: 'Haftanın başlangıç günü', value: last || '', onPick: function (iso) {
      if (!iso) return;
      var e = icapAddDays(iso, 7), clash = d.weeks.filter(function (w) { return iso < w.e && e > w.s; });
      var go = function () {
        d.weeks = d.weeks.filter(function (w) { return !(iso < w.e && e > w.s); });
        d.weeks.push({ s: iso, e: e, f: '' }); d.weeks.sort(function (a, b) { return a.s < b.s ? -1 : 1; }); S.icapDirty = true; renderIcap();
        toast(isoToTr(iso) + ' – ' + isoToTr(e) + ' haftası eklendi; hocasını seçin', 'ok');
      };
      if (clash.length) C.dialog({ title: 'Çakışan hafta var', message: isoToTr(iso) + ' – ' + isoToTr(e) + ' aralığı ' + clash.map(function (w) { return isoToTr(w.s) + ' – ' + isoToTr(w.e); }).join(', ') + ' ile çakışıyor. Çakışan haftalar yerine bu hafta eklensin mi?', okText: 'Evet', cancelText: 'Vazgeç' }).then(function (ok) { if (ok) go(); });
      else go();
    } });
  }
  async function icapFile(inp) {
    var f = inp && inp.files && inp.files[0]; if (inp) inp.value = ''; if (!f) return;
    var st = $('ncIcapStatus'), nm = f.name.toLowerCase(), how = 'data';
    if (st) st.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Dosya okunuyor…';
    try {
      var rows;
      if (/\.docx$/.test(nm)) rows = await icapRowsDocx(await f.arrayBuffer());
      else if (/\.(xlsx|xls|csv)$/.test(nm)) rows = await icapRowsXlsx(await f.arrayBuffer());
      else if (/\.pdf$/.test(nm) || f.type === 'application/pdf') { rows = await icapRowsPdf(await f.arrayBuffer()); how = 'pdf'; }
      else if (/\.(png|jpe?g)$/.test(nm) || /^image\//.test(f.type)) { if (st) st.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Resimden okunuyor (ilk seferde biraz sürebilir)…'; rows = await icapRowsImage(f); how = 'ocr'; }
      else if (/\.doc$/.test(nm)) throw new Error('Eski Word biçimi (.doc) okunamıyor. Dosyayı Word\'de açıp "Farklı Kaydet → Word Belgesi (.docx)" ile kaydedip yükleyin.');
      else throw new Error('Desteklenen dosyalar: Word (.docx), Excel (.xlsx), PDF, PNG, JPG.');
      var r = icapWeeksFromRows(rows);
      if (!r.weeks.length) throw new Error('Dosyada "Kliniği" icap tablosu (tarih aralıkları ve hoca adları) bulunamadı.');
      var d = icapDraft(), newFac = 0;
      r.weeks.forEach(function (w) {
        var p = icapParseName(w.raw); w.f = '';
        if (!p) return;
        var ex = icapFindFaculty(d.faculty, p.name);
        if (!ex) { ex = { id: icapNewId(), title: p.title, name: p.name }; d.faculty.push(ex); newFac++; }
        w.f = ex.id;
      });
      if (newFac) S.icapDirty = true;
      S.icapImport = { file: f.name, how: how, weeks: r.weeks, newFac: newFac };
      renderIcap();
      var s2 = $('ncIcapStatus'); if (s2) s2.innerHTML = '<span class="nc-oj-ok"><i class="fas fa-check-circle"></i> ' + r.weeks.length + ' hafta okundu' + (r.polSeen ? ' (Poliklinik tablosu dikkate alınmadı)' : '') + '. Kontrol edip "Bu haftaları listeye al" deyin.</span>';
    } catch (e) { if (st) st.innerHTML = ''; alertBox('Okunamadı', (e && e.message) || String(e)); }
  }
  function icapImpSet(i, fid) { if (S.icapImport && S.icapImport.weeks[i]) S.icapImport.weeks[i].f = fid; }
  function icapImpCancel() { S.icapImport = null; renderIcap(); }
  function icapImpApply() {
    var imp = S.icapImport; if (!imp) return;
    var d = icapDraft(), s = imp.weeks[0].s, e = imp.weeks[imp.weeks.length - 1].e;
    var over = d.weeks.filter(function (w) { return w.s < e && w.e > s; });
    var go = function () {
      d.weeks = d.weeks.filter(function (w) { return !(w.s < e && w.e > s); }).concat(imp.weeks.map(function (w) { return { s: w.s, e: w.e, f: w.f || '' }; }));
      d.weeks.sort(function (a, b) { return a.s < b.s ? -1 : 1; });
      d.source = { file: imp.file, at: new Date().toISOString() };
      S.icapImport = null; S.icapDirty = true; renderIcap();
      toast('Haftalar listeye alındı; en altta Kaydet\'e basın', 'ok');
    };
    if (over.length) C.dialog({ title: 'Mevcut haftalar değişecek', message: isoToTr(s) + ' – ' + isoToTr(e) + ' arasında kayıtlı ' + over.length + ' hafta var. Bunların yerine dosyadaki haftalar alınsın mı?', okText: 'Evet', cancelText: 'Vazgeç' }).then(function (ok) { if (ok) go(); });
    else go();
  }
  function icapSave() {
    var d = icapNorm(icapDraft());
    var empty = d.weeks.filter(function (w) { return !w.f; }).length, cov = icapCoverage(d);
    if (S.icapImport) { alertBox('Önce haftaları alın', 'Dosyadan okunan haftaları "Bu haftaları listeye al" ile alın ya da "Vazgeç" deyin.'); return; }
    var msg = d.faculty.length + ' öğretim üyesi, ' + d.weeks.length + ' hafta' + (cov ? ' (' + isoToTr(cov.s) + ' – ' + isoToTr(cov.last) + ')' : '') + ' kaydedilecek.' + (empty ? '\n\n' + empty + ' haftada hoca seçilmedi; bu haftalar çıktılarda boş kalır.' : '');
    C.dialog({ title: 'İcapçı listesi kaydedilsin mi?', message: msg, okText: 'Kaydet', cancelText: 'Vazgeç' }).then(async function (ok) {
      if (!ok) return;
      var c = C.getClient(), row = S.icap && S.icap.row;
      var r = row ? await c.from('app_settings').update({ value: d }).eq('key', 'oncall_faculty').eq('version', row.version).select()
                  : await c.from('app_settings').insert({ key: 'oncall_faculty', value: d }).select();
      if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Liste başka bir oturumda değişti; güncel hâli yüklendi.'); S.icapDirty = false; S.icapDraft = null; return loadIcap(); }
      S.icap = { row: r.data[0], value: d }; S.icapDraft = null; S.icapDirty = false;
      try { localStorage.setItem(ICAP_CACHE, JSON.stringify(d)); } catch (e) {}
      toast('İcapçı listesi kaydedildi', 'ok'); renderIcap(); icapWarnRefresh();
    });
  }

  // ------------------------------------------------------------------ Görev Yeri Sayacı (app_settings 'place_counter', yalnızca yönetici)
  // Her asistanın hangi görev yerinde kaç ay çalıştığı. Toplam = elle girilen düzeltme + programdan otomatik alınan aylar.
  // value = { base: {asistanId: {yer: sayı}}, adj: {asistanId: {'g:<id>': sayı}}, months: {'YYYY-MM': {asistanId: [yer]}},
  //           off: ['YYYY-MM'] (sayıma katılmayan aylar), hidden: [yer | 'g:<id>'], groups: [{id, name, members: [yer]}],
  //           names: {yer: 'sayaçta görünen kısa ad'}, start: {asistanId: 'YYYY-MM-DD' (asistanlığa başlama)},
  //           order: [sütun anahtarı] (sizin belirlediğiniz sütun sırası; listede olmayan yeni yerler sona eklenir),
  //           hideA: [asistan id] (yalnız bu sayaçtan çıkarılan asistanlar; programı etkilemez, sayıları saklanır),
  //           extra: [{id, name}] (yalnız sayaçta olan, elle sayılan sütunlar; anahtarı 'x:<id>', programın görev yerlerine eklenmez) }
  // 'Joker' sütunu: o ayın 1. Jokeri otomatik +1 ay sayılır; diğer Jokerler elle girilir.
  // 'Servis Kıdemlisi' ve 'Konsültan' sütunları: sorumlusu (ve o görev yerine yazılanlar) burada sayılır.
  // Kullanıcı kararı 2026-12-26: bu üç sütundaki kişi Servis'te de sayılır; Toplam'a yalnız Servis girer, bu üç sütun Toplam'a eklenmez.
  // Kayıtlar hep görev yerinin asıl adıyla tutulur; kısa ad yalnızca görünüştür, aylık eşleştirme asıl adla yapılır.
  // Elle yazılan sayı her zaman son karardır: kayıt, o anki otomatik ay sayısı düşülerek düzeltme olarak tutulur.
  var PC_KEY = 'place_counter', PC_JOKER = 'Joker', PC_KONS = 'Konsültan', PC_SK = 'Servis Kıdemlisi', PC_SEP = [PC_SK, PC_KONS];
  function pcEmpty() { return { base: {}, adj: {}, months: {}, off: [], hidden: [], groups: [], names: {}, start: {}, order: [], extra: [], hideA: [] }; }
  function pcNorm(v) {
    var o = pcEmpty(); v = v && typeof v === 'object' ? v : {};
    Object.keys(o).forEach(function (k) { if (v[k] != null && typeof v[k] === typeof o[k] && Array.isArray(v[k]) === Array.isArray(o[k])) o[k] = v[k]; });
    return o;
  }
  function pcClone(v) { return JSON.parse(JSON.stringify(v)); }
  async function pcLoad() {
    var r = await C.getClient().from('app_settings').select('*').eq('key', PC_KEY).maybeSingle();
    if (r.error) throw r.error;
    S.pc = { row: r.data || null, value: pcNorm(r.data && r.data.value) };
    return S.pc;
  }
  // Değişiklikler sırayla, her seferinde güncel kayıt üzerine uygulanır (başka cihazdaki değişiklik ezilmez).
  function pcSave(mutate, silent) {
    S._pcQ = (S._pcQ || Promise.resolve()).then(async function () {
      var c = C.getClient();
      for (var attempt = 0; attempt < 3; attempt++) {
        var st = await pcLoad(), v = pcClone(st.value);
        if (mutate(v) === false) return true;
        var r = st.row ? await c.from('app_settings').update({ value: v }).eq('key', PC_KEY).eq('version', st.row.version).select()
                       : await c.from('app_settings').insert({ key: PC_KEY, value: v }).select();
        if (!r.error && r.data && r.data.length) { S.pc = { row: r.data[0], value: pcNorm(r.data[0].value) }; return true; }
        if (r.error && !/duplicate|23505/i.test(String(r.error.message || r.error.code))) throw r.error;
      }
      throw new Error('Kayıt başka bir oturumda değişti; lütfen tekrar deneyin.');
    }).catch(function (e) { if (silent) console.warn('Görev Yeri Sayacı:', e); else alertBox('Kaydedilemedi', C.friendlyError(e)); return false; });
    return S._pcQ;
  }
  function pcAllAssistants() {
    return ((S.defs && S.defs.assistants) || []).filter(function (a) { return a.is_active; }).sort(byOrder);
  }
  function pcAssistants() { // sayaçtan çıkarılanlar tabloda, toplamda ve çıktılarda görünmez
    var h = (S.pc && S.pc.value && S.pc.value.hideA) || [];
    return pcAllAssistants().filter(function (a) { return h.indexOf(a.id) < 0; });
  }
  function pcHideA(id, hide) {
    var a = pcAllAssistants().filter(function (x) { return x.id === id; })[0]; if (!a) return;
    pcSave(function (x) {
      var has = x.hideA.indexOf(id) >= 0; if (has === !!hide) return false;
      if (hide) x.hideA.push(id); else x.hideA = x.hideA.filter(function (k) { return k !== id; });
    }).then(function (ok) { renderPlaceCounter(); if (ok) toast(hide ? a.full_name + ' sayaçtan çıkarıldı' : a.full_name + ' sayaca geri getirildi', 'ok'); });
  }
  // Programdaki (3. Çalışma Yerleri → Görev Yerleri) güncel ayın görev yeri listesi: { asistanId: [yer] }
  /* global workplaceUnits, getWorkplacePeople */
  function pcProgramPlaces() {
    try { return (typeof workplaceUnits !== 'undefined' && Array.isArray(workplaceUnits)) ? workplaceUnits.filter(function (u) { return u && u !== 'Joker'; }) : []; }
    catch (e) { return []; }
  }
  function pcSnapshot() {
    if (typeof getWorkplacePeople !== 'function') return null;
    var byName = {}; ((S.defs && S.defs.assistants) || []).forEach(function (a) { byName[String(a.full_name || '').trim()] = a.id; });
    var out = {}, n = 0;
    var j1el = document.getElementById('joker1Select'), j1 = String((j1el && j1el.value) || '').trim();
    var put = function (name, u) { var id = byName[String(name || '').trim()]; if (!id) return; (out[id] = out[id] || []); if (out[id].indexOf(u) < 0) { out[id].push(u); n++; } };
    // Konsültan ve Servis Kıdemlisi (sorumlusu ve o görev yerine yazılanlar) kendi sütununda ve Servis'te de sayılır
    var sep = {}, kons = [];
    PC_SEP.forEach(function (u) {
      var kp = null; try { kp = getWorkplacePeople(u); } catch (e) {}
      sep[u] = ((kp && kp.combined) || []).map(function (x) { return String(x || '').trim(); }).filter(Boolean);
      kons = kons.concat(sep[u]);
    });
    pcProgramPlaces().forEach(function (u) {
      var p = null; try { p = getWorkplacePeople(u); } catch (e) {}
      ((p && p.combined) || []).forEach(function (name) {
        var nm = String(name || '').trim();
        put(name, u);
      });
    });
    var hasServis = pcProgramPlaces().indexOf('Servis') >= 0;
    if (j1) { put(j1, PC_JOKER); if (hasServis) put(j1, 'Servis'); }
    PC_SEP.forEach(function (u) { sep[u].forEach(function (nm) { put(nm, u); if (hasServis) put(nm, 'Servis'); }); });
    Object.keys(out).forEach(function (k) { out[k].sort(); });
    return n ? out : null;
  }
  function pcSnapKey(o) { return JSON.stringify(Object.keys(o || {}).sort().map(function (k) { return [k, o[k]]; })); }
  // Programda o ayın görev yerleri değiştikçe sayaç kendiliğinden güncellenir (Eski Nöbet Kayıtları ile birlikte çalışır).
  async function pcRecordMonth(mk) {
    if (!S.isAdmin || !C.configured || !/^\d{4}-\d{2}$/.test(mk || '')) return;
    var snap = pcSnapshot(); if (!snap) return;
    var key = mk + '|' + pcSnapKey(snap);
    if (S._pcRec === key) return;
    try {
      if (!S.pc) await pcLoad();
      if (pcSnapKey(S.pc.value.months[mk]) === pcSnapKey(snap)) { S._pcRec = key; return; }
      var ok = await pcSave(function (v) { if (pcSnapKey(v.months[mk]) === pcSnapKey(snap)) return false; v.months[mk] = snap; }, true);
      if (ok) { S._pcRec = key; renderPlaceCounter(); }
    } catch (e) { console.warn('Görev Yeri Sayacı güncellenemedi:', e); }
  }
  // Sayaç açıksa yeniden çizilir (yeni eklenen / silinen görev yerleri sütunlara hemen yansır; birleştirmeler korunur)
  function pcRefresh(force) {
    var m = $('ncPlaceCounterModal'); if (!m || m.style.display !== 'flex' || !S.pc || S.pc.error) return;
    if (!force && JSON.stringify(pcProgramPlaces()) === S._pcSig) return; // görev yerleri değişmediyse yeniden çizilmez
    renderPlaceCounter();
  }
  // Birim adı değişince eski adla kayıtlı sayılar, aylar, ortak sütun üyeliği ve gizleme yeni ada geçer (tekrar çalışsa da zararsız)
  function pcRename(pairs) {
    pairs = (pairs || []).filter(function (x) { return x && x[0] && x[1] && x[0] !== x[1]; });
    if (!pairs.length || !S.isAdmin || !C.configured) return;
    pcSave(function (v) {
      var ch = false;
      pairs.forEach(function (x) {
        var a = x[0], b = x[1];
        Object.keys(v.base).forEach(function (id) { var m = v.base[id]; if (m && Object.prototype.hasOwnProperty.call(m, a)) { m[b] = pcNum(m[b]) + pcNum(m[a]); delete m[a]; ch = true; } });
        Object.keys(v.months).forEach(function (mk) { var mm = v.months[mk] || {}; Object.keys(mm).forEach(function (id) {
          var l = mm[id] || [], i = l.indexOf(a); if (i < 0) return;
          l.splice(i, 1); if (l.indexOf(b) < 0) l.push(b); l.sort(); ch = true;
        }); });
        v.groups.forEach(function (g) { var l = g.members || [], i = l.indexOf(a); if (i < 0) return; if (l.indexOf(b) < 0) l[i] = b; else l.splice(i, 1); ch = true; });
        var hi = v.hidden.indexOf(a); if (hi >= 0) { v.hidden.splice(hi, 1); if (v.hidden.indexOf(b) < 0) v.hidden.push(b); ch = true; }
        var oi = v.order.indexOf(a); if (oi >= 0) { if (v.order.indexOf(b) < 0) v.order[oi] = b; else v.order.splice(oi, 1); ch = true; }
        if (Object.prototype.hasOwnProperty.call(v.names, a)) { if (!v.names[b]) v.names[b] = v.names[a]; delete v.names[a]; ch = true; }
      });
      if (!ch) return false;
    }, true).then(function () { pcRefresh(true); });
  }
  function pcIn(arr, x) { return (arr || []).indexOf(x) >= 0; }
  // Sütunlar: programdaki görev yerleri + eskiden kayıtlı olanlar; ortak sütunlar ilk üyesinin yerinde
  function pcAllPlaces(v) {
    var seen = {}, out = [];
    function add(p) { if (p && !seen[p]) { seen[p] = 1; out.push(p); } }
    pcProgramPlaces().forEach(function (p) { add(p); if (p === 'Servis') { add(PC_JOKER); add(PC_SK); add(PC_KONS); } }); // Joker, Servis Kıdemlisi ve Konsültan Servis'in yanında
    add(PC_JOKER); add(PC_SK); add(PC_KONS);
    v.extra.forEach(function (x) { if (x && x.id) add('x:' + x.id); });
    Object.keys(v.months).sort().forEach(function (mk) { var m = v.months[mk] || {}; Object.keys(m).forEach(function (id) { (m[id] || []).forEach(add); }); });
    Object.keys(v.base).forEach(function (id) { Object.keys(v.base[id] || {}).forEach(add); });
    v.groups.forEach(function (g) { (g.members || []).forEach(add); });
    return out;
  }
  function pcColumns(v, withHidden) {
    var inGroup = {}, cols = [], done = {};
    v.groups.forEach(function (g) { (g.members || []).forEach(function (m) { inGroup[m] = g; }); });
    pcAllPlaces(v).forEach(function (p) {
      var g = inGroup[p];
      if (g) { if (done[g.id]) return; done[g.id] = 1; cols.push({ key: 'g:' + g.id, name: g.name, members: g.members.slice(), group: g }); }
      else {
        var ex = p.indexOf('x:') === 0 ? v.extra.filter(function (x) { return 'x:' + x.id === p; })[0] : null;
        if (p.indexOf('x:') === 0 && !ex) return; // silinmiş sayaç sütunu
        cols.push({ key: p, name: ex ? ex.name : (String(v.names[p] || '').trim() || p), orig: ex ? ex.name : p, members: [p], extra: !!ex, joker: p === PC_JOKER });
      }
    });
    if (v.order.length) {
      var pos = {}; v.order.forEach(function (k, i) { if (!(k in pos)) pos[k] = i; });
      cols = cols.map(function (c, i) { return { c: c, i: i }; }).sort(function (a, b) {
        var pa = a.c.key in pos ? pos[a.c.key] : 1e6 + a.i, pb = b.c.key in pos ? pos[b.c.key] : 1e6 + b.i;
        return pa - pb;
      }).map(function (x) { return x.c; });
    }
    return withHidden ? cols : cols.filter(function (c) { return !pcIn(v.hidden, c.key); });
  }
  // Sürükle-bırak: fare ile başlığın/satırın her yerinden, parmakla tutamaçtan (⋮⋮). Bırakılan yerin önüne/arkasına taşınır.
  function pcBindDrag(root, axis) {
    if (!root) return;
    var scroller = axis === 'x' ? root.closest('.nc-pc-wrap') : root.closest('.modal-content');
    root.querySelectorAll('.nc-pc-dr').forEach(function (it) {
      it.addEventListener('pointerdown', function (e) {
        if (e.button > 0 || e.target.closest('button, input')) return;
        if (e.pointerType !== 'mouse' && !e.target.closest('.nc-pc-grip')) return; // dokunmatikte kaydırma bozulmasın
        var sx = e.clientX, sy = e.clientY, ghost = null, tgt = null, after = false, timer = null, lastE = e;
        var clear = function () { root.querySelectorAll('.nc-pc-drop-a, .nc-pc-drop-b').forEach(function (x) { x.classList.remove('nc-pc-drop-a', 'nc-pc-drop-b'); }); };
        var autoScroll = function () {
          if (!scroller || !ghost) return;
          var r = scroller.getBoundingClientRect(), p = axis === 'x' ? lastE.clientX : lastE.clientY, a = axis === 'x' ? r.left : r.top, b = axis === 'x' ? r.right : r.bottom;
          var d = p < a + 40 ? -14 : p > b - 40 ? 14 : 0;
          if (d) { if (axis === 'x') scroller.scrollLeft += d; else scroller.scrollTop += d; }
        };
        var move = function (ev) {
          lastE = ev;
          if (!ghost) {
            if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 6) return;
            ghost = document.createElement('div'); ghost.className = 'nc-pc-ghost';
            ghost.textContent = (it.querySelector('b') || it.firstChild || it).textContent.trim();
            document.body.appendChild(ghost); it.classList.add('nc-pc-dragging');
            timer = setInterval(autoScroll, 30);
          }
          ev.preventDefault();
          ghost.style.left = ev.clientX + 'px'; ghost.style.top = ev.clientY + 'px';
          var el = document.elementFromPoint(ev.clientX, ev.clientY), over = el && el.closest('.nc-pc-dr');
          clear(); tgt = null;
          if (over && over !== it && root.contains(over)) {
            var r = over.getBoundingClientRect();
            after = axis === 'x' ? ev.clientX > r.left + r.width / 2 : ev.clientY > r.top + r.height / 2;
            over.classList.add(after ? 'nc-pc-drop-a' : 'nc-pc-drop-b'); tgt = over;
          }
        };
        var up = function () {
          document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); document.removeEventListener('pointercancel', up);
          clearInterval(timer); clear(); it.classList.remove('nc-pc-dragging');
          if (ghost) { // sürüklemenin sonundaki tıklama, onay kutusunu değiştirmesin
            ghost.remove();
            var stop = function (ce) { ce.stopPropagation(); ce.preventDefault(); };
            window.addEventListener('click', stop, true); setTimeout(function () { window.removeEventListener('click', stop, true); }, 50);
          }
          if (ghost && tgt) pcDropCol(it.getAttribute('data-c'), tgt.getAttribute('data-c'), after);
        };
        document.addEventListener('pointermove', move, { passive: false }); document.addEventListener('pointerup', up); document.addEventListener('pointercancel', up);
      });
    });
  }
  function pcDropCol(from, to, after) {
    if (!from || !to || from === to) return;
    pcSave(function (v) {
      var keys = pcColumns(v, true).map(function (c) { return c.key; });
      if (keys.indexOf(from) < 0 || keys.indexOf(to) < 0) return false;
      keys.splice(keys.indexOf(from), 1);
      keys.splice(keys.indexOf(to) + (after ? 1 : 0), 0, from);
      if (JSON.stringify(keys) === JSON.stringify(v.order)) return false;
      v.order = keys;
    }).then(renderPlaceCounter);
  }
  // Sütunu bir sola / sağa taşır. Tabloda gizli sütunlar atlanır; düzenleme ekranında hepsi sayılır.
  function pcMoveCol(key, dir, visibleOnly) {
    pcSave(function (v) {
      var cols = pcColumns(v, true), keys = cols.map(function (c) { return c.key; }), i = keys.indexOf(key);
      if (i < 0) return false;
      var j = i + dir;
      while (j >= 0 && j < keys.length && visibleOnly && pcIn(v.hidden, keys[j])) j += dir;
      if (j < 0 || j >= keys.length) return false;
      keys.splice(i, 1); keys.splice(j, 0, key);
      v.order = keys;
    }).then(renderPlaceCounter);
  }
  function pcAuto(v, id, members) {
    var n = 0;
    Object.keys(v.months).forEach(function (mk) {
      var list = (v.months[mk] || {})[id] || [];
      if (members.some(function (m) { return list.indexOf(m) >= 0; })) n++;
    });
    return n;
  }
  function pcNum(x) { x = Number(x); return isFinite(x) ? x : 0; }
  function pcBaseSum(v, id, members) { var b = v.base[id] || {}; return members.reduce(function (s, m) { return s + pcNum(b[m]); }, 0); }
  function pcTotal(v, id, col) {
    var t = pcBaseSum(v, id, col.members) + pcAuto(v, id, col.members);
    if (col.group) t += pcNum((v.adj[id] || {})[col.key]);
    return Math.round(t * 10) / 10;
  }
  function pcFmt(n) { return n ? String(n).replace('.', ',') : ''; }
  // Joker, Servis Kıdemlisi ve Konsültan Servis'in içinde sayıldığından Toplam'a ayrıca eklenmez
  var PC_NOTOT = [PC_JOKER, PC_SK, PC_KONS];
  function pcNoTotal(c) { return (c.members || []).length > 0 && c.members.every(function (m) { return PC_NOTOT.indexOf(m) >= 0; }); }
  function pcRowTotal(v, id, cols) { return Math.round(cols.reduce(function (s, c) { return pcNoTotal(c) ? s : s + pcTotal(v, id, c); }, 0) * 10) / 10; }
  // Başlangıç tarihinden bugüne: tam ay sayısı (gün gün), bir aydan azsa gün
  function pcTenure(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3], now = new Date();
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()), st = new Date(y, mo - 1, d);
    var days = Math.round((today - st) / 86400000);
    var months = (today.getFullYear() - y) * 12 + (today.getMonth() + 1 - mo) - (today.getDate() < d ? 1 : 0);
    var text = days < 0 ? 'henüz başlamadı' : months < 1 ? days + ' günlük' : months + ' aylık';
    return { text: text, title: 'Başlangıç: ' + C.fmtDate(iso) };
  }
  function pcExportData() {
    var v = S.pc.value, cols = pcColumns(v), list = pcAssistants();
    return {
      title: 'Görev Yeri ve Süre Sayacı', date: C.fmtDate(new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString()),
      cols: cols.map(function (c) { return c.name; }),
      rows: list.map(function (a) {
        var t = pcTenure(v.start[a.id]);
        return { name: a.full_name, tenure: t ? t.text : '', vals: cols.map(function (c) { return pcFmt(pcTotal(v, a.id, c)); }), total: pcFmt(pcRowTotal(v, a.id, cols)) || '0' };
      })
    };
  }
  // Tek sayfalık resim: herkes ve bütün sayılan görev yerleri
  function pcCanvas(D) {
    var F = 'Arial, Helvetica, sans-serif', PAD = 24, CW = 74, TW = 78, RH = 40, HEAD = 74;
    var m = document.createElement('canvas').getContext('2d');
    m.font = 'bold 15px ' + F;
    var NW = Math.max(170, Math.min(320, D.rows.reduce(function (w, r) { return Math.max(w, m.measureText(r.name).width); }, 0) + 22));
    m.font = 'bold 13px ' + F;
    var wrap = function (t, w) {
      var words = [], lines = [], cur = '';
      String(t).split(/\s+/).forEach(function (wd) { // sığmayan uzun kelime tire ile bölünür
        while (wd.length > 3 && m.measureText(wd).width > w) {
          var k = wd.length - 1; while (k > 2 && m.measureText(wd.slice(0, k) + '-').width > w) k--;
          words.push(wd.slice(0, k) + '-'); wd = wd.slice(k);
        }
        words.push(wd);
      });
      words.forEach(function (wd) {
        var tr = cur ? cur + ' ' + wd : wd;
        if (m.measureText(tr).width <= w || !cur) cur = tr; else { lines.push(cur); cur = wd; }
      });
      if (cur) lines.push(cur);
      return lines.map(function (ln) { if (m.measureText(ln).width <= w) return ln; while (ln.length > 1 && m.measureText(ln + '…').width > w) ln = ln.slice(0, -1); return ln + '…'; });
    };
    var heads = D.cols.map(function (c) { return wrap(c, CW - 8); });
    var TH = Math.max(2, heads.reduce(function (n, l) { return Math.max(n, l.length); }, 1)) * 16 + 14;
    var W = PAD * 2 + NW + D.cols.length * CW + TW, H = HEAD + TH + D.rows.length * RH + PAD;
    var sc = Math.max(1, Math.min(2.5, Math.sqrt(15000000 / (W * H))));
    var c = document.createElement('canvas'); c.width = Math.round(W * sc); c.height = Math.round(H * sc);
    var x = c.getContext('2d'); x.scale(sc, sc);
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.textBaseline = 'middle';
    x.fillStyle = '#0f172a'; x.font = 'bold 24px ' + F; x.fillText(D.title, PAD, 32);
    x.fillStyle = '#64748b'; x.font = '14px ' + F; x.fillText(D.date + ' itibarıyla · ay sayıları', PAD, 58);
    var y0 = HEAD, gx = PAD + NW, tx = gx + D.cols.length * CW;
    x.fillStyle = '#e2e8f0'; x.fillRect(PAD, y0, W - 2 * PAD, TH);
    x.fillStyle = '#fef3c7'; x.fillRect(tx, y0, TW, TH + D.rows.length * RH);
    x.fillStyle = '#0f172a'; x.font = 'bold 14px ' + F; x.fillText('Asistan', PAD + 10, y0 + TH / 2);
    x.font = 'bold 13px ' + F; x.textAlign = 'center';
    heads.forEach(function (ls, i) { var cy = y0 + TH / 2 - (ls.length - 1) * 8; ls.forEach(function (ln, k) { x.fillText(ln, gx + i * CW + CW / 2, cy + k * 16); }); });
    x.font = 'bold 14px ' + F; x.fillText('Toplam', tx + TW / 2, y0 + TH / 2);
    var y = y0 + TH;
    D.rows.forEach(function (r, i) {
      if (i % 2) { x.fillStyle = '#f8fafc'; x.fillRect(PAD, y, NW + D.cols.length * CW, RH); }
      x.textAlign = 'left';
      x.fillStyle = '#0f172a'; x.font = 'bold 15px ' + F; x.fillText(r.name, PAD + 10, y + (r.tenure ? 14 : RH / 2));
      if (r.tenure) { x.fillStyle = '#dc2626'; x.font = 'italic 12px ' + F; x.fillText(r.tenure, PAD + 10, y + 30); }
      x.textAlign = 'center'; x.fillStyle = '#0f172a'; x.font = '15px ' + F;
      r.vals.forEach(function (val, k) { if (val) x.fillText(val, gx + k * CW + CW / 2, y + RH / 2); });
      x.font = 'bold 16px ' + F; x.fillText(r.total, tx + TW / 2, y + RH / 2);
      y += RH;
    });
    x.strokeStyle = '#94a3b8'; x.lineWidth = 1;
    var bottom = y0 + TH + D.rows.length * RH;
    x.strokeRect(PAD + 0.5, y0 + 0.5, W - 2 * PAD - 1, bottom - y0 - 1);
    x.beginPath();
    for (var k = 0; k <= D.cols.length; k++) { var lx = gx + k * CW + 0.5; x.moveTo(lx, y0); x.lineTo(lx, bottom); }
    for (var j = 0; j <= D.rows.length; j++) { var ly = y0 + TH + j * RH + 0.5; x.moveTo(PAD, ly); x.lineTo(W - PAD, ly); }
    x.stroke();
    return c;
  }
  // Paylaşma: telefonda doğrudan paylaşım menüsü; bilgisayarda "Paylaş / İndir" seçimi (paylaşma desteklenmiyorsa indirilir)
  function pcDeliver(blob, name, type) {
    var file = null; try { file = new File([blob], name, { type: type }); } catch (e) {}
    var canShare = !!(file && navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
    if (!canShare) { downloadFile(file || new File([blob], name)); return; }
    var share = function () { return navigator.share({ files: [file] }); };
    var ask = function (msg) {
      C.dialog({ title: 'Dosya hazır', message: msg || name, okText: 'Paylaş', cancelText: 'İndir' }).then(function (ok) {
        if (!ok) { downloadFile(file); return; }
        share().catch(function (e) { if (!e || e.name !== 'AbortError') { toast('Paylaşılamadı; dosya indiriliyor', 'warn'); downloadFile(file); } });
      });
    };
    if (!isTouchDevice()) { ask(); return; }
    share().catch(function (e) { if (e && e.name === 'AbortError') return; ask(); }); // dokunma süresi dolduysa bir kez daha sorulur
  }
  // Tek sayfalık PDF: tablo resmi A4'e (yatay ya da dikey) sığdırılır
  function pcPdfDoc(D) {
    var cv = pcCanvas(D), land = cv.width >= cv.height * 0.8;
    var pw = (land ? 841.89 : 595.28) - 40, ph = (land ? 595.28 : 841.89) - 40;
    return window.pdfMake.createPdf({ pageSize: 'A4', pageOrientation: land ? 'landscape' : 'portrait', pageMargins: [20, 20, 20, 20],
      info: { title: D.title }, content: [{ image: cv.toDataURL('image/png'), fit: [pw, ph], alignment: 'center' }] });
  }
  function pcFileBase() { return 'gorev-yerleri-ve-suresi-' + new Date().toISOString().slice(0, 10); }
  function pcExport(kind) {
    if (!S.pc || S.pc.error) return;
    var D = pcExportData();
    if (!D.rows.length) { alertBox('Çıktı', 'Aktif asistan yok.'); return; }
    if (kind === 'png') {
      pcCanvas(D).toBlob(function (b) { if (b) pcDeliver(b, pcFileBase() + '.png', 'image/png'); else toast('Resim hazırlanamadı', 'warn'); }, 'image/png');
      return;
    }
    if (kind === 'pdf') {
      if (!window.pdfMake) { alertBox('PDF', 'PDF kütüphanesi yüklenemedi; internet bağlantınızı kontrol edin.'); return; }
      pcPdfDoc(D).getBlob(function (b) { pcDeliver(b, pcFileBase() + '.pdf', 'application/pdf'); });
      return;
    }
    var n = D.cols.length, fs = n > 22 || D.rows.length > 34 ? 6.5 : n > 14 || D.rows.length > 26 ? 7.5 : 9;
    var table = function (word) {
      return '<table' + (word ? ' border="1" cellspacing="0" cellpadding="2"' : '') + '><thead><tr><th class="nm">Asistan</th>' +
        D.cols.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '<th class="tt">Toplam</th></tr></thead><tbody>' +
        D.rows.map(function (r) {
          return '<tr><td class="nm"><b>' + esc(r.name) + '</b>' + (r.tenure ? '<br><i class="tn">' + esc(r.tenure) + '</i>' : '') + '</td>' +
            r.vals.map(function (val) { return '<td>' + esc(val) + '</td>'; }).join('') + '<td class="tt"><b>' + esc(r.total) + '</b></td></tr>';
        }).join('') + '</tbody></table>';
    };
    var cssBase = 'body{font-family:Arial,Helvetica,sans-serif;color:#0f172a;margin:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
      'h1{font-size:' + (fs + 4) + 'pt;margin:0 0 1mm}.dt{font-size:' + fs + 'pt;color:#64748b;margin:0 0 2mm}' +
      'table{border-collapse:collapse;font-size:' + fs + 'pt}th,td{border:0.3mm solid #94a3b8;padding:0.5mm 1.2mm;text-align:center;vertical-align:middle}' +
      'th{background:#e2e8f0}td.nm,th.nm{text-align:left;white-space:nowrap}.tn{color:#dc2626;font-weight:normal;font-size:' + (fs - 1) + 'pt}.tt{background:#fef3c7}tr{page-break-inside:avoid}';
    var body = '<h1>' + esc(D.title) + '</h1><div class="dt">' + esc(D.date) + ' itibarıyla · ay sayıları</div>';
    if (kind === 'word') {
      var doc = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">' +
        '<head><meta charset="utf-8"><title>' + esc(D.title) + '</title><style>@page WordSection1{size:29.7cm 21cm;mso-page-orientation:landscape;margin:1cm}div.WordSection1{page:WordSection1}' +
        cssBase + 'th,td{border:0.5pt solid #94a3b8;mso-line-height-rule:exactly}</style></head><body><div class="WordSection1">' + body + table(true) + '</div></body></html>';
      pcDeliver(new Blob(['\ufeff', doc], { type: 'application/msword' }), pcFileBase() + '.doc', 'application/msword');
      return;
    }
    if (kind === 'print') {
      if (isTouchDevice()) { printDoc(D.title, cssBase, body + table(false), { pdf: true, fname: pcFileBase(), image: function () {
        return new Promise(function (res, rej) { pcCanvas(D).toBlob(function (b) { b ? res(new File([b], pcFileBase() + '.png', { type: 'image/png' })) : rej(new Error('Resim oluşturulamadı')); }, 'image/png'); });
      } }); return; }
      var w = window.open('', '_blank'); if (!w) { alertBox('Yazdır', 'Yazdırma penceresi açılamadı; tarayıcının açılır pencere engelini kaldırın.'); return; }
      // Tek sayfa: tablo, sayfaya (yatay ya da dikey, hangisi daha büyük gösterirse) sığacak kadar küçültülür
      w.document.write('<html><head><meta charset="utf-8"><title>' + esc(D.title) + '</title><style id="pg"></style><style>' + cssBase + '</style></head><body><div id="wrap" style="display:inline-block">' + body + table(false) + '</div>' +
        '<script>(function(){var el=document.getElementById("wrap"),r=el.getBoundingClientRect(),mm=96/25.4;' +
        'var L=Math.min(1,281*mm/r.width,194*mm/r.height),P=Math.min(1,194*mm/r.width,281*mm/r.height),land=L>=P;' +
        'document.getElementById("pg").textContent="@page{size:A4 "+(land?"landscape":"portrait")+";margin:8mm}";el.style.zoom=Math.max(land?L:P,0.2)*0.98;' +
        'setTimeout(function(){window.focus();window.print();},250);})();<\/script></body></html>');
      w.document.close();
    }
  }
  function pcStartPick(id) {
    var v = S.pc && S.pc.value; if (!v) return;
    var a = findAs(id), y = new Date().getFullYear();
    datePick({ title: (a ? a.full_name + ' · ' : '') + 'başlangıç tarihi', value: v.start[id] || '', allowClear: true, minYear: y - 15, maxYear: y + 1,
      onPick: function (iso) { pcSetStart(id, iso); } });
  }
  function pcSetStart(id, val) {
    val = String(val || '');
    if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) return;
    pcSave(function (v) { if ((v.start[id] || '') === val) return false; if (val) v.start[id] = val; else delete v.start[id]; })
      .then(function (ok) { renderPlaceCounter(); if (ok) toast(val ? 'Başlangıç tarihi kaydedildi' : 'Başlangıç tarihi silindi', 'ok'); });
  }
  function pcRenameCol(key) {
    var v = S.pc && S.pc.value; if (!v) return;
    var col = pcColumns(v, true).filter(function (c) { return c.key === key; })[0]; if (!col) return;
    C.dialog({ title: 'Sütun adını değiştir', message: col.group ? 'Ortak sütunun adını yazın.' : col.extra ? 'Sayaç sütununun adını yazın.' :
      'Sayaçta görünecek kısa adı yazın. Görev yerinin asıl adı (' + col.orig + ') değişmez; aylık eşleştirme asıl adla yapılır. Boş bırakırsanız asıl ad görünür.',
      input: true, value: col.name, maxLength: 40, okText: 'Kaydet' }).then(function (nn) {
      if (nn === false || nn == null) return;
      nn = String(nn).trim();
      if ((col.group || col.extra) && !nn) { alertBox('Ad gerekli', 'Sütun adı boş olamaz.'); return; }
      pcSave(function (x) {
        if (col.extra) { var e = x.extra.filter(function (q) { return 'x:' + q.id === key; })[0]; if (!e || e.name === nn) return false; e.name = nn; return; }
        if (col.group) { var g = x.groups.filter(function (q) { return 'g:' + q.id === key; })[0]; if (!g || g.name === nn) return false; g.name = nn; return; }
        var cur = x.names[col.orig] || '';
        if (!nn || nn === col.orig) { if (!cur) return false; delete x.names[col.orig]; return; }
        if (cur === nn) return false; x.names[col.orig] = nn;
      }).then(function (ok) { renderPlaceCounter(); if (ok) toast('Sütun adı kaydedildi', 'ok'); });
    });
  }

  function openPlaceCounter() {
    ensureModal('ncPlaceCounterModal', '<div class="modal-content nc-pc-modal">' +
      '<div class="modal-header"><h2><i class="fas fa-table" style="color:#0ea5e9"></i> Görev Yeri ve Süre Sayacı</h2><span class="close-modal" onclick="NobetCloud.close(\'ncPlaceCounterModal\')">&times;</span></div>' +
      '<div id="ncPcBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
    $('ncPlaceCounterModal').style.zIndex = 4000; // Admin Paneli'nin üstünde açılır
    S.pcView = 'table';
    show('ncPlaceCounterModal');
    (async function () {
      try {
        await pcLoad();
        var mk = appMonthKey(); if (mk) await pcRecordMonth(mk); // açılışta bu ayın listesi de işlenir
      } catch (e) { S.pc = { error: C.friendlyError(e) }; }
      renderPlaceCounter();
    })();
  }
  function renderPlaceCounter() {
    var box = $('ncPcBody'); if (!box || !S.pc) return;
    var fo = document.activeElement; // bir kutuya yazılırken tablo yeniden çizilmez (imleç kaybolmasın)
    if (fo && fo.classList && fo.classList.contains('nc-pc-in') && box.contains(fo)) { S._pcLater = true; return; }
    S._pcLater = false;
    S._pcSig = JSON.stringify(pcProgramPlaces());
    if (S.pc.error) { box.innerHTML = '<div class="nc-warn">' + esc(S.pc.error) + '</div>'; return; }
    var v = S.pc.value;
    if (S.pcView === 'cols') { box.innerHTML = pcColsHtml(v); pcBindDrag(box.querySelector('.nc-pc-cols'), 'y'); return; }
    var cols = pcColumns(v), list = pcAssistants();
    var h = '<div class="nc-toolbar"><button class="btn btn-dark" onclick="NobetCloud.pcView(\'cols\')"><i class="fas fa-columns"></i> Sütunları Düzenle (sayılan yerler / ad / ortak say)</button>' +
      '<span class="nc-pc-exp"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.pcExport(\'print\')"><i class="fas fa-print"></i> Yazdır</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.pcExport(\'pdf\')"><i class="fas fa-file-pdf" style="color:#dc2626"></i> PDF</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.pcExport(\'word\')"><i class="fas fa-file-word" style="color:#2563eb"></i> Word</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.pcExport(\'png\')"><i class="fas fa-image" style="color:#0d9488"></i> PNG</button></span></div>' +
      '<p class="nc-hint"><i class="fas fa-info-circle"></i> Kutulara her asistanın o görev yerinde kaç ay çalıştığını yazın (ör. 3 veya 1,5). ' +
      'Her ay 3. Çalışma Yerleri sayfasındaki <b>Görev Yerleri</b> listesi kendiliğinden eklenir (o aydaki görev yeri için +1 ay); o ayın <b>1. Jokeri</b>, <b>Servis Kıdemlisi</b> ve <b>Konsültan</b> kendi sütunlarında ve Servis\'te birlikte sayılır; bu üç sütun (<i>italik</i> başlıklar) <b>Toplam</b>\'a ayrıca eklenmez, Toplam\'a yalnız Servis girer. Diğer Jokerleri elle girersiniz. ' +
      'Yazdığınız sayı her zaman son karardır. Sütunların yerini başlığı sürükleyerek (telefonda <i class="fas fa-grip-vertical"></i> tutamacından) ya da <i class="fas fa-chevron-left"></i> <i class="fas fa-chevron-right"></i> ile değiştirebilirsiniz. ' +
      'Bir asistanı yalnız bu sayaçtan çıkarmak için adının yanındaki <i class="fas fa-user-minus"></i> düğmesine basın (program etkilenmez; aşağıdan geri getirebilirsiniz). ' +
      'Asistan adının altındaki kırmızı yazıya dokunup asistanlığa başlama tarihini girin; kaç aylık olduğu o güne göre hesaplanır. ' +
      'Çıktılar (Yazdır, PDF, Word, PNG) herkesi tek sayfada gösterir ve doğrudan paylaşılabilir.</p>';
    var gone = pcAllAssistants().filter(function (a) { return v.hideA.indexOf(a.id) >= 0; });
    var goneH = gone.length ? '<div class="nc-subbox nc-pc-gone"><b><i class="fas fa-user-slash"></i> Sayaçtan çıkarılanlar (' + gone.length + ')</b>' +
      '<p class="nc-hint" style="margin:4px 0 6px">Yalnız bu sayaçtan çıkarıldılar; programda, nöbet listesinde ve diğer yerlerde değişiklik olmaz. Sayıları saklanır, geri getirince aynen döner.</p>' +
      gone.map(function (a) { return '<button type="button" class="nc-pc-chip" data-a="' + esc(a.id) + '" onclick="NobetCloud.pcHideA(this.getAttribute(\'data-a\'),false)" title="Sayaca geri getir"><i class="fas fa-undo"></i> ' + esc(a.full_name) + '</button>'; }).join('') + '</div>' : '';
    if (!list.length) { box.innerHTML = h + '<div class="nc-empty">' + (gone.length ? 'Bütün asistanlar sayaçtan çıkarılmış.' : 'Aktif asistan yok.') + '</div>' + goneH; return; }
    if (!cols.length) { box.innerHTML = h + '<div class="nc-empty">Görünen görev yeri yok. "Sütunları Düzenle"den açabilirsiniz.</div>'; return; }
    h += '<div class="nc-pc-wrap"><table class="nc-pc-table"><thead><tr><th class="nc-pc-name">Asistan</th>' + cols.map(function (c, i) {
      var dk = ' data-c="' + esc(c.key) + '"';
      return '<th class="nc-pc-dr' + (pcNoTotal(c) ? ' nc-pc-nt' : '') + '"' + dk + ' title="' + esc((c.group ? 'Ortak sütun: ' + c.members.join(' + ') : c.name) + (pcNoTotal(c) ? ' · Servis\'te de sayılır, Toplam\'a eklenmez' : '')) + '">' + esc(c.name) + (c.group ? ' <i class="fas fa-link" style="opacity:.6;font-size:.7em"></i>' : '') +
        '<span class="nc-pc-mv">' + '<span class="nc-pc-grip" title="Sürükleyerek taşıyın"><i class="fas fa-grip-vertical"></i></span>' + '<button type="button" title="Sola taşı"' + dk + (i ? '' : ' disabled') + ' onclick="NobetCloud.pcMoveCol(this.getAttribute(\'data-c\'),-1,true)"><i class="fas fa-chevron-left"></i></button>' +
        '<button type="button" title="Sağa taşı"' + dk + (i < cols.length - 1 ? '' : ' disabled') + ' onclick="NobetCloud.pcMoveCol(this.getAttribute(\'data-c\'),1,true)"><i class="fas fa-chevron-right"></i></button></span></th>';
    }).join('') + '<th class="nc-pc-tot">Toplam</th></tr></thead><tbody>' + list.map(function (a) {
      var tn = pcTenure(v.start[a.id]), sv = v.start[a.id] || '';
      return '<tr><th class="nc-pc-name"><span class="nc-pc-nm">' + esc(a.full_name) + '</span><button type="button" class="nc-pc-out" data-a="' + esc(a.id) + '" title="Bu asistanı yalnız sayaçtan çıkar (program etkilenmez)" onclick="NobetCloud.pcHideA(this.getAttribute(\'data-a\'),true)"><i class="fas fa-user-minus"></i></button>' +
        '<button type="button" class="nc-pc-ten' + (tn ? '' : ' empty') + '" data-a="' + esc(a.id) + '" aria-label="' + esc(a.full_name + ' başlangıç tarihi' + (sv ? ' ' + isoToTr(sv) : '')) + '" title="' + esc(tn ? tn.title + ' · değiştirmek için dokunun' : 'Asistanlığa başlama tarihini girin') + '" onclick="NobetCloud.pcStartPick(this.getAttribute(\'data-a\'))">' +
        esc(tn ? tn.text : 'başlangıç tarihi girin') + '</button></th>' + cols.map(function (c) {
        var t = pcTotal(v, a.id, c), au = pcAuto(v, a.id, c.members);
        return '<td><input class="nc-pc-in" inputmode="decimal" maxlength="5" value="' + pcFmt(t) + '" placeholder="0" data-a="' + esc(a.id) + '" data-c="' + esc(c.key) + '"' +
          ' title="' + esc(a.full_name + ' · ' + c.name + (au ? ' · otomatik eklenen: ' + au + ' ay' : '')) + '"' +
          ' onfocus="this.select()" onkeydown="if(event.key===\'Enter\')this.blur()" onchange="NobetCloud.pcSet(this)" onblur="NobetCloud.pcBlur()"></td>';
      }).join('') + '<td class="nc-pc-tot" data-tot="' + esc(a.id) + '">' + (pcFmt(pcRowTotal(v, a.id, cols)) || '0') + '</td></tr>';
    }).join('') + '</tbody></table></div>' + goneH;
    box.innerHTML = h;
    pcBindDrag(box.querySelector('.nc-pc-table thead tr'), 'x');
  }
  function pcColsHtml(v) {
    var cols = pcColumns(v, true), free = cols.filter(function (c) { return !c.group; });
    var h = '<button type="button" class="btn btn-ghost nc-ghost nc-notify-back" onclick="NobetCloud.pcView(\'table\')"><i class="fas fa-arrow-left"></i> Tabloya dön</button>' +
      '<h3 class="nc-h3">Sayılan görev yerleri</h3><p class="nc-hint"><i class="fas fa-eye-slash"></i> Her görev yerini saymak zorunda değilsiniz: işaretini kaldırdığınız yer tabloda, toplamda ve çıktılarda yer almaz; sayıları silinmez, yeniden işaretleyince geri gelir. ' +
      'Satırı sürükleyerek (telefonda <i class="fas fa-grip-vertical"></i> tutamacından) ya da <i class="fas fa-arrow-up"></i> <i class="fas fa-arrow-down"></i> ile sütunun sırasını, <i class="fas fa-pen"></i> ile sayaçta görünen adı değiştirebilirsiniz (ör. "Özel Dal Pol Doç Dr Fettah Eren" → "Fettah Eren"); aylık eşleştirme görev yerinin asıl adıyla yapılır.</p>' +
      '<div class="nc-pc-cols">' + cols.map(function (c, i) {
        var on = !pcIn(v.hidden, c.key);
        return '<div class="nc-pc-colrow nc-pc-dr' + (on ? '' : ' off') + '" data-c="' + esc(c.key) + '">' + '<span class="nc-pc-grip" title="Sürükleyerek taşıyın"><i class="fas fa-grip-vertical"></i></span>' + '<label><input type="checkbox" ' + (on ? 'checked' : '') + ' data-c="' + esc(c.key) + '" onchange="NobetCloud.pcHide(this.getAttribute(\'data-c\'),!this.checked)"> <b>' + esc(c.name) + '</b>' +
          (c.group ? ' <i class="fas fa-link" style="opacity:.6"></i> <small>' + esc(c.members.join(' + ')) + '</small>' : (c.name !== c.orig ? ' <small>(' + esc(c.orig) + ')</small>' : '')) +
          (c.extra ? ' <small class="nc-pc-tag">yalnız sayaç · elle</small>' : c.joker ? ' <small class="nc-pc-tag">1. Joker otomatik</small>' : PC_SEP.indexOf(c.key) >= 0 ? ' <small class="nc-pc-tag">Servis\'le birlikte</small>' : '') + (pcNoTotal(c) ? ' <small class="nc-pc-tag nc-pc-tag-nt">Toplam\'a eklenmez</small>' : '') + '</label>' +
          '<button type="button" class="nc-pc-pen" title="Yukarı (tabloda sola)" data-c="' + esc(c.key) + '"' + (i ? '' : ' disabled') + ' onclick="NobetCloud.pcMoveCol(this.getAttribute(\'data-c\'),-1,false)"><i class="fas fa-arrow-up"></i></button>' +
          '<button type="button" class="nc-pc-pen" title="Aşağı (tabloda sağa)" data-c="' + esc(c.key) + '"' + (i < cols.length - 1 ? '' : ' disabled') + ' onclick="NobetCloud.pcMoveCol(this.getAttribute(\'data-c\'),1,false)"><i class="fas fa-arrow-down"></i></button>' +
          '<button type="button" class="nc-pc-pen" title="Adını değiştir" data-c="' + esc(c.key) + '" onclick="NobetCloud.pcRenameCol(this.getAttribute(\'data-c\'))"><i class="fas fa-pen"></i></button>' +
          (c.extra ? '<button type="button" class="nc-pc-pen nc-pc-del" title="Sayaç sütununu sil" data-c="' + esc(c.key) + '" onclick="NobetCloud.pcDelExtra(this.getAttribute(\'data-c\'))"><i class="fas fa-trash"></i></button>' : '') + '</div>';
      }).join('') + '</div>';
    h += '<div class="nc-subbox" style="margin-top:8px"><b>Yeni sayaç sütunu</b><p class="nc-hint" style="margin:4px 0 6px"><i class="fas fa-calculator"></i> Yalnız bu sayaçta görünür; programdaki görev yerlerine eklenmez. Otomatik sayılmaz, ay sayılarını elle girersiniz.</p>' +
      '<div class="nc-toolbar" style="margin:0"><input class="nc-input" id="ncPcExtraName" maxlength="40" placeholder="Sütun adı (ör. Dış rotasyon)" value="' + esc(S.pcExtraDraft || '') + '" oninput="NobetCloud.pcExtraDraft(this.value)" onkeydown="if(event.key===\'Enter\')NobetCloud.pcAddExtra()">' +
      '<button class="btn btn-success" id="ncPcExtraBtn" onclick="NobetCloud.pcAddExtra()"><i class="fas fa-plus"></i> Sütun ekle</button></div></div>';
    h += '<h3 class="nc-h3">Ortak sayılan sütunlar</h3><p class="nc-hint"><i class="fas fa-link"></i> Birkaç görev yerini tek sütunda birlikte saydırabilirsiniz (ör. Pol-1 + Pol-2 + Pol-3 → Poliklinik). Aynı ay birden çok üyede çalışan asistan o ay için 1 ay sayılır. Ortak sütunu ayırınca her yer eski sayısına döner.</p>';
    h += v.groups.length ? v.groups.map(function (g) {
      return '<div class="nc-pc-group"><b>' + esc(g.name) + '</b> <span class="nc-hint" style="margin:0">' + esc((g.members || []).join(' + ')) + '</span>' +
        '<button class="btn btn-ghost nc-ghost" data-g="' + esc(g.id) + '" onclick="NobetCloud.pcUngroup(this.getAttribute(\'data-g\'))"><i class="fas fa-unlink"></i> Ayır</button></div>';
    }).join('') : '<p class="nc-hint">Ortak sütun yok.</p>';
    h += '<div class="nc-subbox" style="margin-top:8px"><b>Yeni ortak sütun</b><div class="nc-toolbar" style="margin:6px 0"><input class="nc-input" id="ncPcGroupName" maxlength="40" placeholder="Sütun adı (ör. Poliklinik)" value="' + esc((S.pcDraft && S.pcDraft.name) || '') + '" oninput="NobetCloud.pcDraft()"></div>' +
      '<div class="nc-pc-chips" id="ncPcGroupPick">' + (free.length ? free.map(function (c) {
        var ck = S.pcDraft && pcIn(S.pcDraft.picks, c.key);
        return '<label class="nc-pc-chip' + (ck ? ' on' : '') + '"><input type="checkbox" value="' + esc(c.key) + '"' + (ck ? ' checked' : '') + ' onchange="NobetCloud.pcDraft()"> ' + esc(c.name) + '</label>';
      }).join('') : '<span class="nc-hint">Seçilebilecek görev yeri yok.</span>') + '</div>' +
      '<div class="nc-toolbar" style="margin-top:8px"><button class="btn btn-success" id="ncPcGroupBtn" onclick="NobetCloud.pcGroup()"><i class="fas fa-link"></i> Ortak sütun oluştur</button></div></div>';
    return h;
  }
  function pcParse(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.');
    if (s === '') return 0;
    if (!/^\d{1,3}(\.\d)?$/.test(s)) return null;
    return Number(s);
  }
  function pcSet(el) {
    var id = el.getAttribute('data-a'), key = el.getAttribute('data-c'), n = pcParse(el.value);
    if (n === null) { alertBox('Geçersiz sayı', 'Ay sayısını 0 ile 999 arasında yazın (ör. 3 veya 1,5).'); renderPlaceCounter(); return; }
    el.disabled = true;
    pcSave(function (v) {
      var col = pcColumns(v, true).filter(function (c) { return c.key === key; })[0];
      if (!col) return false;
      if (pcTotal(v, id, col) === n) return false;
      if (col.group) {
        var rest = Math.round((n - pcBaseSum(v, id, col.members) - pcAuto(v, id, col.members)) * 10) / 10;
        v.adj[id] = v.adj[id] || {};
        if (rest) v.adj[id][key] = rest; else delete v.adj[id][key];
      } else {
        var b = Math.round((n - pcAuto(v, id, col.members)) * 10) / 10;
        v.base[id] = v.base[id] || {};
        if (b) v.base[id][key] = b; else delete v.base[id][key];
      }
    }).then(function (ok) {
      // Yalnızca bu kutu güncellenir; başka kutuya geçilmişse imleç yerinde kalır
      el.disabled = false;
      var v = S.pc && S.pc.value, col = v && pcColumns(v, true).filter(function (c) { return c.key === key; })[0];
      if (col) el.value = pcFmt(pcTotal(v, id, col));
      var tc = v && document.querySelector('#ncPcBody td[data-tot="' + id + '"]');
      if (tc) tc.textContent = pcFmt(pcRowTotal(v, id, pcColumns(v))) || '0';
      if (ok) toast('Kaydedildi', 'ok');
    });
  }
  function pcBlur() { setTimeout(function () { if (S._pcLater) renderPlaceCounter(); }, 0); }
  function pcHide(key, hide) {
    pcSave(function (v) { v.hidden = v.hidden.filter(function (x) { return x !== key; }); if (hide) v.hidden.push(key); }).then(renderPlaceCounter);
  }
  function pcAddExtra() {
    var inp = $('ncPcExtraName'), name = String((inp && inp.value) || '').trim();
    if (!name) { alertBox('Ad gerekli', 'Yeni sayaç sütunu için bir ad yazın.'); return; }
    var v = S.pc && S.pc.value;
    if (v && pcColumns(v, true).some(function (c) { return c.name.toLocaleLowerCase('tr') === name.toLocaleLowerCase('tr'); })) { alertBox('Bu ad var', '"' + name + '" adında bir sütun zaten var.'); return; }
    var btn = $('ncPcExtraBtn'); if (btn) btn.disabled = true;
    pcSave(function (x) {
      if (x.extra.some(function (e) { return e.name === name; })) return false;
      x.extra.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: name });
    }).then(function (ok) {
      if (btn) btn.disabled = false;
      if (ok) { S.pcExtraDraft = ''; toast('Sayaç sütunu eklendi', 'ok'); }
      renderPlaceCounter();
    });
  }
  function pcDelExtra(key) {
    var v = S.pc && S.pc.value, col = v && pcColumns(v, true).filter(function (c) { return c.key === key && c.extra; })[0]; if (!col) return;
    confirmBox('Sayaç sütununu sil', '"' + col.name + '" sütunu ve bu sütuna girilen bütün ay sayıları silinecek. Bu işlem geri alınamaz. Devam edilsin mi?', function () {
      pcSave(function (x) {
        var id = key.slice(2);
        x.extra = x.extra.filter(function (e) { return e.id !== id; });
        Object.keys(x.base).forEach(function (a) { if (x.base[a]) delete x.base[a][key]; });
        x.hidden = x.hidden.filter(function (k) { return k !== key; });
        x.order = x.order.filter(function (k) { return k !== key; });
        x.groups.forEach(function (g) { g.members = (g.members || []).filter(function (m) { return m !== key; }); });
      }).then(function (ok) { renderPlaceCounter(); if (ok) toast('Sayaç sütunu silindi', 'ok'); });
    });
  }
  function pcDraftSave() {
    var nm = $('ncPcGroupName');
    S.pcDraft = { name: nm ? nm.value : '', picks: Array.prototype.slice.call(document.querySelectorAll('#ncPcGroupPick input:checked')).map(function (x) { return x.value; }) };
    document.querySelectorAll('#ncPcGroupPick label').forEach(function (l) { var i = l.querySelector('input'); l.classList.toggle('on', !!(i && i.checked)); });
  }
  function pcGroup() {
    var name = String(($('ncPcGroupName') || {}).value || '').trim();
    var picks = Array.prototype.slice.call(document.querySelectorAll('#ncPcGroupPick input:checked')).map(function (x) { return x.value; });
    if (!name) { alertBox('Ad gerekli', 'Ortak sütun için bir ad yazın.'); return; }
    if (picks.length < 2) { alertBox('En az iki görev yeri', 'Ortak saymak için en az iki görev yeri seçin.'); return; }
    var btn = $('ncPcGroupBtn'); if (btn) btn.disabled = true;
    pcSave(function (v) {
      var used = {}; v.groups.forEach(function (g) { (g.members || []).forEach(function (m) { used[m] = 1; }); });
      var mem = picks.filter(function (p) { return !used[p]; }); if (mem.length < 2) return false;
      var gid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      v.groups.push({ id: gid, name: name, members: mem });
      if (v.order.length) { // ortak sütun, sıradaki ilk üyesinin yerine geçer
        var at = Math.min.apply(null, mem.map(function (m) { var q = v.order.indexOf(m); return q < 0 ? 1e9 : q; }));
        v.order = v.order.filter(function (k) { return mem.indexOf(k) < 0; });
        if (at < 1e9) v.order.splice(Math.min(at, v.order.length), 0, 'g:' + gid);
      }
    }).then(function (ok) {
      if (btn) btn.disabled = false;
      var made = ok && S.pc && S.pc.value.groups.some(function (g) { return g.name === name && picks.every(function (p) { return pcIn(g.members, p); }); });
      if (made) S.pcDraft = null;
      renderPlaceCounter();
      if (made) toast('Ortak sütun oluşturuldu', 'ok');
      else if (ok) alertBox('Oluşturulamadı', 'Seçtiğiniz görev yerlerinden bazıları zaten başka bir ortak sütunda. Sayfayı yenileyip tekrar deneyin.');
    });
  }
  function pcUngroup(gid) {
    var g = S.pc && S.pc.value.groups.filter(function (x) { return x.id === gid; })[0]; if (!g) return;
    confirmBox('Ortak sütunu ayır', '"' + g.name + '" ortak sütunu ayrılacak; ' + g.members.join(', ') + ' yeniden ayrı sütunlarda kendi sayılarıyla görünecek. Ortak sütuna elle yazılan düzeltmeler kaldırılır. Devam edilsin mi?', function () {
      pcSave(function (v) {
        var k = 'g:' + gid;
        var gg = v.groups.filter(function (x) { return x.id === gid; })[0];
        v.groups = v.groups.filter(function (x) { return x.id !== gid; });
        v.hidden = v.hidden.filter(function (x) { return x !== k; });
        var oi = v.order.indexOf(k); // ayrılan yerler ortak sütunun yerinde kalır
        if (oi >= 0) Array.prototype.splice.apply(v.order, [oi, 1].concat(((gg && gg.members) || []).filter(function (m) { return v.order.indexOf(m) < 0; })));
        Object.keys(v.adj).forEach(function (id) { if (v.adj[id]) delete v.adj[id][k]; });
      }).then(renderPlaceCounter);
    });
  }

  // ------------------------------------------------------------------ İstekleri Düzenle: İstekler / İstenmeyenler / İzinler
  // request_settings = { enabled, blocked, allowed, limit, limits,  unwanted: {...}, permit: {..., weekdayOnly} } (kurallar sunucuda da denetlenir)
  var REQ_KINDS = {
    wanted:   { tab: 'İstekler',      icon: 'fa-check',          color: '#16a34a', noun: 'istenen gün',   Noun: 'İstenen gün' },
    unwanted: { tab: 'İstenmeyenler', icon: 'fa-ban',            color: '#dc2626', noun: 'istenmeyen gün', Noun: 'İstenmeyen gün' },
    permit:   { tab: 'İzinler',       icon: 'fa-umbrella-beach', color: '#0284c7', noun: 'izin',          Noun: 'İzin' }
  };
  async function loadReqSettings() {
    var r = await C.getClient().from('app_settings').select('*').eq('key', 'request_settings').maybeSingle();
    S.reqSet = r.error ? { error: C.friendlyError(r.error) } : { row: r.data, value: (r.data && r.data.value) || { enabled: true, blocked: [] } };
    renderReqSettings();
  }
  async function saveReqSettings(value, msg) {
    var c = C.getClient(), row = S.reqSet && S.reqSet.row;
    var r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'request_settings').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'request_settings', value: value }).select();
    if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Ayar başka bir oturumda değişti; güncel hâli yüklendi.'); return loadReqSettings(); }
    S.reqSet = { row: r.data[0], value: r.data[0].value };
    renderReqSettings();
    toast(msg || 'İstek ayarı kaydedildi', 'ok');
  }
  function openReqSettings() {
    S.reqQ = ''; S.reqTab = S.reqTab || 'wanted';
    ensureModal('ncReqSetModal', '<div class="modal-content nc-modal-sm nc-req-modal">' +
      '<div class="modal-header"><h2><i class="fas fa-sliders-h" style="color:var(--primary)"></i> İstekleri Düzenle</h2><span class="close-modal" onclick="NobetCloud.close(\'ncReqSetModal\')">&times;</span></div>' +
      '<div id="ncReqSetBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
    $('ncReqSetModal').style.zIndex = 4000; // istekler penceresinin üstünde açılsın
    show('ncReqSetModal');
    loadReqSettings();
  }
  function reqNum(x) { return typeof x === 'number' && isFinite(x) && x >= 0 ? Math.floor(x) : null; }
  // Bir türün ayarı (istenen gün eski yerinde, diğerleri kendi anahtarında)
  function reqCfg(v, kind) {
    var c = (kind === 'wanted' ? v : v[kind]) || {}, lim = {};
    Object.keys(c.limits && typeof c.limits === 'object' ? c.limits : {}).forEach(function (k) { var n = reqNum(c.limits[k]); if (n != null) lim[k] = n; });
    var o = { enabled: c.enabled !== false, blocked: Array.isArray(c.blocked) ? c.blocked.slice() : [], allowed: Array.isArray(c.allowed) ? c.allowed.slice() : [], limit: reqNum(c.limit), limits: lim };
    if (kind === 'permit') o.weekdayOnly = c.weekdayOnly !== false;
    return o;
  }
  function reqValue() { return JSON.parse(JSON.stringify((S.reqSet && S.reqSet.value) || {})); }
  function reqPut(kind, fn, msg) {
    var v = reqValue(), c = reqCfg(v, kind);
    if (fn(c) === false) return;
    if (kind === 'wanted') Object.assign(v, c); else v[kind] = c;
    saveReqSettings(v, msg);
  }
  function renderReqSettings() {
    var box = $('ncReqSetBody'); if (!box) return;
    var st = S.reqSet; if (!st) return;
    if (st.error) { box.innerHTML = '<div class="nc-warn">' + esc(st.error) + '</div>'; return; }
    var kind = S.reqTab || 'wanted', K = REQ_KINDS[kind], all = st.value || {};
    var h = '<div class="nc-req-tabs">' + Object.keys(REQ_KINDS).map(function (k) {
      var c = reqCfg(all, k);
      return '<button type="button" class="nc-req-tab' + (k === kind ? ' on' : '') + '" onclick="NobetCloud.reqSetTab(\'' + k + '\')"><i class="fas ' + REQ_KINDS[k].icon + '" style="color:' + REQ_KINDS[k].color + '"></i> ' + REQ_KINDS[k].tab +
        ' <small class="nc-badge ' + (c.enabled ? 'green' : 'gray') + '">' + (c.enabled ? 'açık' : 'kapalı') + '</small></button>';
    }).join('') + '</div>';
    // Genel açıkken herkes açık, 'blocked' kapalı; genel kapalıyken herkes kapalı, 'allowed' açık
    var v = reqCfg(all, kind), on = v.enabled;
    var isOn = function (id) { return on ? v.blocked.indexOf(id) < 0 : v.allowed.indexOf(id) >= 0; };
    var act = activeAssistants(), q = lc(S.reqQ || '');
    var vis = act.filter(function (a) { return !q || lc(a.full_name).indexOf(q) >= 0; });
    var nOpen = act.filter(function (a) { return isOn(a.id); }).length;
    h += '<label class="nc-switch-row"><span><b>Kullanıcılardan ' + K.noun + ' al</b><br><small>' + (on ? 'Açık: personel takvimde ' + K.noun + ' işaretleyip gönderebilir.' : 'Kapalı: personel sayfasındaki "' + (kind === 'permit' ? 'İzinli' : K.Noun.replace(' gün', '')) + '" düğmesi görünür ama silik ve basılamaz. Diğer işaretler ve mesaj gönderilebilir.') + '</small></span>' +
      '<input type="checkbox" class="nc-switch" ' + (on ? 'checked' : '') + ' onchange="NobetCloud.reqSetGlobal(this.checked)"></label>';
    h += '<div class="nc-req-lim"><label><b>Herkes için en çok</b> <input class="nc-input nc-req-num" type="number" min="0" max="31" inputmode="numeric" placeholder="sınırsız" value="' + (v.limit == null ? '' : v.limit) + '" onchange="NobetCloud.reqSetLimit(this.value)"> ' + K.noun + '</label>' +
      '<small>Boş bırakırsanız sınır yoktur. Kişiye özel sınırı aşağıdaki listeden verebilirsiniz; kişiye özel sınır genel sınırın yerine geçer.</small></div>';
    if (kind === 'permit') h += '<label class="nc-switch-row"><span><b>İzin yalnız hafta içi günlere yazılabilsin</b><br><small>' + (v.weekdayOnly ? 'Açık: cumartesi ve pazar günlerine izin işaretlenemez.' : 'Kapalı: hafta sonuna da izin yazılabilir.') + '</small></span>' +
      '<input type="checkbox" class="nc-switch" ' + (v.weekdayOnly ? 'checked' : '') + ' onchange="NobetCloud.reqSetWeekday(this.checked)"></label>';
    h += '<h3 class="nc-h3">Kişilere göre ' + K.noun + ' <span class="nc-count">' + nOpen + ' / ' + act.length + '</span></h3>' +
      '<p class="nc-hint"><i class="fas fa-info-circle"></i> ' + (on ? 'Genel anahtar açık: herkesten ' + K.noun + ' alınır; istediğiniz kişiyi kapatabilirsiniz.' : 'Genel anahtar kapalı: kimseden ' + K.noun + ' alınmaz; istediğiniz kişiyi açabilirsiniz.') + ' Sayı kutusu o kişinin en çok kaç ' + K.noun + ' işaretleyebileceğidir.</p>' +
      '<input class="nc-input" placeholder="Ad yazarak arayın…" value="' + esc(S.reqQ || '') + '" oninput="NobetCloud.reqSetFilter(this.value)" id="ncReqSetSearch" style="margin-bottom:6px">' +
      '<div class="nc-genlist">' + (vis.length ? vis.map(function (a) {
        var ok = isOn(a.id), pl = v.limits[a.id];
        return '<div class="nc-genitem nc-req"><span class="nc-name">' + esc(a.full_name) + '</span><span class="nc-badge ' + (ok ? 'green' : 'gray') + '">' + (ok ? K.Noun + ' alınır' : K.Noun + ' alınmaz') + '</span>' +
          '<input class="nc-input nc-req-num" type="number" min="0" max="31" inputmode="numeric" title="' + esc(a.full_name) + ' için en çok ' + K.noun + ' (boş: genel sınır)" placeholder="' + (v.limit == null ? '∞' : v.limit) + '" value="' + (pl == null ? '' : pl) + '" data-a="' + a.id + '" onchange="NobetCloud.reqSetPersonLimit(this.getAttribute(\'data-a\'),this.value)"' + (ok ? '' : ' disabled') + '>' +
          '<input type="checkbox" class="nc-switch" ' + (ok ? 'checked' : '') + ' aria-label="' + esc(a.full_name) + '" onchange="NobetCloud.reqSetPerson(\'' + a.id + '\',this.checked)"></div>';
      }).join('') : '<div class="nc-empty">Eşleşen asistan yok.</div>') + '</div>';
    box.innerHTML = h;
    var sInp = $('ncReqSetSearch'); if (sInp && S.reqQ) { sInp.focus(); sInp.setSelectionRange(S.reqQ.length, S.reqQ.length); }
  }
  function reqParse(t) {
    t = String(t == null ? '' : t).trim(); if (!t) return null;
    var n = Number(t); if (!isFinite(n) || n < 0 || n > 31 || Math.floor(n) !== n) return undefined;
    return n;
  }
  // Genel anahtar değişince kişi istisnaları sıfırlanır: açıkken herkes açık, kapalıyken herkes kapalı görünür
  function reqSetGlobal(on) { var K = REQ_KINDS[S.reqTab || 'wanted']; reqPut(S.reqTab || 'wanted', function (c) { c.enabled = !!on; c.blocked = []; c.allowed = []; }, K.Noun + ' alımı ' + (on ? 'açıldı' : 'kapatıldı')); }
  function reqSetPerson(id, on) {
    reqPut(S.reqTab || 'wanted', function (c) {
      c.blocked = c.blocked.filter(function (x) { return x !== id; });
      c.allowed = c.allowed.filter(function (x) { return x !== id; });
      if (c.enabled && !on) c.blocked.push(id);
      if (!c.enabled && on) c.allowed.push(id);
    });
  }
  function reqSetLimit(t) {
    var n = reqParse(t); if (n === undefined) { alertBox('Geçersiz sayı', '0 ile 31 arasında bir tam sayı yazın ya da sınırsız için boş bırakın.'); return renderReqSettings(); }
    reqPut(S.reqTab || 'wanted', function (c) { if (c.limit === n) return false; c.limit = n; }, n == null ? 'Genel sınır kaldırıldı' : 'Genel sınır: en çok ' + n);
  }
  function reqSetPersonLimit(id, t) {
    var n = reqParse(t); if (n === undefined) { alertBox('Geçersiz sayı', '0 ile 31 arasında bir tam sayı yazın ya da genel sınır için boş bırakın.'); return renderReqSettings(); }
    reqPut(S.reqTab || 'wanted', function (c) { if ((c.limits[id] == null ? null : c.limits[id]) === n) return false; if (n == null) delete c.limits[id]; else c.limits[id] = n; }, 'Kişiye özel sınır kaydedildi');
  }
  function reqSetWeekday(on) { reqPut('permit', function (c) { c.weekdayOnly = !!on; }, on ? 'İzin yalnız hafta içi' : 'Hafta sonuna da izin yazılabilir'); }



  // ------------------------------------------------------------------ Geliştirme Fikirleri (yalnızca not defteri)
  // app_settings 'dev_ideas' = { items: [{ id, text, created_at }] }
  async function loadIdeas() {
    var r = await C.getClient().from('app_settings').select('*').eq('key', 'dev_ideas').maybeSingle();
    S.ideas = r.error ? { error: C.friendlyError(r.error) } : { row: r.data || null, items: (r.data && r.data.value && Array.isArray(r.data.value.items)) ? r.data.value.items : [] };
    S.ideaSel = S.ideaSel || {};
    if (isPanelOpen() && S.tab === 'ideas') renderPanel();
  }
  async function saveIdeas(items, msg) {
    var c = C.getClient(), row = S.ideas && S.ideas.row, value = { items: items };
    var r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'dev_ideas').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'dev_ideas', value: value }).select();
    if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Notlar başka bir oturumda değişti; güncel hâli yüklendi, lütfen tekrar deneyin.'); return loadIdeas(); }
    S.ideas = { row: r.data[0], items: items };
    if (msg) toast(msg, 'ok');
    renderPanel();
  }
  function renderIdeas() {
    if (!S.ideas) { loadIdeas(); return '<div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div>'; }
    if (S.ideas.error) return '<div class="nc-warn">' + esc(S.ideas.error) + '</div>';
    var items = S.ideas.items, nSel = items.filter(function (x) { return S.ideaSel[x.id]; }).length;
    var h = '<div class="nc-subbox" style="margin-bottom:10px"><label class="nc-label" style="margin-top:0" for="ncIdeaNew">Yeni fikir</label>' +
      '<textarea class="nc-input" id="ncIdeaNew" rows="3" maxlength="4000" placeholder="Aklınıza gelen geliştirme fikrini yazın…" style="resize:vertical;font:inherit"></textarea>' +
      '<div class="nc-row-end" style="margin-top:6px"><button class="btn btn-success" onclick="NobetCloud.ideaAdd()"><i class="fas fa-plus"></i> Ekle</button></div></div>';
    if (!items.length) return h + '<div class="nc-empty">Henüz not yok.</div>';
    h += '<div class="nc-toolbar"><label class="nc-check" style="margin:0"><input type="checkbox" ' + (nSel && nSel === items.length ? 'checked' : '') + ' onchange="NobetCloud.ideaSelAll(this.checked)"> Tümünü seç</label>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.ideaCopy(' + (nSel ? 'true' : 'false') + ')"><i class="fas fa-copy"></i> ' + (nSel ? 'Seçilenleri kopyala (' + nSel + ')' : 'Tümünü kopyala') + '</button>' +
      '<button class="btn nc-red" ' + (nSel ? '' : 'disabled') + ' onclick="NobetCloud.ideaDelete()"><i class="fas fa-trash"></i> Seçilenleri sil (' + nSel + ')</button></div>';
    h += '<div class="nc-list">' + items.map(function (x, i) {
      return '<div class="nc-item nc-idea"><input type="checkbox" style="width:18px;height:18px;flex:none" ' + (S.ideaSel[x.id] ? 'checked' : '') + ' onchange="NobetCloud.ideaSel(\'' + esc(x.id) + '\',this.checked)">' +
        '<span class="nc-rank">' + (i + 1) + '.</span><span class="nc-idea-text">' + esc(x.text) + '<small>' + esc(C.fmtDateTime(x.created_at)) + '</small></span>' +
        '<span class="nc-actions"><button title="Kopyala" onclick="NobetCloud.ideaCopyOne(\'' + esc(x.id) + '\')"><i class="fas fa-copy"></i></button>' +
        '<button title="Sil" class="danger" onclick="NobetCloud.ideaDelete(\'' + esc(x.id) + '\')"><i class="fas fa-trash"></i></button></span></div>';
    }).join('') + '</div>';
    return h;
  }
  function ideaAdd() {
    var el = $('ncIdeaNew'), t = el ? el.value.trim() : '';
    if (!t) { if (el) el.focus(); return; }
    var items = (S.ideas.items || []).concat([{ id: 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text: t, created_at: new Date().toISOString() }]);
    saveIdeas(items, 'Fikir eklendi');
  }
  function copyText(t, n) {
    var done = function () { toast(n + ' not kopyalandı', 'ok'); };
    var fallback = function () { C.dialog({ title: 'Metni Kopyalayın', message: 'Otomatik kopyalanamadı. Metin seçili durumda; Ctrl+C (telefonda uzun basıp Kopyala) ile kopyalayın.', input: true, value: t, readonly: true, cancelText: null, okText: 'Tamam' }); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, fallback);
    else fallback();
  }
  function ideaCopy(onlySel) {
    var items = (S.ideas.items || []).filter(function (x) { return !onlySel || S.ideaSel[x.id]; });
    if (!items.length) return;
    copyText(items.map(function (x, i) { return (i + 1) + '. ' + x.text; }).join('\n'), items.length);
  }
  function ideaCopyOne(id) { var x = (S.ideas.items || []).find(function (y) { return y.id === id; }); if (x) copyText(x.text, 1); }
  function ideaDelete(id) {
    var items = S.ideas.items || [];
    var del = id ? items.filter(function (x) { return x.id === id; }) : items.filter(function (x) { return S.ideaSel[x.id]; });
    if (!del.length) return;
    confirmBox(del.length > 1 ? 'Notları Sil' : 'Notu Sil', (del.length > 1 ? del.length + ' not' : 'Bu not') + ' silinecek. Devam edilsin mi?\n\n' +
      del.map(function (x) { return '• ' + (x.text.length > 90 ? x.text.slice(0, 87) + '…' : x.text); }).join('\n'), function () {
      var ids = del.map(function (x) { return x.id; });
      ids.forEach(function (k) { delete S.ideaSel[k]; });
      saveIdeas(items.filter(function (x) { return ids.indexOf(x.id) < 0; }), del.length + ' not silindi');
    });
  }

  // ---- Asistanlar
  function accountBadge(a) {
    if (!a.is_active) return '<span class="nc-badge gray">Pasif</span>';
    if (a.code_requested_at) return '<span class="nc-badge red" title="' + esc(C.fmtDateTime(a.code_requested_at)) + ' · Yukarıdaki Kod Talepleri bölümünden kod üretin">Kod istedi</span>';
    if (a.account_status === 'active') return '<span class="nc-badge green" title="Kullanıcı adı: ' + esc(a.username) + '">Hesap aktif</span>';
    if (a.account_status === 'pending') return '<span class="nc-badge amber">Aktivasyon bekliyor</span>';
    return '<span class="nc-badge gray">Hesap yok</span>';
  }
  // Kod düğmesi: yeni kod talebi gelince (bu cihazda düğmeye basılana kadar) kırmızı, değilse gri
  var CODE_SEEN_KEY = 'ncCodeSeenAt';
  function codeSeenAt() { try { return +localStorage.getItem(CODE_SEEN_KEY) || 0; } catch (e) { return 0; } }
  function codeAlertCount() {
    var seen = codeSeenAt();
    return ((S.defs && S.defs.code_requests) || []).filter(function (q) { return new Date(q.created_at).getTime() > seen; }).length;
  }
  function markCodesSeen() { try { localStorage.setItem(CODE_SEEN_KEY, String(Date.now())); } catch (e) {} }
  async function loadReqCodes() {
    try {
      var r = await C.callFunction('admin-accounts', { action: 'list_request_codes' });
      S.reqCodes = {}; (r.codes || []).forEach(function (x) { S.reqCodes[x.request_id] = x.code; });
      if (isPanelOpen() && S.tab === 'assistants') renderPanel();
    } catch (e) { console.warn('Kodlar okunamadı:', e); }
  }
  function renderAssistants() {
    var list = (S.defs.assistants || []).slice().sort(byOrder);
    var act = list.filter(function (a) { return a.is_active; });
    var pas = list.filter(function (a) { return !a.is_active; });
    var noAccount = act.filter(function (a) { return a.account_status !== 'active'; }).length;
    var alertN = codeAlertCount();
    var h = '<div class="nc-toolbar"><button class="btn nc-red" onclick="NobetCloud.openMessagesPanel()"><i class="fas fa-envelope-open-text"></i> Asistanlardan Gelen İstekler</button>' +
      '<button class="btn" style="background:#0d9488;color:#fff" onclick="window.SonDakika && SonDakika.open()"><i class="fas fa-user-clock"></i> Son Dakika İzni</button>' +
      '<button class="btn" style="background:#7c3aed;color:#fff" onclick="NobetCloud.openAnnounce()"><i class="fas fa-bullhorn"></i> Duyuru Gönder</button>' +
      '<button class="btn ' + (alertN ? 'nc-red' : 'nc-gray') + '" onclick="NobetCloud.toggleCodes()" title="' + (alertN ? 'Yeni kod talebi var' : 'Kod işlemleri') + '"><i class="fas ' + (S.showCodeBtns ? 'fa-chevron-up' : 'fa-id-card') + '"></i> Kod' + (alertN ? ' <span class="nc-count" style="background:#fff;color:#b91c1c">' + alertN + '</span>' : '') + '</button>' +
      '<span id="ncPeriodQuick">' + periodQuickHtml() + '</span></div>';
    if (S.showCodeBtns) {
      h += '<div class="nc-subbox" style="margin-bottom:10px"><div class="nc-toolbar">' +
        '<button class="btn btn-primary" onclick="NobetCloud.openCodeGen()" ' + (act.length ? '' : 'disabled') + '><i class="fas fa-user-check"></i> Asistanlara kod üret</button>' +
        '<button class="btn btn-primary" onclick="NobetCloud.bulkActivation()" ' + (noAccount ? '' : 'disabled') + ' title="Hesabı olmayan asistanlara aktivasyon kodu"><i class="fas fa-id-card"></i> Kodu olmayanlara kod üret (' + noAccount + ')</button></div>' +
        (codeRequestsHtml() || '<p class="nc-hint" style="margin:6px 0 0"><i class="fas fa-key"></i> Son 7 günde kod talebi yok.</p>') + '</div>';
    }
    // Asistan listesi (aktif ve pasif tek listede, ekleme kutusu içinde) ve yanında Kıdem Düzenle
    h += '<div class="nc-toolbar"><button class="btn btn-dark" onclick="NobetCloud.toggleAsList()"><i class="fas ' + (S.showAsList ? 'fa-chevron-up' : 'fa-chevron-down') + '"></i> Asistan Listesi <span class="nc-count" style="background:#fff;color:#0f172a">' + list.length + '</span></button>' +
      '<button class="btn btn-dark" onclick="NobetCloud.toggleSeniority()"><i class="fas ' + (S.showSeniority ? 'fa-chevron-up' : 'fa-sort-amount-down') + '"></i> Kıdem Düzenle</button>' +
      '<button class="btn" style="background:#0ea5e9;color:#fff" onclick="NobetCloud.openPlaceCounter()" title="Her asistanın hangi görev yerinde kaç ay çalıştığı ve kaç aylık olduğu"><i class="fas fa-table"></i> Görev Yeri ve Süre Sayacı</button>' +
      '<button class="btn" style="background:#db2777;color:#fff" onclick="NobetCloud.openMilk()" title="Süt izninde olan asistanlar ve mesaiden çıkış saatleri"><i class="fas fa-baby"></i> Süt İzni</button>' +
      '<button class="btn" style="background:#0f766e;color:#fff" onclick="NobetCloud.openIcap()" title="Haftalık icapçı öğretim üyesi listesi; nöbet çıktılarındaki İcapçı Öğretim Üyesi sütunu"><i class="fas fa-user-tie"></i> İcapçı Öğretim Üyesi</button></div>';
    if (S.showSeniority) h += '<div class="nc-subbox" style="margin-bottom:10px"><h3 class="nc-h3" style="margin-top:0">Kıdem Sırası</h3>' + renderSeniority() + '</div>';
    if (S.showAsList) {
      h += '<div class="nc-subbox">' +
        '<div class="nc-toolbar"><input class="nc-input" id="ncNewAsName" placeholder="Ad Soyad yazıp Ekle\'ye basın" onkeydown="if(event.key===\'Enter\')NobetCloud.addAssistant()">' +
        '<button class="btn btn-success" onclick="NobetCloud.addAssistant()"><i class="fas fa-plus"></i> Ekle</button></div>';
      var gu = genderUnknown();
      if (gu.length) h += '<div class="nc-gender-warn"><i class="fas fa-venus-mars"></i> Sistem şu asistanların cinsiyetini isimden belirleyemedi; adın solundaki gri <b>?</b> simgesine tıklayıp atayın: ' +
        gu.map(function (a) { return '<a href="#" data-a="' + esc(a.id) + '" onclick="NobetCloud.genderEdit(this.getAttribute(\'data-a\'));return false;">' + esc(a.full_name) + '</a>'; }).join(', ') + '</div>';
      h += '<p class="nc-hint"><i class="fas fa-venus-mars"></i> Adın solundaki simge: <span style="color:#db2777;font-weight:700">pembe</span> kadın, <span style="color:#2563eb;font-weight:700">mavi</span> erkek. Sistem isimden belirler; değiştirmek için simgeye tıklayın.</p>';
      h += '<p class="nc-hint"><i class="fas fa-arrows-alt-v"></i> Aktif asistanların sırasını satırı tutup sürükleyerek veya oklarla değiştirin. Bu sıra "Asistan Seç" ekranında kullanılır. Pasif asistanlar listenin sonunda belirtilir.</p>' +
        '<div class="nc-list" data-dnd="assistants">' + act.map(function (a, i) { return assistantRow(a, i, act.length); }).join('') + '</div>' +
        (pas.length ? '<div class="nc-list" style="margin-top:6px">' + pas.map(function (a) { return assistantRow(a, -1, 0); }).join('') + '</div>' : '') +
        '</div>';
    }
    return h;
  }
  function assistantRow(a, i, n) {
    var act = a.is_active;
    return '<div class="nc-item' + (act ? '' : ' inactive') + '" ' + (act ? 'draggable="true" data-id="' + a.id + '"' : '') + '>' +
      (act ? '<span class="nc-handle" title="Sürükle"><i class="fas fa-grip-vertical"></i></span>' +
        '<span class="nc-arrows"><button title="Yukarı" ' + (i === 0 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'assistants\',\'' + a.id + '\',-1)"><i class="fas fa-chevron-up"></i></button>' +
        '<button title="Aşağı" ' + (i === n - 1 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'assistants\',\'' + a.id + '\',1)"><i class="fas fa-chevron-down"></i></button></span>' : '') +
      genderIcon(a) + '<span class="nc-name">' + esc(a.full_name) + (a.username ? '<small>@' + esc(a.username) + '</small>' : '') + '</span>' + accountBadge(a) +
      '<span class="nc-actions">' +
      '<button title="Düzenle" onclick="NobetCloud.editAssistant(\'' + a.id + '\')"><i class="fas fa-pen"></i></button>' +
      (act ? '<button title="Şifre sıfırlama / aktivasyon kodu" onclick="NobetCloud.codeFor(\'' + a.id + '\')"><i class="fas fa-key"></i></button>' : '') +
      (act ? '<button title="Pasife al" class="warn" onclick="NobetCloud.setActive(\'' + a.id + '\',false)"><i class="fas fa-user-slash"></i></button>'
           : '<button title="Aktifleştir" class="ok" onclick="NobetCloud.setActive(\'' + a.id + '\',true)"><i class="fas fa-user-check"></i></button>') +
      '<button title="Sil" class="danger" onclick="NobetCloud.deleteAssistant(\'' + a.id + '\')"><i class="fas fa-trash"></i></button>' +
      '</span></div>';
  }

  function localLegacyNames() {
    var names = [];
    var push = function (n) { n = String(n || '').trim(); if (n && !names.some(function (x) { return x.toLocaleLowerCase('tr-TR') === n.toLocaleLowerCase('tr-TR'); })) names.push(n); };
    try { var raw = JSON.parse(localStorage.getItem('nobetData') || 'null'); if (raw && Array.isArray(raw.masterList)) raw.masterList.forEach(push); if (raw && Array.isArray(raw.docs)) raw.docs.forEach(function (d) { push(d && d.name); }); } catch (e) {}
    if (typeof window.__nobetLocalSnapshot === 'function') { var s = window.__nobetLocalSnapshot(); (s.masterList || []).forEach(push); (s.docNames || []).forEach(push); }
    return names;
  }
  function renderImportBox(compact) {
    var existing = (S.defs.assistants || []).map(function (a) { return a.full_name.toLocaleLowerCase('tr-TR'); });
    var names = localLegacyNames().filter(function (n) { return existing.indexOf(n.toLocaleLowerCase('tr-TR')) < 0; });
    var snap = typeof window.__nobetLocalSnapshot === 'function' ? window.__nobetLocalSnapshot() : { specialUnits: [], workplaceUnits: [] };
    var suNames = (S.defs.special_units || []).map(function (u) { return u.name.toLocaleLowerCase('tr-TR'); });
    var wpNames = (S.defs.work_places || []).map(function (u) { return u.name.toLocaleLowerCase('tr-TR'); });
    var su = (snap.specialUnits || []).map(function (u) { return /^Yoğun Bakım [12]$/.test(u) ? 'Yoğun Bakım' : u; })
      .filter(function (u, i, arr) { return arr.indexOf(u) === i && suNames.indexOf(u.toLocaleLowerCase('tr-TR')) < 0; });
    var wp = (snap.workplaceUnits || []).filter(function (u) { return wpNames.indexOf(u.toLocaleLowerCase('tr-TR')) < 0; });
    if (!names.length && !su.length && !wp.length) return compact ? '<div class="nc-empty">Aktarılacak eksik kayıt yok.</div>' : '';
    S._import = { names: names, su: su, wp: wp };
    return '<div class="nc-import"><b><i class="fas fa-file-import"></i> İlk Aktarım</b>' +
      '<p>Bu bilgisayarda kayıtlı listeden Supabase\'e aktarılacak (mevcut kayıtların üzerine yazılmaz, hiçbir şey silinmez):</p>' +
      (names.length ? '<p><b>' + names.length + ' asistan:</b> ' + names.map(esc).join(', ') + '</p>' : '') +
      (su.length ? '<p><b>Özellikli birim:</b> ' + su.map(esc).join(', ') + '</p>' : '') +
      (wp.length ? '<p><b>Görev yeri:</b> ' + wp.map(esc).join(', ') + '</p>' : '') +
      '<button class="btn btn-success" onclick="NobetCloud.runImport()"><i class="fas fa-cloud-upload-alt"></i> Aktar</button></div>';
  }
  async function runImport() {
    var imp = S._import; if (!imp) return;
    var c = C.getClient();
    var maxA = Math.max(0, ...(S.defs.assistants || []).map(function (a) { return a.sort_order; }));
    var maxS = Math.max(0, ...(S.defs.special_units || []).map(function (a) { return a.sort_order; }));
    var maxW = Math.max(0, ...(S.defs.work_places || []).map(function (a) { return a.sort_order; }));
    try {
      if (imp.names.length) { var r1 = await c.from('assistants').insert(imp.names.map(function (n, i) { return { full_name: n, sort_order: maxA + i + 1 }; })); if (r1.error) throw r1.error; }
      if (imp.su.length) { var r2 = await c.from('special_units').insert(imp.su.map(function (n, i) { return { name: n, sort_order: maxS + i + 1 }; })); if (r2.error) throw r2.error; }
      if (imp.wp.length) { var r3 = await c.from('work_places').insert(imp.wp.map(function (n, i) { return { name: n, sort_order: maxW + i + 1 }; })); if (r3.error) throw r3.error; }
      toast('Aktarım tamamlandı', 'ok');
      await fetchDefinitions();
    } catch (e) { alertBox('Aktarım yapılamadı', C.friendlyError(e)); }
  }

  function titleCaseTR(s) {
    return String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR').split(' ').map(function (w) { return w.charAt(0).toLocaleUpperCase('tr-TR') + w.slice(1); }).join(' ');
  }
  async function addAssistant() {
    var inp = $('ncNewAsName'); var name = titleCaseTR(inp.value);
    if (name.length < 2) return;
    var maxA = Math.max(0, ...(S.defs.assistants || []).map(function (a) { return a.sort_order; }));
    var r = await C.getClient().from('assistants').insert({ full_name: name, sort_order: maxA + 1 });
    if (r.error) { alertBox('Eklenemedi', C.friendlyError(r.error)); return; }
    inp.value = ''; toast(name + ' eklendi', 'ok'); await fetchDefinitions();
    setTimeout(function () { var i = $('ncNewAsName'); if (i) i.focus(); }, 30);
    // Cinsiyet isimden belirlenemediyse yöneticiye bırakılır
    if (!genderGuess(name)) {
      var na = (S.defs.assistants || []).filter(function (a) { return a.full_name === name; }).pop();
      if (na) C.dialog({ title: 'Cinsiyet belirlenemedi', message: name + ' için sistem isimden cinsiyet belirleyemedi. Şimdi atamak ister misiniz? (Sonra da listede adın solundaki gri ? simgesinden atayabilirsiniz.)', okText: 'Şimdi ata', cancelText: 'Sonra' })
        .then(function (ok) { if (ok) genderEdit(na.id); });
    }
  }

  function findAs(id) { return (S.defs.assistants || []).find(function (a) { return a.id === id; }); }

  function editAssistant(id) {
    var a = findAs(id); if (!a) return;
    ensureModal('ncEditModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-pen" style="color:var(--primary)"></i> Asistan Bilgileri</h2><span class="close-modal" onclick="NobetCloud.close(\'ncEditModal\')">&times;</span></div>' +
      '<label class="nc-label">Ad Soyad</label><input class="nc-input" id="ncEdName" value="' + esc(a.full_name) + '">' +
      (S.isAdmin
        ? '<label class="nc-label">Kullanıcı adı (giriş için)</label><input class="nc-input" id="ncEdUser" value="' + esc(a.username || '') + '">' +
          '<label class="nc-label">E-posta (isteğe bağlı – şifre sıfırlama için)</label><input class="nc-input" type="email" id="ncEdEmail" value="' + esc(a.contact_email || '') + '">'
        : '<p class="nc-hint"><i class="fas fa-lock"></i> Kullanıcı adı ve e-posta kişisel bilgi olduğundan yalnızca <a href="#" onclick="NobetCloud.close(\'ncEditModal\');NobetCloud.openLogin(function(){NobetCloud.editAssistant(\'' + a.id + '\')});return false;">yönetici girişiyle</a> değiştirilebilir.</p>') +
      '<p class="nc-hint">Ad değişikliği yeni eklemelerde ve "Asistan Seç" ekranında kullanılır; bu dönemin listesine önceden eklenmiş kişinin adı değişmez.</p>' +
      '<div id="ncEdErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncEditModal\')">Vazgeç</button><button class="btn btn-primary" id="ncEdSave">Kaydet</button></div></div>');
    $('ncEdSave').onclick = async function () {
      var c = C.getClient(); $('ncEdErr').textContent = '';
      try {
        var name = titleCaseTR($('ncEdName').value);
        var email = $('ncEdEmail') ? ($('ncEdEmail').value.trim() || null) : (a.contact_email || null);
        var user = $('ncEdUser') ? C.normalizeUsername($('ncEdUser').value) : '';
        if (name !== a.full_name || email !== (a.contact_email || null)) {
          var patch = { full_name: name };
          if (S.isAdmin) patch.contact_email = email;
          var r = await c.from('assistants').update(patch).eq('id', a.id).eq('version', a.version).select('id');
          if (r.error) throw r.error;
          if (!r.data || !r.data.length) throw new Error('Bu kayıt başka bir oturumda değiştirildi. Güncel hâli yüklendi; lütfen tekrar deneyin.');
        }
        if (user && user !== (a.username || '')) await C.callFunction('admin-accounts', { action: 'set_username', assistant_id: a.id, username: user });
        NobetCloud.close('ncEditModal'); toast('Kaydedildi', 'ok');
      } catch (e) { $('ncEdErr').textContent = C.friendlyError(e); }
      await fetchDefinitions();
    };
    show('ncEditModal');
  }

  function setActive(id, active) {
    var a = findAs(id); if (!a) return;
    var go = async function () {
      try {
        if (S.isAdmin) {
          // Yönetici girişliyse hesap da sunucuda yasaklanır/açılır
          await C.callFunction('admin-accounts', { action: 'set_active', assistant_id: id, active: active });
        } else {
          // Girişsiz: kayıt pasife alınır; personelin veri erişimi veritabanı kuralıyla hemen kesilir
          var r = await C.getClient().from('assistants').update({ is_active: active }).eq('id', id).eq('version', a.version).select('id');
          if (r.error) throw r.error;
          if (!r.data || !r.data.length) throw new Error('Bu kayıt başka bir oturumda değiştirildi; güncel hâli yüklendi, tekrar deneyin.');
        }
        toast(a.full_name + (active ? ' aktifleştirildi' : ' pasife alındı'), 'ok');
      } catch (e) { alertBox('İşlem yapılamadı', C.friendlyError(e)); }
      await fetchDefinitions();
    };
    if (active) return go();
    confirmBox('Pasife Al', a.full_name + ' pasife alınacak. Yeni nöbet listelerinde seçilemez ve personel mesaj sistemine girişi hemen engellenir. Eski nöbet listeleri ve mesajları korunur. Devam edilsin mi?', go);
  }

  function deleteAssistant(id) {
    var a = findAs(id); if (!a) return;
    confirmBox('Asistanı Sil', a.full_name + ' kalıcı olarak silinecek (hesabı da kapatılır). Mesajı olan asistanlar geçmişi korumak için silinmez; pasife alınmalıdır. Geçmiş nöbet listeleri etkilenmez. Devam edilsin mi?', async function () {
      try {
        if (S.isAdmin) await C.callFunction('admin-accounts', { action: 'delete_assistant', assistant_id: id });
        else {
          var r = await C.getClient().from('assistants').delete().eq('id', id).select('id');
          if (r.error) {
            if (/foreign key|23503/i.test(r.error.message + r.error.code)) throw new Error('Bu asistanın kayıtlı istek mesajları var. Geçmişi korumak için silmek yerine pasife alın.');
            throw r.error;
          }
          if (!r.data || !r.data.length) throw new Error('Bu asistanın personel hesabı var. Hesabı olan asistanı silmek için yönetici girişi gerekir; isterseniz pasife alın.');
        }
        toast('Silindi', 'ok');
      } catch (e) {
        if (S.isAdmin && /kayıtlı mesajları var/.test(String(e && e.message))) {
          confirmBox('İstek Geçmişiyle Birlikte Sil', a.full_name + ' adlı asistanın gönderdiği istekler var. Asistan, hesabı ve tüm istek geçmişiyle birlikte kalıcı olarak silinecek; bu işlem geri alınamaz. Devam edilsin mi?', async function () {
            try { await C.callFunction('admin-accounts', { action: 'delete_assistant', assistant_id: id, with_messages: true }); toast('Silindi', 'ok'); }
            catch (e2) { alertBox('Silinemedi', C.friendlyError(e2)); }
            await fetchDefinitions();
          });
        } else alertBox('Silinemedi', C.friendlyError(e));
      }
      await fetchDefinitions();
    });
  }

  // ---- Yazdırma: bilgisayarda ayrı pencere; telefon/tablette (iPhone ana ekran uygulamasında geri/kapat düğmesi
  // olmadığından) uygulamanın içinde "Yazdır / PDF" ve "Kapat" düğmeli önizleme. Yazdırırken yalnızca önizleme basılır.
  function scopeCss(css, scope) {
    return css.replace(/@page\{[^}]*\}/g, '').split('}').map(function (rule) {
      var i = rule.indexOf('{'); if (i < 0) return '';
      var sel = rule.slice(0, i).trim().split(',').map(function (x) { x = x.trim(); return /^(html|body)$/.test(x) ? scope : scope + ' ' + x; }).join(',');
      return sel + '{' + rule.slice(i + 1) + '}';
    }).join('');
  }
  // PDF → tek JPG resim (tüm sayfalar alt alta; sayfa sonundaki boşluk kırpılır). WhatsApp vb. resim olarak gösterir.
  function ensurePdfJs() {
    return new Promise(function (resolve, reject) {
      if (window.pdfjsLib) return resolve(window.pdfjsLib);
      var sc = document.createElement('script');
      sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      sc.onload = function () { window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'; resolve(window.pdfjsLib); };
      sc.onerror = function () { reject(new Error('pdf.js yüklenemedi')); };
      document.head.appendChild(sc);
    });
  }
  function cropBottom(c) {
    var w = c.width, h = c.height, d = c.getContext('2d').getImageData(0, 0, w, h).data, last = -1;
    for (var y = h - 1; y >= 0 && last < 0; y--) {
      for (var x = 0; x < w; x += 2) { var i = (y * w + x) * 4; if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) { last = y; break; } }
    }
    var nh = Math.min(h, Math.max(1, last + 50));
    if (nh >= h - 2) return c;
    var o = document.createElement('canvas'); o.width = w; o.height = nh; o.getContext('2d').drawImage(c, 0, 0); return o;
  }
  function pdfToJpegFile(pdfDoc, name) {
    return new Promise(function (resolve, reject) {
      pdfDoc.getBuffer(function (buf) {
        ensurePdfJs().then(function (lib) { return lib.getDocument({ data: new Uint8Array(buf) }).promise; }).then(async function (pdf) {
          var parts = [];
          for (var n = 1; n <= pdf.numPages; n++) {
            var page = await pdf.getPage(n), vp = page.getViewport({ scale: 2 });
            var c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
            var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
            await page.render({ canvasContext: ctx, viewport: vp }).promise;
            parts.push(cropBottom(c));
          }
          var W = Math.max.apply(null, parts.map(function (x) { return x.width; })), H = parts.reduce(function (a, x) { return a + x.height; }, 0);
          var out = document.createElement('canvas'); out.width = W; out.height = H;
          var octx = out.getContext('2d'); octx.fillStyle = '#fff'; octx.fillRect(0, 0, W, H);
          var y = 0; parts.forEach(function (x) { octx.drawImage(x, 0, y); y += x.height; });
          out.toBlob(function (b) { b ? resolve(new File([b], name + '.jpg', { type: 'image/jpeg' })) : reject(new Error('Resim oluşturulamadı')); }, 'image/jpeg', 0.92);
        }).catch(reject);
      });
    });
  }
  function downloadFile(file) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function isTouchDevice() { return !!(window.matchMedia && window.matchMedia('(hover:none) and (pointer:coarse)').matches); }
  // Telefon/tablette dosya, geçici internet adresi (bağlantı) olarak değil, dosyanın kendisi olarak paylaşılır.
  // Paylaşma desteklenmiyorsa (bilgisayar) dosya indirilir.
  function deliverFile(blob, name, type) {
    var file = null; try { file = new File([blob], name, { type: type || blob.type }); } catch (e) { file = null; }
    if (file && isTouchDevice() && navigator.canShare && navigator.canShare({ files: [file] })) {
      var share = function () { return navigator.share({ files: [file] }); }; // yalnızca dosya: başlık/adres eklenmez
      share().catch(function (e) {
        if (e && e.name === 'AbortError') return;
        // Dosya hazırlanırken dokunma süresi dolduysa (iPhone) bir kez daha dokunarak paylaşılır
        C.dialog({ title: 'Dosya hazır', message: name, okText: 'Paylaş', cancelText: 'Vazgeç' })
          .then(function (ok) { if (ok) share().catch(function (e2) { if (!e2 || e2.name !== 'AbortError') toast('Paylaşılamadı', 'warn'); }); });
      });
      return;
    }
    downloadFile(file || new File([blob], name));
  }
  function printDoc(title, css, bodyHtml, opts) {
    var touch = !!(window.matchMedia && window.matchMedia('(hover:none) and (pointer:coarse)').matches);
    if (!touch) {
      var w = window.open('', '_blank', 'noopener=no'); if (!w) return;
      w.document.write('<html><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>@page{size:A4 portrait;margin:10mm}' +
        css.replace(/@page\{[^}]*\}/g, '') + '@media screen{body{padding:12px}}</style></head><body>' + bodyHtml + '</body></html>');
      w.document.close(); w.focus(); w.print();
      return;
    }
    // Telefon/tablet: liste ekrana sığacak kadar küçültülür; "Paylaş" (JPG resim) ve "Kapat" yan yana, listenin altında
    opts = opts || {};
    var old = document.getElementById('ncPrintView'); if (old) old.remove();
    var st = document.getElementById('ncPrintStyle');
    if (!st) { st = document.createElement('style'); st.id = 'ncPrintStyle'; document.head.appendChild(st); }
    st.textContent = '#ncPrintView{position:fixed;top:0;left:0;right:0;bottom:0;z-index:100000;background:#fff;overflow:auto;-webkit-overflow-scrolling:touch;color:#000;box-sizing:border-box;' +
        'padding:calc(env(safe-area-inset-top,0px) + 9mm) 8px calc(env(safe-area-inset-bottom,0px) + 10px)}' +
      '#ncPrintView .pv-doc{-webkit-text-size-adjust:none;text-size-adjust:none}' +
      '#ncPrintView .pv-bar{display:flex;gap:10px;justify-content:center;margin-top:12px}' +
      '#ncPrintView .pv-bar .btn{flex:1 1 0;max-width:220px;width:auto;justify-content:center;padding:11px 12px;font-size:.95rem}' +
      scopeCss(css, '#ncPrintView .pv-doc') +
      '@media print{@page{size:A4 portrait;margin:10mm}html,body{margin:0!important;padding:0!important;background:#fff!important;height:auto!important;overflow:visible!important}' +
      'body>*:not(#ncPrintView){display:none!important}#ncPrintView{position:static;overflow:visible;padding:0}#ncPrintView .pv-bar{display:none!important}#ncPrintView .pv-doc{zoom:1!important}}';
    var v = document.createElement('div'); v.id = 'ncPrintView';
    v.innerHTML = '<div class="pv-doc">' + bodyHtml + '</div><div class="pv-bar">' +
      (opts.pdf ? '<button type="button" class="btn btn-primary" id="ncPvShare" disabled title="Listeyi resim (JPG) olarak paylaşır"><i class="fas fa-spinner fa-spin"></i> Hazırlanıyor…</button>'
                : '<button type="button" class="btn btn-primary" id="ncPvShare"><i class="fas fa-print"></i> Yazdır</button>') +
      '<button type="button" class="btn btn-dark" id="ncPvClose"><i class="fas fa-times"></i> Kapat</button></div>';
    document.body.appendChild(v);
    var doc = v.querySelector('.pv-doc'), bar = v.querySelector('.pv-bar');
    var fit = function () {
      doc.style.zoom = 1;
      var cs = getComputedStyle(v);
      var availH = v.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - bar.offsetHeight - 14;
      var availW = v.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      var sc = Math.min(1, availH / Math.max(1, doc.scrollHeight), availW / Math.max(1, doc.scrollWidth));
      doc.style.zoom = sc > 0.2 ? sc : 0.2;
    };
    fit();
    window.addEventListener('resize', fit);
    var btn = $('ncPvShare'), file = null;
    if (opts.pdf) {
      // Resim önceden hazırlanır: paylaşma menüsü dokunur dokunmaz açılsın (iPhone gecikmeli açılışa izin vermez)
      var ready = function () { btn.disabled = false; btn.innerHTML = '<i class="fas fa-share-square"></i> Paylaş'; };
      var pdfDoc = null; try { pdfDoc = opts.image ? null : opts.pdf(); } catch (e) { pdfDoc = null; }
      var src = opts.image ? opts.image() : pdfDoc ? pdfToJpegFile(pdfDoc, opts.fname || 'liste') : null; // opts.image: hazır resim (Promise<File>)
      if (src) src.then(function (f) { file = f; ready(); }, function (e) { console.warn('Resim hazırlanamadı:', e); ready(); });
      else ready();
    }
    btn.onclick = function () {
      if (!opts.pdf) { window.print(); return; }
      if (!file) { toast('Resim hazırlanamadı; internet bağlantınızı kontrol edip yeniden deneyin.', 'warn'); return; }
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file] }).catch(function (e) { if (!e || e.name !== 'AbortError') toast('Paylaşılamadı: ' + ((e && e.message) || ''), 'warn'); });
      } else downloadFile(file); // paylaşma desteklenmiyorsa resim indirilir
    };
    $('ncPvClose').onclick = function () { window.removeEventListener('resize', fit); v.remove(); };
  }

  function showCodes(rows, title) {
    var ok = rows.filter(function (r) { return r.code; });
    var bad = rows.filter(function (r) { return !r.code; });
    var url = new URL('personel.html', location.href).href;
    var text = ok.map(function (r) { return r.full_name + '\tKullanıcı adı: ' + r.username + '\tKod: ' + r.code + '\tSon geçerlilik: ' + C.fmtDateTime(r.expires_at); }).join('\n');
    ensureModal('ncCodesModal', '<div class="modal-content nc-modal-lg">' +
      '<div class="modal-header"><h2><i class="fas fa-id-card" style="color:var(--primary)"></i> ' + esc(title) + '</h2><span class="close-modal" onclick="NobetCloud.close(\'ncCodesModal\')">&times;</span></div>' +
      '<div class="nc-warn"><i class="fas fa-exclamation-triangle"></i> Kodlar güvenlik nedeniyle <b>yalnızca şimdi</b> gösterilir ve sunucuda okunamaz biçimde saklanır. Her kod tek kullanımlıktır. Kodu kişiye özel iletin (toplu gruplara yazmayın).</div>' +
      '<p>Giriş adresi: <b>' + esc(url) + '</b> → "Kod ile şifre belirleyin"</p>' +
      (ok.length ? '<table class="nc-table"><thead><tr><th>Asistan</th><th>Kullanıcı adı</th><th>Kod</th><th>Son geçerlilik</th></tr></thead><tbody>' +
        ok.map(function (r) { return '<tr><td>' + esc(r.full_name) + '</td><td><code>' + esc(r.username) + '</code></td><td><code class="nc-code">' + esc(r.code) + '</code></td><td>' + esc(C.fmtDateTime(r.expires_at)) + '</td></tr>'; }).join('') + '</tbody></table>' : '') +
      (bad.length ? '<p class="nc-muted">Atlananlar: ' + bad.map(function (r) { return esc(r.full_name) + ' (' + esc(r.error) + ')'; }).join(', ') + '</p>' : '') +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" id="ncCodesCopy"><i class="fas fa-copy"></i> Kopyala</button><button class="btn btn-ghost nc-ghost" id="ncCodesPrint"><i class="fas fa-print"></i> Yazdır</button><button class="btn btn-ghost nc-ghost" id="ncCodesShare" title="Kod listesinin tamamını tek resim (PNG) olarak paylaşır"><i class="fas fa-share-square"></i> Paylaş (Resim)</button><button class="btn btn-primary" onclick="NobetCloud.close(\'ncCodesModal\')">Kapat</button></div></div>');
    var sh = $('ncCodesShare'); if (sh) { sh.style.display = ok.length ? '' : 'none'; sh.onclick = function () { shareCodesPng(ok, title, url); }; }
    $('ncCodesCopy').onclick = function () { navigator.clipboard.writeText('Giriş adresi: ' + url + '\n' + text).then(function () { toast('Kopyalandı', 'ok'); }); };
    $('ncCodesPrint').onclick = function () {
      // Sade liste: kişi başına tek satır, A4'e ~40 kişi (satır yüksekliği ~6 mm)
      var css = '@page{size:A4 portrait;margin:10mm}' +
        'body{font-family:Arial,Helvetica,sans-serif;margin:0;color:#000}' +
        'h1{font-size:12pt;margin:0 0 1mm}p{font-size:8.5pt;margin:0 0 3mm;color:#333}' +
        // Sabit sütun genişlikleri: uzun ad sayfa dışına taşımaz, kesilip "…" ile biter; kenarlık için 1 mm pay bırakılır
        'table{width:calc(100% - 1mm);table-layout:fixed;border-collapse:collapse;font-size:9.5pt}' +
        'thead{display:table-header-group}tr{page-break-inside:avoid;height:6mm}' +
        'th,td{border:0.3mm solid #999;padding:0 1.5mm;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}' +
        'th{background:#eee;font-size:8.5pt}td.n{text-align:right;color:#666}' +
        'td.c{font-family:Consolas,monospace;font-size:11pt;font-weight:bold;letter-spacing:1px}' +
        'td.u{font-family:Consolas,monospace}';
      printDoc(title, css,
        '<h1>' + esc(title) + '</h1><p>Giriş adresi: ' + esc(url) + ' → "Kod ile şifre belirleyin" · Her kod tek kullanımlıktır.</p>' +
        '<table><colgroup><col style="width:7%"><col style="width:40%"><col style="width:20%"><col style="width:11%"><col style="width:22%"></colgroup><thead><tr><th>#</th><th>Ad Soyad</th><th>Kullanıcı adı</th><th>Kod</th><th>Son geçerlilik</th></tr></thead><tbody>' +
        ok.map(function (r, i) {
          return '<tr><td class="n">' + (i + 1) + '</td><td>' + esc(r.full_name) + '</td><td class="u">' + esc(r.username) + '</td><td class="c">' + esc(r.code) + '</td><td>' + esc(C.fmtDateTime(r.expires_at)) + '</td></tr>';
        }).join('') + '</tbody></table>');
    };
    show('ncCodesModal');
  }

  // Kod listesinin tamamı tek PNG resim olarak çizilir (kütüphane gerekmez) ve paylaşılır;
  // telefonda paylaşma menüsü açılır, bilgisayarda resim indirilir. Resim yalnızca bu cihazda üretilir, sunucuya gönderilmez.
  function codesPngBlob(rows, title, url) {
    var W = 1000, PAD = 24, RH = 40, HEAD = 128, TH = 36, FOOT = 34;
    var cols = [['#', 44], ['Ad Soyad', 356], ['Kullanıcı adı', 214], ['Kod', 130], ['Son geçerlilik', 208]];
    var H = HEAD + TH + rows.length * RH + FOOT;
    var sc = Math.max(1, Math.min(2, Math.sqrt(15000000 / (W * H)))); // telefonların resim boyutu sınırını aşmaz
    var c = document.createElement('canvas'); c.width = Math.round(W * sc); c.height = Math.round(H * sc);
    var x = c.getContext('2d'); x.scale(sc, sc);
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    var fit = function (t, w) { t = String(t == null ? '' : t); if (x.measureText(t).width <= w) return t; while (t.length > 1 && x.measureText(t + '…').width > w) t = t.slice(0, -1); return t + '…'; };
    x.fillStyle = '#0f172a'; x.font = 'bold 26px Arial, Helvetica, sans-serif'; x.textBaseline = 'middle';
    x.fillText(fit(title, W - 2 * PAD), PAD, 36);
    x.fillStyle = '#334155'; x.font = '16px Arial, Helvetica, sans-serif';
    x.fillText(fit('Giriş adresi: ' + url, W - 2 * PAD), PAD, 72);
    x.fillText('Sayfada "Kod ile şifre belirleyin" düğmesine dokunun. Her kod tek kullanımlıktır.', PAD, 98);
    var y = HEAD, cx;
    x.fillStyle = '#e2e8f0'; x.fillRect(PAD, y, W - 2 * PAD, TH);
    x.fillStyle = '#0f172a'; x.font = 'bold 15px Arial, Helvetica, sans-serif'; cx = PAD;
    cols.forEach(function (col) { x.fillText(col[0], cx + 8, y + TH / 2); cx += col[1]; });
    y += TH;
    rows.forEach(function (r, i) {
      if (i % 2) { x.fillStyle = '#f8fafc'; x.fillRect(PAD, y, W - 2 * PAD, RH); }
      var vals = [String(i + 1), r.full_name, r.username, r.code, C.fmtDateTime(r.expires_at)];
      cx = PAD;
      vals.forEach(function (v, k) {
        x.fillStyle = k === 0 ? '#64748b' : '#0f172a';
        x.font = k === 3 ? 'bold 21px Consolas, "Courier New", monospace' : k === 2 ? '16px Consolas, "Courier New", monospace' : '16px Arial, Helvetica, sans-serif';
        x.fillText(fit(v, cols[k][1] - 16), cx + 8, y + RH / 2);
        cx += cols[k][1];
      });
      y += RH;
    });
    x.strokeStyle = '#cbd5e1'; x.lineWidth = 1;
    x.strokeRect(PAD + 0.5, HEAD + 0.5, W - 2 * PAD - 1, TH + rows.length * RH - 1);
    cx = PAD; cols.slice(0, -1).forEach(function (col) { cx += col[1]; x.beginPath(); x.moveTo(cx + 0.5, HEAD); x.lineTo(cx + 0.5, HEAD + TH + rows.length * RH); x.stroke(); });
    x.fillStyle = '#64748b'; x.font = '13px Arial, Helvetica, sans-serif';
    x.fillText('Kodu yalnızca ilgili kişiye iletin; toplu gruplara göndermeyin.', PAD, H - FOOT / 2);
    return new Promise(function (res) { c.toBlob(function (b) { res(b); }, 'image/png'); });
  }
  function shareCodesPng(rows, title, url) {
    if (!rows || !rows.length) return;
    var name = (rows.length === 1 ? 'sifre-kodu-' + String(rows[0].username || 'kod').replace(/[^a-z0-9._-]/gi, '') : 'sifre-kodlari') + '.png';
    codesPngBlob(rows, title, url).then(function (blob) {
      if (!blob) { toast('Resim hazırlanamadı', 'warn'); return; }
      deliverFile(blob, name, 'image/png');
    }, function () { toast('Resim hazırlanamadı', 'warn'); });
  }

  async function bulkActivation() {
    if (!S.isAdmin) return openLogin(function () { openAdminPanel('assistants'); bulkActivation(); });
    var ids =(S.defs.assistants || []).filter(function (a) { return a.is_active && a.account_status !== 'active'; }).map(function (a) { return a.id; });
    if (!ids.length) return;
    confirmBox('Aktivasyon Kodu Üret', ids.length + ' asistan için kullanıcı adı ve 72 saat geçerli tek kullanımlık aktivasyon kodu üretilecek. Önceden üretilmiş ve kullanılmamış kodlar geçersiz olur. Devam edilsin mi?', async function () {
      try { var r = await C.callFunction('admin-accounts', { action: 'issue_activation', assistant_ids: ids }); showCodes(r.results || [], 'Aktivasyon Kodları'); }
      catch (e) { alertBox('Kod üretilemedi', C.friendlyError(e)); }
      fetchDefinitions();
    });
  }

  function activeAssistants() { return (S.defs.assistants || []).filter(function (a) { return a.is_active; }).sort(byOrder); }
  function openCodeGen() {
    S.genSel = {}; S.genQ = '';
    ensureModal('ncGenModal', '<div class="modal-content nc-modal-sm" style="max-width:560px">' +
      '<div class="modal-header"><h2><i class="fas fa-id-card" style="color:var(--primary)"></i> Asistanlara Kod Üret</h2><span class="close-modal" onclick="NobetCloud.close(\'ncGenModal\')">&times;</span></div>' +
      '<input class="nc-input" id="ncGenSearch" placeholder="Ad veya kullanıcı adı yazarak arayın…" oninput="NobetCloud.genFilter(this.value)">' +
      '<div class="nc-toolbar" style="margin:8px 0"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.genAll(true)"><i class="fas fa-check-double"></i> Tümünü seç</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.genAll(false)"><i class="fas fa-times"></i> Seçimi temizle</button></div>' +
      '<div id="ncGenList" class="nc-genlist"></div>' +
      '<p class="nc-hint">Hesabı aktif olana 24 saat geçerli şifre sıfırlama kodu, hesabı olmayana 72 saat geçerli aktivasyon kodu üretilir. Önceki kullanılmamış kodlar geçersiz olur.</p>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncGenModal\')">Vazgeç</button><button class="btn btn-primary" id="ncGenGo" onclick="NobetCloud.genGo()"></button></div></div>');
    renderGenList(); show('ncGenModal');
    setTimeout(function () { var x = $('ncGenSearch'); if (x) x.focus(); }, 50);
  }
  function genVisible() {
    var q = lc(S.genQ || '');
    return activeAssistants().filter(function (a) { return !q || lc(a.full_name).indexOf(q) >= 0 || String(a.username || '').indexOf(q) >= 0; });
  }
  function renderGenList() {
    var vis = genVisible();
    $('ncGenList').innerHTML = vis.length ? vis.map(function (a) {
      return '<label class="nc-genitem"><input type="checkbox" ' + (S.genSel[a.id] ? 'checked' : '') + ' onchange="NobetCloud.genPick(\'' + a.id + '\',this.checked)">' +
        '<span class="nc-name">' + esc(a.full_name) + (a.username ? '<small>@' + esc(a.username) + '</small>' : '') + '</span>' + accountBadge(a) + '</label>';
    }).join('') : '<div class="nc-empty">Eşleşen asistan yok.</div>';
    var n = Object.keys(S.genSel).filter(function (k) { return S.genSel[k]; }).length;
    var go = $('ncGenGo'); go.innerHTML = '<i class="fas fa-key"></i> Seçilenlere kod üret (' + n + ')'; go.disabled = !n;
  }
  function genGo() {
    var list = activeAssistants().filter(function (a) { return S.genSel[a.id]; });
    if (!list.length) return;
    NobetCloud.close('ncGenModal');
    genCodes(list, list.length === 1 ? 'Kod Üret' : 'Seçilenlere Kod Üret');
  }
  // Tüm aktif personel: hesabı olmayana aktivasyon kodu, hesabı olana şifre sıfırlama kodu
  function allCodes() {
    if (!S.isAdmin) return openLogin(function () { openAdminPanel('assistants'); allCodes(); });
    genCodes(activeAssistants(), 'Tüm Personele Kod Üret');
  }
  function genCodes(act, title) {
    var noAcc = act.filter(function (a) { return a.account_status !== 'active'; });
    var withAcc = act.filter(function (a) { return a.account_status === 'active'; });
    if (!act.length) return;
    confirmBox(title, act.length + ' asistan için kod üretilecek: ' +
      noAcc.length + ' kişiye 72 saat geçerli aktivasyon kodu, ' + withAcc.length + ' kişiye 24 saat geçerli şifre sıfırlama kodu. ' +
      'Önceki kullanılmamış kodlar geçersiz olur. Hesabı olanların mevcut şifresi, yeni şifre belirleyene kadar çalışmaya devam eder. Devam edilsin mi?', async function () {
      var results = [];
      try {
        if (noAcc.length) {
          var r = await C.callFunction('admin-accounts', { action: 'issue_activation', assistant_ids: noAcc.map(function (a) { return a.id; }) });
          results = results.concat(r.results || []);
        }
        for (var i = 0; i < withAcc.length; i++) {
          try { results.push(await C.callFunction('admin-accounts', { action: 'issue_reset', assistant_id: withAcc[i].id })); }
          catch (e) { results.push({ assistant_id: withAcc[i].id, full_name: withAcc[i].full_name, error: C.friendlyError(e) }); }
        }
        var order = {}; act.forEach(function (a, k) { order[a.id] = k; });
        results.sort(function (x, y) { return (order[x.assistant_id] || 0) - (order[y.assistant_id] || 0); });
        showCodes(results, 'Personel Kodları');
      } catch (e) { alertBox('Kod üretilemedi', C.friendlyError(e)); }
      fetchDefinitions();
    });
  }

  // ---- Asistanlar sekmesindeki hızlı dönem aç/kapat düğmesi
  function periodQuickHtml() {
    if (!S.quickPeriods) { loadPeriodState(); return '<span class="nc-muted"><i class="fas fa-spinner fa-spin"></i></span>'; }
    var open = S.quickPeriods.find(function (p) { return p.is_open; });
    if (open) return '<button class="btn btn-warning" onclick="NobetCloud.quickPeriod()" title="Personel bu döneme mesaj yazabiliyor"><i class="fas fa-lock"></i> Dönemi Kapat: ' + esc(open.title) + '</button>';
    return '<button class="btn btn-success" onclick="NobetCloud.quickPeriod()" title="Personelin mesaj yazabileceği yeni nöbet dönemini açar"><i class="fas fa-lock-open"></i> Nöbet Dönemi Aç</button>';
  }
  async function loadPeriodState() {
    if (S._periodLoading) return;
    S._periodLoading = true;
    try {
      var r = await C.getClient().from('request_periods').select('*').order('start_date', { ascending: false }).limit(10);
      S.quickPeriods = r.error ? [] : (r.data || []);
    } finally { S._periodLoading = false; }
    var el = $('ncPeriodQuick'); if (el) el.innerHTML = periodQuickHtml();
  }
  function quickPeriod() {
    var open = (S.quickPeriods || []).find(function (p) { return p.is_open; });
    var after = function () { S.quickPeriods = null; loadPeriodState(); };
    if (!open) return periodForm(null, after);
    confirmBox('Dönemi Kapat', '"' + open.title + '" kapatılacak. Personel bu döneme mesaj yazamaz ve mevcut mesajını düzenleyemez. Mesajlar silinmez; dönemi "Asistan İstek Mesajları" penceresinden tekrar açabilirsiniz.', async function () {
      var r = await C.getClient().from('request_periods').update({ is_open: false }).eq('id', open.id).eq('version', open.version).select();
      if (r.error) alertBox('İşlem yapılamadı', C.friendlyError(r.error));
      else if (!r.data || !r.data.length) alertBox('Çakışma', 'Dönem başka bir oturumda değiştirildi; güncel hâli yüklendi.');
      else toast('Dönem kapatıldı', 'ok');
      after();
    });
  }

  function codeFor(id) {
    if (!S.isAdmin) return openLogin(function () { openAdminPanel('assistants'); codeFor(id); });
    var a = findAs(id); if (!a) return;
    var isActiveAcc = a.account_status === 'active';
    confirmBox(isActiveAcc ? 'Şifre Sıfırlama' : 'Aktivasyon Kodu',
      a.full_name + (isActiveAcc ? ' için 24 saat geçerli tek kullanımlık şifre sıfırlama kodu üretilecek. Mevcut şifresi kişi yeni şifre belirleyene kadar çalışmaya devam eder.' : ' için 72 saat geçerli aktivasyon kodu üretilecek.') + ' Devam edilsin mi?',
      async function () {
        try {
          var r = isActiveAcc ? await C.callFunction('admin-accounts', { action: 'issue_reset', assistant_id: id })
                              : (await C.callFunction('admin-accounts', { action: 'issue_activation', assistant_ids: [id] })).results[0];
          showCodes([r], isActiveAcc ? 'Şifre Sıfırlama Kodu' : 'Aktivasyon Kodu');
        } catch (e) { alertBox('Kod üretilemedi', C.friendlyError(e)); }
        fetchDefinitions();
      });
  }

  // ---- Birimler (özellikli birim / görev yeri)
  function unitLabel(table) { return table === 'special_units' ? 'özellikli birim' : 'görev yeri'; }
  function renderUnits(table) {
    var list = (S.defs[table] || []).slice().sort(byOrder);
    var act = list.filter(function (u) { return u.is_active; }), pas = list.filter(function (u) { return !u.is_active; });
    var h = '<div class="nc-toolbar"><input class="nc-input" id="ncNewUnit" placeholder="Yeni ' + unitLabel(table) + ' adı" onkeydown="if(event.key===\'Enter\')NobetCloud.addUnit(\'' + table + '\')">' +
      '<button class="btn btn-success" onclick="NobetCloud.addUnit(\'' + table + '\')"><i class="fas fa-plus"></i> Ekle</button></div>';
    if (table === 'special_units') h += '<p class="nc-hint"><i class="fas fa-info-circle"></i> Yeni birim Joker algoritmasına otomatik dahil olur (öncelik sırasında en sona eklenir; "Joker Öncelik Sıralaması" sekmesinden değiştirebilirsiniz). Eklenen, adı değiştirilen, pasife alınan veya silinen birim <b>Görev Yerleri</b>ne de otomatik yansır; birimin sorumlu asistanı orada otomatik görünür. <i class="fas fa-lock"></i> işaretli birimlerin algoritmada özel kuralı olduğu için adı değiştirilemez.</p>';
    else h += '<p class="nc-hint"><i class="fas fa-info-circle"></i> Görev yerleri "Çalışma Yerleri" adımında kullanılır. <i class="fas fa-link"></i> işaretliler Özellikli Birimlerden gelir; adı ve silinmesi oradan yönetilir. <i class="fas fa-lock"></i> işaretlilerin özel kuralı olduğu için adı değiştirilemez.</p>';
    h += '<h3 class="nc-h3">Aktif <span class="nc-count">' + act.length + '</span></h3><div class="nc-list" data-dnd="' + table + '">' +
      act.map(function (u, i) { return unitRow(table, u, i, act.length); }).join('') + '</div>';
    h += '<h3 class="nc-h3">Pasif <span class="nc-count">' + pas.length + '</span></h3>' +
      (pas.length ? '<div class="nc-list">' + pas.map(function (u) { return unitRow(table, u, -1, 0); }).join('') + '</div>' : '<div class="nc-empty">Pasif kayıt yok.</div>');
    return h;
  }
  function unitRow(table, u, i, n) {
    var act = u.is_active, linked = table === 'work_places' && isMirroredWork(u), sys = !!u.system_key || linked;
    return '<div class="nc-item' + (act ? '' : ' inactive') + '" ' + (act ? 'draggable="true" data-id="' + u.id + '"' : '') + '>' +
      (act ? '<span class="nc-handle"><i class="fas fa-grip-vertical"></i></span><span class="nc-arrows"><button ' + (i === 0 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'' + table + '\',\'' + u.id + '\',-1)"><i class="fas fa-chevron-up"></i></button>' +
        '<button ' + (i === n - 1 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'' + table + '\',\'' + u.id + '\',1)"><i class="fas fa-chevron-down"></i></button></span>' : '') +
      '<span class="nc-name">' + esc(u.name) + (linked && !u.system_key ? ' <i class="fas fa-link nc-lock" title="Özellikli Birimlerden gelir; adı ve silinmesi Özellikli Birimler sekmesinden yönetilir"></i>' : sys ? ' <i class="fas fa-lock nc-lock" title="Algoritmada özel kuralı olan birim; adı değiştirilemez ve silinemez"></i>' : '') + '</span>' +
      (act ? '' : '<span class="nc-badge gray">Pasif</span>') +
      (table === 'special_units' && act && u.system_key !== YB_KEY ? unitMultiBtn(u) : '') +
      '<span class="nc-actions">' +
      (sys ? '' : '<button title="Adını değiştir" onclick="NobetCloud.renameUnit(\'' + table + '\',\'' + u.id + '\')"><i class="fas fa-pen"></i></button>') +
      (act ? '<button title="Pasife al" class="warn" onclick="NobetCloud.toggleUnit(\'' + table + '\',\'' + u.id + '\',false)"><i class="fas fa-eye-slash"></i></button>'
           : '<button title="Aktifleştir" class="ok" onclick="NobetCloud.toggleUnit(\'' + table + '\',\'' + u.id + '\',true)"><i class="fas fa-eye"></i></button>') +
      (sys ? '' : '<button title="Sil" class="danger" onclick="NobetCloud.deleteUnit(\'' + table + '\',\'' + u.id + '\')"><i class="fas fa-trash"></i></button>') +
      '</span></div>';
  }
  // ---- "İki kişi yazılabilsin" (app_settings 'unit_options' = { multi: [özellikli birim kimliği...] })
  // Açıksa 3. Çalışma Yerleri'nde bu birime ikinci sorumlu eklenebilir (zorunlu değil). Joker yalnızca sorumluların hepsi yoksa gerekir.
  function unitMulti(id) { var o = S.defs && S.defs.unit_options; return !!(o && Array.isArray(o.multi) && o.multi.indexOf(id) >= 0); }
  function unitMultiBtn(u) {
    var on = unitMulti(u.id);
    return '<button type="button" class="nc-multi' + (on ? ' on' : '') + '" data-id="' + esc(u.id) + '" onclick="NobetCloud.toggleUnitMulti(this.getAttribute(\'data-id\'))" title="' +
      (on ? 'Açık: bu birime 3. Çalışma Yerleri\'nde bir ya da iki sorumlu yazılabilir. Kapatmak için tıklayın.' : 'Kapalı: bu birime tek sorumlu yazılır. İki kişi yazılabilsin diye açmak için tıklayın.') +
      '"><i class="fas ' + (on ? 'fa-user-friends' : 'fa-user') + '"></i> İki kişi yazılabilsin' + (on ? ' <b>Açık</b>' : '') + '</button>';
  }
  async function toggleUnitMulti(id) {
    var u = findUnit('special_units', id); if (!u) return;
    var row = S.defs.unit_options_row, cur = (S.defs.unit_options && Array.isArray(S.defs.unit_options.multi)) ? S.defs.unit_options.multi.slice() : [];
    var on = cur.indexOf(id) < 0;
    var go = async function () {
      var multi = on ? cur.concat([id]) : cur.filter(function (x) { return x !== id; });
      var value = Object.assign({}, S.defs.unit_options || {}, { multi: multi });
      var c = C.getClient();
      var r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'unit_options').eq('version', row.version).select()
                  : await c.from('app_settings').insert({ key: 'unit_options', value: value }).select();
      if (r.error || !r.data || !r.data.length) { alertBox('Kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Ayar başka bir oturumda değişti; güncel hâli yüklendi, tekrar deneyin.'); return fetchDefinitions(); }
      toast(u.name + ': iki kişi yazılabilsin ' + (on ? 'açıldı' : 'kapatıldı'), 'ok');
      await fetchDefinitions();
    };
    if (on) return go();
    C.dialog({ title: 'İki kişi seçeneği kapatılsın mı?', message: u.name + ' için ikinci sorumlu yazılamayacak. 3. Çalışma Yerleri\'nde yazılmış ikinci sorumlu varsa listelerde ve Joker hesabında dikkate alınmaz (kayıt silinmez; seçeneği tekrar açınca geri gelir).', okText: 'Kapat', cancelText: 'Vazgeç' })
      .then(function (ok) { if (ok) go(); });
  }
  function findUnit(table, id) { return (S.defs[table] || []).find(function (u) { return u.id === id; }); }
  function unitNameClean(s) { return String(s || '').trim().replace(/\s+/g, ' ').slice(0, 60); }

  async function addUnit(table) {
    var name = unitNameClean($('ncNewUnit').value); if (!name) return;
    var c = C.getClient();
    var maxO = Math.max(0, ...(S.defs[table] || []).map(function (u) { return u.sort_order; }));
    var r = await c.from(table).insert({ name: name, sort_order: maxO + 1 });
    if (r.error) { alertBox('Eklenemedi', C.friendlyError(r.error)); return; }
    if (table === 'special_units') await mirrorWork('add', name);
    toast(name + ' eklendi', 'ok'); await fetchDefinitions();
  }
  async function updateUnit(table, u, patch) {
    var r = await C.getClient().from(table).update(patch).eq('id', u.id).eq('version', u.version).select();
    if (r.error) throw r.error;
    if (!r.data || !r.data.length) throw new Error('Bu kayıt başka bir oturumda değiştirildi. Güncel hâli yüklendi; lütfen tekrar deneyin.');
  }
  function renameUnit(table, id) {
    var u = findUnit(table, id); if (!u) return;
    C.dialog({ title: 'Adı Değiştir', message: '"' + u.name + '" için yeni adı yazın. Değişiklik uygulamadaki tüm ekranlara ve sorumlu atamalarına taşınır.', input: true, value: u.name, maxLength: 60, okText: 'Kaydet' }).then(function (nn) {
    if (nn == null) return;
    nn = unitNameClean(nn); if (!nn || nn === u.name) return;
    var oldName = u.name;
    updateUnit(table, u, { name: nn }).then(function () { return table === 'special_units' ? mirrorWork('rename', oldName, nn) : null; }).then(function () { toast('Ad değiştirildi', 'ok'); }).catch(function (e) { alertBox('Değiştirilemedi', C.friendlyError(e)); }).then(fetchDefinitions);
    });
  }
  function toggleUnit(table, id, active) {
    var u = findUnit(table, id); if (!u) return;
    var go = function () { updateUnit(table, u, { is_active: active }).then(function () { return table === 'special_units' ? mirrorWork('active', u.name, active) : null; }).then(function () { toast(u.name + (active ? ' aktifleştirildi' : ' pasife alındı'), 'ok'); }).catch(function (e) { alertBox('İşlem yapılamadı', C.friendlyError(e)); }).then(fetchDefinitions); };
    if (active) return go();
    confirmBox('Pasife Al', u.name + ' pasife alınacak. Yeni listelerde ve seçim ekranlarında görünmez; geçmiş nöbet listeleri değişmez. Devam edilsin mi?', go);
  }
  function deleteUnit(table, id) {
    var u = findUnit(table, id); if (!u) return;
    var also = table === 'special_units' && mirrorsToWork(u.name) && workByName(u.name) ? ' Görev Yerlerindeki aynı adlı birim de silinir.' : '';
    confirmBox('Sil', u.name + ' kalıcı olarak silinecek.' + also + ' Geçmiş nöbet listeleri değişmez. Yalnızca gizlemek istiyorsanız "Pasife al" kullanın. Devam edilsin mi?', async function () {
      var r = await C.getClient().from(table).delete().eq('id', id);
      if (r.error) alertBox('Silinemedi', C.friendlyError(r.error));
      else { if (table === 'special_units') await mirrorWork('delete', u.name); toast('Silindi', 'ok'); }
      fetchDefinitions();
    });
  }

  // ---- sıralama (sürükle-bırak + oklar)
  async function saveOrder(table, ids) {
    var r = await C.getClient().rpc('admin_reorder', { p_table: table, p_ids: ids });
    if (r.error) alertBox('Sıralama kaydedilemedi', C.friendlyError(r.error));
    await fetchDefinitions();
    return !r.error;
  }
  // 3. Çalışma Yerleri'nde sürükle-bırak ile değişen görev yeri sırası Admin Paneli'ne (work_places) yazılır
  function wpSaveOrder(names) {
    if (!S.isAdmin) { toast('Sıra bu cihazda değişti; kalıcı olması için yönetici girişi gerekiyor', 'warn'); return openLogin(function () { wpSaveOrder(names); }); }
    var all = (S.defs && S.defs.work_places) || [], act = all.filter(function (x) { return x.is_active; }).sort(byOrder), ids = [];
    (names || []).forEach(function (n) { var u = act.filter(function (x) { return lc(x.name) === lc(n); })[0]; if (u && ids.indexOf(u.id) < 0) ids.push(u.id); });
    act.forEach(function (x) { if (ids.indexOf(x.id) < 0) ids.push(x.id); });
    if (!ids.length) return;
    var cur = act.map(function (x) { return x.id; });
    if (cur.join() === ids.join()) return;
    var rest = all.filter(function (x) { return !x.is_active; }).sort(byOrder).map(function (x) { return x.id; });
    saveOrder('work_places', ids.concat(rest)).then(function (ok) { if (ok) toast('Görev yeri sırası kaydedildi', 'ok'); });
  }
  function activeIds(table) {
    return (S.defs[table] || []).filter(function (x) { return x.is_active; }).sort(byOrder).map(function (x) { return x.id; });
  }
  function move(table, id, dir) {
    if (table === 'joker') return moveJoker(id, dir);
    var ids = activeIds(table), i = ids.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    ids.splice(j, 0, ids.splice(i, 1)[0]);
    // Pasif kayıtlar en sona
    var rest = (S.defs[table] || []).filter(function (x) { return !x.is_active; }).sort(byOrder).map(function (x) { return x.id; });
    saveOrder(table, ids.concat(rest));
  }
  function bindDnD() {
    document.querySelectorAll('#ncPanelBody [data-dnd]').forEach(function (list) {
      var table = list.getAttribute('data-dnd'), dragEl = null;
      list.querySelectorAll('.nc-item[draggable="true"]').forEach(function (it) {
        it.addEventListener('dragstart', function (e) { dragEl = it; it.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', it.dataset.id); } catch (x) {} });
        it.addEventListener('dragend', function () { it.classList.remove('dragging'); list.querySelectorAll('.drop-target').forEach(function (x) { x.classList.remove('drop-target'); }); });
        it.addEventListener('dragover', function (e) { e.preventDefault(); if (it !== dragEl) it.classList.add('drop-target'); });
        it.addEventListener('dragleave', function () { it.classList.remove('drop-target'); });
        it.addEventListener('drop', function (e) {
          e.preventDefault(); it.classList.remove('drop-target');
          if (!dragEl || dragEl === it) return;
          var items = Array.prototype.slice.call(list.querySelectorAll('.nc-item[draggable="true"]'));
          var from = items.indexOf(dragEl), to = items.indexOf(it);
          var ids = items.map(function (x) { return x.dataset.id; });
          ids.splice(to, 0, ids.splice(from, 1)[0]);
          if (table === 'joker') { S.jokerDraft = ids; S.jokerDirty = true; renderPanel(); return; }
          if (table === 'seniority') { writeSeniority(ids, seniorityState().ties); return; }
          var rest = (S.defs[table] || []).filter(function (x) { return !x.is_active; }).sort(byOrder).map(function (x) { return x.id; });
          saveOrder(table, ids.concat(rest));
        });
      });
    });
  }

  // ---- Kıdem sırası (Takvimden Aktar'da "Kıdemli isteği önceliklidir" için)
  // Supabase app_settings 'seniority' = { order: [ad...], ties: [ad...] } — ties: "üstündekiyle eşit kıdem" işaretli kişiler.
  // Liste tüm aktif asistanlardan oluşur; sırada olmayan yeni kişiler en sona (en çömez) eklenir.
  /* global docs, activePlaces */
  function dutyPeople() {
    var appDocs = (typeof docs !== 'undefined' && Array.isArray(docs)) ? docs : [];
    var places = (typeof activePlaces !== 'undefined' && Array.isArray(activePlaces)) ? activePlaces : [];
    return appDocs.filter(function (d) { return d && d.name && (d.allowed || []).some(function (p) { return places.indexOf(p) >= 0; }); })
      .map(function (d) { return { name: d.name, places: (d.allowed || []).filter(function (p) { return places.indexOf(p) >= 0; }) }; });
  }
  function seniorityState() {
    var st = (S.defs && S.defs.seniority) || {};
    // Kıdem tüm aktif asistanları kapsar (Admin Paneli listesi); nöbet yerleri varsa ipucu olarak eklenir
    var duty = {}; dutyPeople().forEach(function (p) { duty[lc(p.name)] = p.places; });
    var people = ((S.defs && S.defs.assistants) || []).filter(function (a) { return a.is_active; }).sort(byOrder)
      .map(function (a) { return { name: a.full_name, places: duty[lc(a.full_name)] || [] }; });
    if (!people.length) people = dutyPeople();
    var byLc = {};
    people.forEach(function (p) { byLc[lc(p.name)] = p; });
    var order = [];
    (Array.isArray(st.order) ? st.order : []).forEach(function (n) { var p = byLc[lc(n)]; if (p && order.indexOf(p.name) < 0) order.push(p.name); });
    var added = people.filter(function (p) { return order.indexOf(p.name) < 0; }).map(function (p) { return p.name; });
    order = order.concat(added);
    var ties = {}; (Array.isArray(st.ties) ? st.ties : []).forEach(function (n) { ties[lc(n)] = true; });
    var level = {}, lv = 0;
    order.forEach(function (n, i) { if (!(i > 0 && ties[lc(n)])) lv++; level[lc(n)] = lv; });
    return { order: order, ties: ties, level: level, people: byLc, added: added, saved: !!(S.defs && S.defs.seniority_row) };
  }
  async function writeSeniority(order, ties) {
    var c = C.getClient(), row = S.defs.seniority_row;
    var value = { order: order, ties: order.filter(function (n, i) { return i > 0 && ties[lc(n)]; }) };
    var r = row ? await c.from('app_settings').update({ value: value }).eq('key', 'seniority').eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: 'seniority', value: value }).select();
    if (r.error || !r.data || !r.data.length) {
      alertBox('Kıdem sırası kaydedilemedi', r.error ? C.friendlyError(r.error) : 'Kıdem sırası başka bir oturumda değiştirildi; güncel hâli yüklendi, lütfen tekrar deneyin.');
      await fetchDefinitions(); return false;
    }
    S.defs.seniority = value; S.defs.seniority_row = r.data[0];
    pulse(); if (isPanelOpen()) renderPanel();
    senRefresh();
    return true;
  }
  // Program (index.html) için kıdem basamağı: Servis asistanlarının yazılış sırası buna göre (eş kıdem = aynı basamak).
  // Son bilinen hâli bu cihazda saklanır; yönetici girişi yokken de aynı sıra kullanılır.
  var SEN_CACHE = 'nobetSeniorityLevels_v1', senLevels = null;
  function senRefresh() {
    if (!S.defs || !(S.defs.assistants || []).length) return;
    var lv = {};
    try { var st = seniorityState(); Object.keys(st.level).forEach(function (k) { lv[k] = st.level[k]; }); } catch (e) { return; }
    var js = JSON.stringify(lv), old = JSON.stringify(senLevels || {});
    senLevels = lv;
    try { localStorage.setItem(SEN_CACHE, js); } catch (e) {}
    if (js !== old) { try { if (typeof window.renderWorkplaceGrid === 'function') window.renderWorkplaceGrid(); } catch (e) {} }
  }
  window.__nobetSeniorityLevel = function (name) {
    if (!senLevels) { try { senLevels = JSON.parse(localStorage.getItem(SEN_CACHE) || 'null'); } catch (e) { senLevels = null; } }
    var v = senLevels ? senLevels[lc(name)] : null;
    return typeof v === 'number' ? v : null;
  };
  function seniorityMove(name, dir) {
    var st = seniorityState(), i = st.order.indexOf(name), j = i + dir;
    if (i < 0 || j < 0 || j >= st.order.length) return;
    st.order.splice(j, 0, st.order.splice(i, 1)[0]);
    writeSeniority(st.order, st.ties);
  }
  function seniorityTie(name) {
    var st = seniorityState(); var k = lc(name);
    if (st.ties[k]) delete st.ties[k]; else st.ties[k] = true;
    writeSeniority(st.order, st.ties);
  }
  function senGroups() {
    var st = seniorityState(), g = [];
    st.order.forEach(function (n, i) { if (i > 0 && st.ties[lc(n)]) g[g.length - 1].push(n); else g.push([n]); });
    return g;
  }
  function writeGroups(groups) {
    groups = groups.filter(function (x) { return x && x.length; });
    var order = [], ties = {};
    groups.forEach(function (x) { x.forEach(function (n, k) { order.push(n); if (k > 0) ties[lc(n)] = true; }); });
    return writeSeniority(order, ties);
  }
  function senRow(gi, dir) { var g = senGroups(), j = gi + dir; if (j < 0 || j >= g.length) return; g.splice(j, 0, g.splice(gi, 1)[0]); writeGroups(g); }
  function senMerge(gi) { var g = senGroups(); if (gi < 1 || !g[gi]) return; g[gi - 1] = g[gi - 1].concat(g[gi]); g.splice(gi, 1); writeGroups(g); }
  function senSplit(name) {
    var g = senGroups();
    for (var a = 0; a < g.length; a++) { var k = g[a].indexOf(name); if (k >= 0 && g[a].length > 1) { g[a].splice(k, 1); g.splice(a + 1, 0, [name]); return writeGroups(g); } }
  }
  // Bırakma: başka bir isme → onunla eşit kıdem; satıra → o satıra; satırlar arasındaki boşluğa → yeni kıdem düzeyi
  function senDrop(name, target) {
    var g = senGroups().map(function (x) { return x.slice(); });
    var tName = target.getAttribute('data-name'), tRow = target.getAttribute('data-row'), tGap = target.getAttribute('data-gap');
    if (tName === name) return;
    g.forEach(function (x) { var k = x.indexOf(name); if (k >= 0) x.splice(k, 1); });
    if (tName != null) { g.forEach(function (x) { var k = x.indexOf(tName); if (k >= 0) x.splice(k + 1, 0, name); }); }
    else if (tRow != null) { if (g[+tRow]) g[+tRow].push(name); }
    else if (tGap != null) { g.splice(+tGap, 0, [name]); }
    writeGroups(g);
  }
  function bindSenDrag() {
    var box = document.querySelector('#ncPanelBody .nc-sen2'); if (!box) return;
    box.querySelectorAll('.nc-sen-chip').forEach(function (chip) {
      chip.addEventListener('pointerdown', function (e) {
        if (e.target.closest('button') || (e.pointerType === 'mouse' && e.button !== 0)) return;
        e.preventDefault();
        var name = chip.getAttribute('data-name'), sx = e.clientX, sy = e.clientY, ghost = null, over = null, started = false;
        var scroller = box.closest('.modal-content') || document.scrollingElement;
        var move = function (ev) {
          if (!started && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 6) return;
          if (!started) { started = true; ghost = chip.cloneNode(true); ghost.classList.add('nc-sen-ghost'); document.body.appendChild(ghost); chip.classList.add('dragging'); }
          ghost.style.left = ev.clientX + 'px'; ghost.style.top = ev.clientY + 'px';
          var el = document.elementFromPoint(ev.clientX, ev.clientY);
          var t = el && el.closest ? (el.closest('.nc-sen-chip') || el.closest('.nc-sen-gap') || el.closest('.nc-sen-row')) : null;
          if (t === chip || (t && !box.contains(t))) t = null;
          if (over !== t) { if (over) over.classList.remove('drop-target'); over = t; if (over) over.classList.add('drop-target'); }
          if (scroller) { if (ev.clientY < 70) scroller.scrollTop -= 14; else if (ev.clientY > window.innerHeight - 70) scroller.scrollTop += 14; }
        };
        var end = function () {
          document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', end); document.removeEventListener('pointercancel', end);
          if (ghost) ghost.remove(); chip.classList.remove('dragging');
          if (over) over.classList.remove('drop-target');
          if (started && over) senDrop(name, over);
        };
        document.addEventListener('pointermove', move); document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
      });
    });
  }
  function renderSeniority() {
    var st = seniorityState();
    if (!st.order.length) return '<div class="nc-empty">Aktif asistan yok.</div>';
    var g = senGroups();
    var h = '<p class="nc-hint"><i class="fas fa-info-circle"></i> En kıdemli en üstte; yeni eklenen asistan en çömez olarak en alta eklenir. İsmi fareyle tutup sürükleyin ya da parmağınızla basılı tutup taşıyın: ' +
      'başka bir ismin üstüne bırakırsanız <b>eşit kıdem</b> olur, satırlar arasındaki boşluğa bırakırsanız <b>yeni kıdem sırası</b> açılır. Satırı oklarla taşıyabilir, satırlar arasındaki <b style="color:#dc2626">=</b> ile iki sırayı eşitleyebilir, isimdeki × ile eşitlikten çıkarabilirsiniz. ' +
      'Takvimden Aktar\'da aynı güne aynı nöbet yerini isteyenlerden kıdemlisinin isteği aktarılır; eşit kıdemlilerde seçim size sorulur.</p>';
    if (st.added.length && st.saved) h += '<p class="nc-warn"><i class="fas fa-user-plus"></i> En çömez olarak eklendi: ' + st.added.map(esc).join(', ') + '.</p>';
    if (!st.saved) h += '<p class="nc-warn"><i class="fas fa-exclamation-triangle"></i> Kıdem sırası henüz düzenlenmedi; şimdilik asistan listesi sırası gösteriliyor. Bir değişiklik yaptığınızda kaydedilir.</p>';
    h += '<div class="nc-sen2"><div class="nc-sen-gap" data-gap="0"></div>';
    g.forEach(function (grp, gi) {
      if (gi > 0) h += '<div class="nc-sen-gap" data-gap="' + gi + '"><button class="nc-sen-merge" title="Üstteki sırayla eşit kıdem yap" onclick="NobetCloud.senMerge(' + gi + ')">=</button></div>';
      h += '<div class="nc-sen-row" data-row="' + gi + '"><span class="nc-senlv" title="Kıdem sırası">' + (gi + 1) + '</span><div class="nc-sen-chips">' +
        grp.map(function (n, k) {
          var p = st.people[lc(n)], pl = (p && p.places || []).join(', ');
          return (k ? '<span class="nc-sen-eq" title="Eşit kıdem">=</span>' : '') +
            '<span class="nc-sen-chip" data-name="' + esc(n) + '" title="' + esc(pl) + '"><i class="fas fa-grip-vertical" style="color:#94a3b8"></i>' + esc(n) +
            (grp.length > 1 ? '<button class="nc-sen-x" title="Eşit kıdemden çıkar" onclick="NobetCloud.senSplit(' + st.order.indexOf(n) + ')">&times;</button>' : '') + '</span>';
        }).join('') + '</div>' +
        '<span class="nc-arrows"><button ' + (gi === 0 ? 'disabled' : '') + ' title="Yukarı" onclick="NobetCloud.senRow(' + gi + ',-1)"><i class="fas fa-chevron-up"></i></button>' +
        '<button ' + (gi === g.length - 1 ? 'disabled' : '') + ' title="Aşağı" onclick="NobetCloud.senRow(' + gi + ',1)"><i class="fas fa-chevron-down"></i></button></span></div>';
    });
    h += '<div class="nc-sen-gap" data-gap="' + g.length + '"></div></div>';
    return h;
  }

  // ---- Joker öncelik sıralaması
  function currentJokerIds() {
    var su = (S.defs.special_units || []).filter(function (u) { return u.is_active; }).sort(byOrder);
    var order = (S.defs.joker_priority && S.defs.joker_priority.order) || [];
    var ids = order.filter(function (id) { return su.some(function (u) { return u.id === id; }); });
    su.forEach(function (u) { if (ids.indexOf(u.id) < 0) ids.push(u.id); });
    return ids;
  }
  function renderJoker() {
    if (!S.jokerDraft || !S.jokerDirty) S.jokerDraft = currentJokerIds();
    var row = S.defs.joker_priority_row;
    var approved = S.defs.joker_priority && S.defs.joker_priority.approved_at;
    var h = '<div class="nc-info"><b>Nasıl çalışır?</b> Bir birimin sorumlusu izinli veya nöbet ertesi olduğunda boşalan görevler bu sıraya göre dağıtılır: ' +
      '<b>1. Joker</b> listedeki ilk boş görevi alır (Servis Kıdemlisi hariç; boş görev yoksa Servis), <b>2., 3., 4. ve sonraki Jokerler</b> kalanları sırayla alır, ' +
      '<b>Servis Kıdemlisi</b> boşsa önce 4., sonra 3., sonra 2. Jokere verilir, <b>İzin Jokeri</b> izinli görevleri listenin <u>sonundan</u> başlayarak alır. Bu kurallar değişmez; yalnızca sıra değişir.</div>';
    h += '<p class="nc-hint"><i class="fas fa-shield-alt"></i> Onaylanan sıra yalnızca <b>bundan sonra oluşturulacak</b> nöbet listelerine uygulanır. Daha önce oluşturulmuş listeler kendi sıralarıyla kalır.</p>';
    h += '<div class="nc-list" data-dnd="joker">' + S.jokerDraft.map(function (id, i) {
      var u = findUnit('special_units', id); if (!u) return '';
      return '<div class="nc-item" draggable="true" data-id="' + id + '"><span class="nc-rank">' + (i + 1) + '</span><span class="nc-handle"><i class="fas fa-grip-vertical"></i></span>' +
        '<span class="nc-arrows"><button ' + (i === 0 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'joker\',\'' + id + '\',-1)"><i class="fas fa-chevron-up"></i></button><button ' + (i === S.jokerDraft.length - 1 ? 'disabled' : '') + ' onclick="NobetCloud.move(\'joker\',\'' + id + '\',1)"><i class="fas fa-chevron-down"></i></button></span>' +
        '<span class="nc-name">' + esc(u.name) + '</span></div>';
    }).join('') + '</div>';
    h += '<div class="nc-row-end">' + (approved ? '<span class="nc-muted">Son onay: ' + esc(C.fmtDateTime(approved)) + '</span>' : '') +
      (S.jokerDirty ? '<span class="nc-badge amber">Kaydedilmemiş değişiklik</span>' : '') +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.jokerDefault()"><i class="fas fa-undo"></i> Varsayılan sıra</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.jokerReset()" ' + (S.jokerDirty ? '' : 'disabled') + '>Vazgeç</button>' +
      '<button class="btn btn-success" onclick="NobetCloud.jokerSave()" ' + (S.jokerDirty ? '' : 'disabled') + '><i class="fas fa-check-double"></i> Kaydet ve Onayla</button></div>';
    S._jokerVersion = row ? row.version : null;
    return h;
  }
  function moveJoker(id, dir) {
    var ids = S.jokerDraft.slice(), i = ids.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    ids.splice(j, 0, ids.splice(i, 1)[0]); S.jokerDraft = ids; S.jokerDirty = true; renderPanel();
  }
  function jokerDefault() {
    var su = (S.defs.special_units || []).filter(function (u) { return u.is_active; });
    var ids = [];
    LEGACY_ORDER.forEach(function (n) { var u = su.find(function (x) { return x.name === n; }); if (u) ids.push(u.id); });
    su.slice().sort(byOrder).forEach(function (u) { if (ids.indexOf(u.id) < 0) ids.push(u.id); });
    S.jokerDraft = ids; S.jokerDirty = true; renderPanel();
  }
  function jokerReset() { S.jokerDirty = false; S.jokerDraft = null; renderPanel(); }
  function jokerSave() {
    var names = S.jokerDraft.map(function (id) { var u = findUnit('special_units', id); return u ? u.name : '?'; });
    confirmBox('Joker Sıralamasını Onayla', 'Yeni sıra: ' + names.map(function (n, i) { return (i + 1) + '. ' + n; }).join(', ') + '. Bu sıra bundan sonra oluşturulacak nöbet listelerinde kullanılacak ve tüm bilgisayarlarda aynı olacak. Onaylıyor musunuz?', async function () {
      var c = C.getClient();
      var pas = (S.defs.joker_priority && S.defs.joker_priority.order || []).filter(function (id) { return S.jokerDraft.indexOf(id) < 0; });
      var value = { order: S.jokerDraft.concat(pas), approved_at: new Date().toISOString(), approved_by: S.userEmail };
      var r = S._jokerVersion != null
        ? await c.from('app_settings').update({ value: value }).eq('key', 'joker_priority').eq('version', S._jokerVersion).select()
        : await c.from('app_settings').insert({ key: 'joker_priority', value: value }).select();
      if (r.error) { alertBox('Kaydedilemedi', C.friendlyError(r.error)); return; }
      if (!r.data || !r.data.length) { alertBox('Çakışma', 'Sıralama bu arada başka bir oturumda değiştirildi. Güncel sıra yüklendi; lütfen kontrol edip tekrar onaylayın.'); S.jokerDirty = false; await fetchDefinitions(); return; }
      S.jokerDirty = false; toast('Joker sıralaması onaylandı', 'ok'); await fetchDefinitions();
    });
  }

  // ---- denetim kaydı
  var ACTION_TR = { INSERT: 'Eklendi', UPDATE: 'Güncellendi', DELETE: 'Silindi', deactivate: 'Pasife alındı', activate: 'Aktifleştirildi', issue_activation: 'Aktivasyon kodu', issue_reset: 'Sıfırlama kodu', set_username: 'Kullanıcı adı', delete_assistant: 'Asistan silindi', remove_account: 'Hesap kaldırıldı', redeem_activation: 'Hesap etkinleştirildi', redeem_reset: 'Şifre yenilendi', code_request: 'Kod talebi', cancel_code_request: 'Kod talebi iptal', son_dakika_notify: 'Son Dakika bildirimi' };
  var TABLE_TR = { assistants: 'Asistan', special_units: 'Özellikli birim', work_places: 'Görev yeri', app_settings: 'Ayar', request_periods: 'Dönem', app_admins: 'Yönetici', accounts: 'Hesap' };
  async function loadAudit() {
    var r = await C.getClient().from('audit_log').select('at,table_name,action,row_id,new_data,old_data').order('at', { ascending: false }).limit(60);
    var body = $('ncPanelBody'); if (!body || S.tab !== 'audit') return;
    if (r.error) { body.innerHTML = '<div class="nc-err">' + esc(C.friendlyError(r.error)) + '</div>'; return; }
    var nameOf = function (x) { var d = x.new_data || x.old_data || {}; return d.full_name || d.name || d.title || d.key || d.username || ''; };
    body.innerHTML = '<p class="nc-hint">Son 60 değişiklik. Tanımadığınız bir değişiklik görürseniz şifrenizi değiştirin.</p><table class="nc-table"><thead><tr><th>Zaman</th><th>Kayıt</th><th>İşlem</th><th>Ayrıntı</th></tr></thead><tbody>' +
      (r.data || []).map(function (x) {
        var det = nameOf(x);
        if (x.action === 'UPDATE' && x.old_data && x.new_data) {
          var ch = Object.keys(x.new_data).filter(function (k) { return ['updated_at', 'version'].indexOf(k) < 0 && JSON.stringify(x.new_data[k]) !== JSON.stringify(x.old_data[k]); });
          if (ch.length) det += ' (' + ch.join(', ') + ')';
        }
        return '<tr><td>' + esc(C.fmtDateTime(x.at)) + '</td><td>' + esc(TABLE_TR[x.table_name] || x.table_name) + '</td><td>' + esc(ACTION_TR[x.action] || x.action) + '</td><td>' + esc(det) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  // ------------------------------------------------------------------ ASİSTAN İSTEK MESAJLARI
  function openMessagesPanel() {
    requireAdmin(function () {
      ensureModal('ncMsgModal', '<div class="modal-content nc-modal-lg">' +
        '<div class="modal-header"><h2><i class="fas fa-envelope-open-text" style="color:var(--primary)"></i> Asistanlardan Gelen İstekler</h2><span class="close-modal" onclick="NobetCloud.close(\'ncMsgModal\')">&times;</span></div>' +
        '<div id="ncMsgBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>');
      show('ncMsgModal');
      loadPeriods();
    });
  }
  async function loadPeriods(selectId) {
    var r = await C.getClient().from('request_periods').select('*').order('start_date', { ascending: false });
    if (r.error) { $('ncMsgBody').innerHTML = '<div class="nc-err">' + esc(C.friendlyError(r.error)) + '</div>'; return; }
    S.msg.periods = r.data || [];
    if (selectId) S.msg.periodId = selectId;
    if (!S.msg.periods.some(function (p) { return p.id === S.msg.periodId; })) {
      var openP = S.msg.periods.find(function (p) { return p.is_open; }); // önce açık dönem
      S.msg.periodId = openP ? openP.id : (S.msg.periods.length ? S.msg.periods[0].id : null);
    }
    await loadMessages();
  }
  async function loadMessages() {
    S.msg.rows = [];
    if (S.msg.periodId) {
      var r = await C.getClient().rpc('admin_period_overview', { p_period: S.msg.periodId });
      if (r.error) { $('ncMsgBody').innerHTML = '<div class="nc-err">' + esc(C.friendlyError(r.error)) + '</div>'; return; }
      S.msg.rows = r.data || [];
      var per = S.msg.periods.find(function (x) { return x.id === S.msg.periodId; });
      if (per) archiveRequestsFor(per, S.msg.rows);
    }
    renderMessages();
  }
  function renderMessages() {
    var M = S.msg, p = M.periods.find(function (x) { return x.id === M.periodId; });
    var openPs = M.periods.filter(function (x) { return x.is_open; }), closedPs = M.periods.filter(function (x) { return !x.is_open; });
    M.oldSel = M.oldSel || {};
    Object.keys(M.oldSel).forEach(function (id) { if (!closedPs.some(function (x) { return x.id === id; })) delete M.oldSel[id]; });
    var nSel = Object.keys(M.oldSel).length;
    // 1) Dönem: açık dönem seçici + Yeni Dönem Aç + Mesajları Göster (sarı); seçili dönem kartı (Düzenle / Kapat-Aç / Sil)
    var sent = M.rows.filter(function (r) { return r.message_id; }), notSent = M.rows.filter(function (r) { return !r.message_id && r.is_active; });
    var h = '<div class="nc-toolbar">' +
      (openPs.length > 1 || (openPs.length && p && !p.is_open) ? '<select class="nc-input nc-select" title="Açık dönem seçin" onchange="NobetCloud.msgPeriod(this.value)">' +
        (p && !p.is_open ? '<option value="" selected disabled>Açık dönem seçin…</option>' : '') + openPs.map(function (x) {
        return '<option value="' + x.id + '"' + (x.id === M.periodId ? ' selected' : '') + '>' + esc(x.title) + ' • Açık</option>';
      }).join('') + '</select>' : '') +
      '<button class="btn btn-success" onclick="NobetCloud.newPeriod()"><i class="fas fa-plus"></i> Yeni Dönem Aç</button>' +
      '<button class="btn btn-dark" onclick="NobetCloud.openReqSettings()"><i class="fas fa-sliders-h"></i> İstekleri Düzenle</button>' +
      (p ? '<button class="btn nc-yellow" onclick="NobetCloud.toggleMsgList()"><i class="fas ' + (M.showList ? 'fa-chevron-up' : 'fa-chevron-down') + '"></i> ' + (M.showList ? 'Mesajları Gizle' : 'Mesajları Göster') + ' (' + sent.length + '/' + (sent.length + notSent.length) + ')</button>' : '') +
      '</div>';
    if (!p) { $('ncMsgBody').innerHTML = h + '<div class="nc-empty">Personelin istek gönderebilmesi için "Yeni Dönem Aç" ile bir nöbet dönemi oluşturun.</div>'; return; }
    h += '<div class="nc-period ' + (p.is_open ? 'open' : 'closed') + '"><div><b>' + esc(p.title) + '</b> <span class="nc-muted">' + C.fmtDate(p.start_date) + ' – ' + C.fmtDate(p.end_date) + '</span> ' +
      '<span class="nc-badge ' + (p.is_open ? 'green' : 'gray') + '">' + (p.is_open ? 'Açık' : 'Kapalı') + '</span></div>' +
      '<div class="nc-period-actions"><button class="nc-pedit" title="Dönemi düzenle" onclick="NobetCloud.editPeriod()"><i class="fas fa-pen"></i></button>' +
      '<button class="nc-ptoggle ' + (p.is_open ? 'close' : 'open') + '" onclick="NobetCloud.togglePeriod()">' + (p.is_open ? '<i class="fas fa-lock"></i> Kapat' : '<i class="fas fa-lock-open"></i> Aç') + '</button>' +
      '<button class="nc-pedit nc-pdel" title="Dönemi sil" onclick="NobetCloud.deletePeriod()"><i class="fas fa-trash"></i></button></div></div>';
    // 2) Dışa aktarma + takvimden aktarma + Eski Dönemler (açılınca "Eski Dönemlerde Asistanlardan Gelen Mesajlar")
    h += '<div class="nc-toolbar">' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.msgExport(\'print\')"><i class="fas fa-print"></i> Yazdır</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.msgExport(\'word\')"><i class="fas fa-file-word" style="color:#2b579a"></i> Word</button>' +
      '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.msgExport(\'pdf\')"><i class="fas fa-file-pdf" style="color:#b91c1c"></i> PDF</button>' +
      '<button class="btn btn-primary" onclick="NobetCloud.importCalendar()" title="Personelin takvim işaretlerini 4. İstekler takvimine aktarır"><i class="fas fa-file-import"></i> Takvimden Aktar</button>' +
      (closedPs.length ? '<button class="btn btn-dark" onclick="NobetCloud.toggleOldPeriods()"><i class="fas ' + (M.showOld ? 'fa-chevron-up' : 'fa-archive') + '"></i> ' +
        (M.showOld ? 'Eski Dönemlerde Asistanlardan Gelen Mesajlar' : 'Eski Dönemler') + ' (' + closedPs.length + ')</button>' : '') +
      '</div>';
    if (M.showOld && closedPs.length) {
      h += '<div class="nc-oldbox"><div class="nc-oldtitle"><span class="nc-muted"><i class="fas fa-archive"></i> Kapanan dönemlerin istekleri burada saklanır; personel ekranında görünmez. Mesajları görmek için döneme tıklayın.</span></div>' +
        '<div class="nc-oldbar"><label class="nc-check"><input type="checkbox" ' + (nSel && nSel === closedPs.length ? 'checked' : '') + ' onchange="NobetCloud.oldSelAll(this.checked)"> Tümünü seç</label>' +
        '<button class="btn btn-danger nc-oldsel-del" ' + (nSel ? '' : 'disabled') + ' onclick="NobetCloud.deleteOldPeriods()"><i class="fas fa-trash"></i> Seçilenleri Sil (' + nSel + ')</button></div>' +
        '<div class="nc-oldlist">' +
        closedPs.map(function (x) {
          return '<div class="nc-oldwrap' + (M.oldSel[x.id] ? ' sel' : '') + '"><input type="checkbox" title="Silmek için seç" ' + (M.oldSel[x.id] ? 'checked' : '') + ' onchange="NobetCloud.oldSel(\'' + x.id + '\',this.checked)">' +
            '<button class="nc-oldp' + (x.id === M.periodId ? ' active' : '') + '" onclick="NobetCloud.msgPeriod(\'' + x.id + '\')"><b>' + esc(x.title) + '</b><span>' + C.fmtDate(x.start_date) + ' – ' + C.fmtDate(x.end_date) + '</span></button>' +
            '<button class="nc-olddel" title="Bu dönemi ve mesajlarını sil" onclick="NobetCloud.deleteOldPeriods(\'' + x.id + '\')"><i class="fas fa-trash"></i></button></div>';
        }).join('') + '</div></div>';
    }
    // 3) Gizlenebilir bölüm: filtreler, arama, sıralama, liste
    if (M.showList) {
      var chip = function (key, cls, label, n) { return '<button class="nc-chip ' + cls + (M.filter === key ? ' active' : '') + '" onclick="NobetCloud.msgFilter(\'' + key + '\')">' + label + ' (' + n + ')</button>'; };
      h += '<div class="nc-msgsec"><div class="nc-stats">' + chip('all', '', 'Tümü', sent.length + notSent.length) + chip('sent', 'green', 'Gönderenler', sent.length) + chip('notsent', 'amber', 'Göndermeyenler', notSent.length) +
        '<button class="btn btn-ghost nc-ghost" onclick="NobetCloud.msgReload()"><i class="fas fa-sync"></i> Yenile</button></div>' +
        '<div class="nc-toolbar"><input class="nc-input" placeholder="Personel adına göre ara…" value="' + esc(M.search) + '" oninput="NobetCloud.msgSearch(this.value)">' +
        '<select class="nc-input nc-select" onchange="NobetCloud.msgSort(this.value)">' + [['date_desc', 'En yeni önce'], ['date_asc', 'En eski önce'], ['name', 'Ada göre']].map(function (o) { return '<option value="' + o[0] + '"' + (M.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></div>' +
        '<div id="ncMsgList"></div></div>';
    }
    $('ncMsgBody').innerHTML = h;
    renderMessageList();
  }

  // Eski (kapalı) dönemleri tek tek veya toplu siler; dönemin tüm personel istekleri de silinir
  function deleteOldPeriods(oneId) {
    var M = S.msg;
    var ids = oneId ? [oneId] : Object.keys(M.oldSel || {});
    var list = M.periods.filter(function (x) { return ids.indexOf(x.id) >= 0 && !x.is_open; });
    if (!list.length) return;
    var names = list.map(function (x) { return '• ' + x.title; }).join('\n');
    confirmBox(list.length > 1 ? 'Eski Dönemleri Sil' : 'Eski Dönemi Sil',
      (list.length > 1 ? list.length + ' dönem ve bu dönemlere' : 'Bu dönem ve bu döneme') + ' ait tüm personel istekleri (mesaj ve takvim işaretleri) KALICI olarak silinecek. Bu işlem geri alınamaz.\n\n' + names +
      '\n\n(4. İstekler takvimine önceden aktarılmış işaretler etkilenmez.) Devam edilsin mi?', async function () {
      var c = C.getClient(), ok = 0, msgs = 0, fail = [];
      for (var i = 0; i < list.length; i++) {
        try { var ov = await c.rpc('admin_period_overview', { p_period: list[i].id }); if (!ov.error) await archiveRequestsFor(list[i], ov.data || []); } catch (e) { /* arşiv yazılamasa da silme kullanıcı onayıyla sürer */ }
        var r = await c.rpc('admin_delete_period', { p_period: list[i].id });
        if (r.error) fail.push(list[i].title + ': ' + C.friendlyError(r.error)); else { ok++; msgs += (r.data || 0); }
        delete (M.oldSel || {})[list[i].id];
        if (list[i].id === M.periodId) M.periodId = null;
      }
      S.quickPeriods = null;
      if (ok) toast(ok + ' dönem ve ' + msgs + ' istek silindi', 'ok');
      if (fail.length) alertBox('Bazı dönemler silinemedi', fail.join('\n'));
      loadPeriods();
    });
  }
  function deletePeriod() {
    var p = S.msg.periods.find(function (x) { return x.id === S.msg.periodId; }); if (!p) return;
    var n = S.msg.rows.filter(function (r) { return r.message_id; }).length;
    confirmBox('Dönemi Sil', '"' + p.title + '" dönemi ve bu döneme ait ' + n + ' personel isteği (mesaj ve takvim işaretleri) KALICI olarak silinecek. Bu işlem geri alınamaz. ' +
      '(4. İstekler takvimine önceden aktarılmış işaretler etkilenmez.) Devam edilsin mi?', async function () {
      var r = await C.getClient().rpc('admin_delete_period', { p_period: p.id });
      if (r.error) { alertBox('Silinemedi', C.friendlyError(r.error)); return; }
      toast('Dönem silindi', 'ok'); S.msg.periodId = null; S.quickPeriods = null;
      loadPeriods();
    });
  }

  // ---- Takvimden Aktar: personelin takvim işaretlerini uygulamanın 4. İstekler takvimine (docs[].avail) işler.
  // Uygulamanın kendi kuralları uygulanır: istenen gün için kota ve nöbet arası boşluk kuralı; izin tüm yerleri kapsar.
  /* global docs, dates, activePlaces, refakatciMode */
  // Kullanıcı kararı (2026-11-27): takvim işaretlemesi yapmış kişinin bu nöbet dönemindeki eski işaretleri
  // önce silinir, sonra takvimden gelenler işlenir. (Takvim kullanmayan kişilere dokunulmaz.)
  function planCalendarImport(commit, opts) {
    opts = opts || {};
    var prio = opts.prio !== false, choices = opts.choices || {};
    var report = { persons: [], missing: [], total: 0, cleared: 0, seniority: [], ties: [], prio: prio };
    var appDocs = (typeof docs !== 'undefined' && Array.isArray(docs)) ? docs : [];
    var appDates = (typeof dates !== 'undefined' && Array.isArray(dates)) ? dates : [];
    var places = (typeof activePlaces !== 'undefined' ? activePlaces.slice() : []);
    if (typeof refakatciMode !== 'undefined' && refakatciMode) places.push('Refakatçi');
    var sen = seniorityState();
    var levelOf = function (name) { return sen.level[lc(name)] || 9999; };
    var dateOf = {}; appDates.forEach(function (x) { dateOf[x.str] = x; });
    var workPlacesOf = function (d) { return (Array.isArray(d.allowed) ? d.allowed : []).filter(function (p) { return places.indexOf(p) >= 0; }); };
    // Uygulamanın kendi kuralları: o yer için kota ve nöbet arası boşluk
    var canWant = function (d, ds, p, dObj) {
      var t = d.targets && d.targets[p]; if (!t) return false;
      if (typeof window.getMarkedCount === 'function' && window.getMarkedCount(d, p, dObj.isW) >= (dObj.isW ? t.e : t.w)) return false;
      if (typeof window.checkGapViolation === 'function') {
        var chk; try { chk = window.checkGapViolation(d, ds, p); } catch (e) { chk = null; }
        if (chk && chk.error) return false;
      }
      return true;
    };

    // 0) Takvim işaretlemesi yapan kişilerin bu nöbet dönemindeki eski işaretleri silinir
    var P = [];
    S.msg.rows.filter(function (r) { return r.message_id && r.marks && Object.keys(r.marks).length; }).forEach(function (r) {
      var real = appDocs.find(function (d) { return lc(d.name) === lc(r.full_name); });
      if (!real) { report.missing.push(r.full_name); return; }
      var d = commit ? real : JSON.parse(JSON.stringify(real));
      if (!d.avail) d.avail = {};
      var res = { name: r.full_name, applied: 0, outside: 0, cleared: 0, rule: 0, senLost: 0, tieLost: 0, choose: [] };
      appDates.forEach(function (x) { if (d.avail[x.str] && Object.keys(d.avail[x.str]).length) { res.cleared++; delete d.avail[x.str]; } });
      report.cleared += res.cleared;
      P.push({ r: r, d: d, res: res, name: real.name });
    });
    var inImport = {}; P.forEach(function (x) { inImport[lc(x.name)] = true; });

    // 0b) Kota aşımı: istenen gün sayısı (hafta içi ya da hafta sonu) 2. Asistanlar'daki nöbet sayısını aşan kişinin
    //     istenen günlerinin hiçbiri aktarılmaz (izinli/istenmeyen aktarılır); yönetici elle girer.
    report.overQuota = [];
    P.forEach(function (x) {
      var wd = 0, we = 0, qw = 0, qe = 0;
      Object.keys(x.r.marks).forEach(function (ds) { var dObj = dateOf[ds]; if (x.r.marks[ds] === 'wanted' && dObj) { if (dObj.isW) we++; else wd++; } });
      workPlacesOf(x.d).forEach(function (p) { var t = (x.d.targets || {})[p] || {}; qw += +t.w || 0; qe += +t.e || 0; });
      if (wd > qw || we > qe) {
        x.overQuota = true;
        report.overQuota.push({ name: x.name, wd: wd, we: we, qw: qw, qe: qe });
      }
    });

    // 1) İzinli ve istenmeyen günler: kişi bazında, kıdemden etkilenmez
    var byDay = {};
    P.forEach(function (x) {
      Object.keys(x.r.marks).sort().forEach(function (ds) {
        var type = x.r.marks[ds], dObj = dateOf[ds];
        if (!dObj) { x.res.outside++; return; }
        if (type === 'wanted') { if (x.overQuota) { x.res.quotaSkip = (x.res.quotaSkip || 0) + 1; return; } (byDay[ds] = byDay[ds] || []).push(x); return; }
        var d = x.d; d.avail[ds] = {};
        var myPlaces = (Array.isArray(d.allowed) && d.allowed.length ? d.allowed : places).filter(function (p) { return places.indexOf(p) >= 0; });
        if (type === 'permit') { places.forEach(function (p) { d.avail[ds][p] = 'permit'; }); d.avail[ds].GENERAL = 'permit'; x.res.applied++; }
        else if (type === 'unwanted') { (myPlaces.length ? myPlaces : places).forEach(function (p) { d.avail[ds][p] = 'unwanted'; }); x.res.applied++; }
        if (!Object.keys(d.avail[ds]).length) delete d.avail[ds];
      });
    });

    // 2) İstenen günler: gün gün (tarih sırasıyla). "Kıdemli isteği önceliklidir" açıkken aynı günü isteyenler
    //    farklı yerlerde nöbet tutuyorsa her biri kendi yerine yerleştirilir; aynı yeri isteyenlerde kıdemlisi alır,
    //    eşit kıdemlilerde seçim yöneticiye bırakılır.
    Object.keys(byDay).sort().forEach(function (ds) {
      var dObj = dateOf[ds], cand = [];
      byDay[ds].forEach(function (x) {
        var wp = workPlacesOf(x.d);
        if (!wp.length) { x.res.rule++; return; }
        var ok = wp.filter(function (p) { return canWant(x.d, ds, p, dObj); });
        if (!ok.length) { x.res.rule++; return; }
        cand.push({ x: x, wp: wp, ok: ok, lv: levelOf(x.name) });
      });
      var apply = function (c, p) { if (!p) return; c.x.d.avail[ds] = c.x.d.avail[ds] || {}; c.x.d.avail[ds][p] = 'wanted'; c.x.res.applied++; };
      if (!prio) { // önceki davranış: tek yerde nöbet tutana o yer; birden fazla yerdekinde yer seçimi yöneticide
        cand.forEach(function (c) { if (c.wp.length > 1) c.x.res.choose.push(ds); else apply(c, c.ok[0]); });
        return;
      }
      // Aktarıma katılmayan kişilerin o gün için önceden işaretli istekleri dolu sayılır (değiştirilmez)
      var occupied = {};
      appDocs.forEach(function (d) {
        if (!d || inImport[lc(d.name)] || !d.avail || !d.avail[ds]) return;
        Object.keys(d.avail[ds]).forEach(function (p) { if (d.avail[ds][p] === 'wanted' && places.indexOf(p) >= 0 && !occupied[p]) occupied[p] = d.name; });
      });
      var assign = function (set) { // her yere bir kişi; bulunamazsa null
        var used = {}, out = new Map();
        var rec = function (i) {
          if (i === set.length) return true;
          var c = set[i];
          for (var k = 0; k < c.ok.length; k++) {
            var p = c.ok[k]; if (used[p] || occupied[p]) continue;
            used[p] = true; out.set(c, p);
            if (rec(i + 1)) return true;
            delete used[p]; out.delete(c);
          }
          return false;
        };
        return rec(0) ? out : null;
      };
      var levels = [];
      cand.slice().sort(function (a, b) { return a.lv - b.lv; }).forEach(function (c) {
        var L = levels[levels.length - 1];
        if (L && L.lv === c.lv) L.m.push(c); else levels.push({ lv: c.lv, m: [c] });
      });
      var matched = [], extra = [], losers = [];
      levels.forEach(function (L) {
        var m = L.m;
        if (assign(matched.concat(m))) { matched = matched.concat(m); return; }
        var best = [], bestN = -1, lim = 1 << Math.min(m.length, 12);
        for (var mask = 0; mask < lim; mask++) {
          var sub = m.filter(function (c, i) { return mask & (1 << i); });
          if (sub.length < bestN || !assign(matched.concat(sub))) continue;
          if (sub.length > bestN) { bestN = sub.length; best = [sub]; } else best.push(sub);
        }
        if (best.length <= 1) { // kıdemlisi kazandı (ya da yer önceden dolu)
          var win = best[0] || [];
          matched = matched.concat(win);
          m.forEach(function (c) { if (win.indexOf(c) < 0) losers.push(c); });
          return;
        }
        // Eşit kıdem: kimin aktarılacağını yönetici seçer
        var common = m.filter(function (c) { return best.every(function (b) { return b.indexOf(c) >= 0; }); });
        var conflict = m.filter(function (c) { return common.indexOf(c) < 0; });
        var key = ds + '|' + conflict.map(function (c) { return c.x.name; }).sort().join('|');
        var ch = choices[key] || '';
        var pl = []; conflict.forEach(function (c) { c.ok.forEach(function (p) { if (pl.indexOf(p) < 0) pl.push(p); }); });
        report.ties.push({ key: key, ds: ds, names: conflict.map(function (c) { return c.x.name; }), places: pl, choice: ch });
        if (ch === '__all') { matched = matched.concat(common); conflict.forEach(function (c) { extra.push(c); }); }
        else if (ch && ch !== '__none') {
          var pick = best.find(function (b) { return b.some(function (c) { return c.x.name === ch; }); }) || common;
          matched = matched.concat(pick);
          m.forEach(function (c) { if (pick.indexOf(c) < 0) c.x.res.tieLost++; });
        } else { matched = matched.concat(common); conflict.forEach(function (c) { c.x.res.tieLost++; }); }
      });
      var plan = assign(matched) || new Map();
      var taken = []; plan.forEach(function (p) { taken.push(p); });
      matched.forEach(function (c) {
        // Birden fazla yerde nöbet tutan kişi o gün kimseyle çakışmıyorsa yer seçimi yine yöneticide
        var contended = cand.some(function (o) { return o !== c && o.ok.some(function (p) { return c.ok.indexOf(p) >= 0; }); }) || c.ok.some(function (p) { return occupied[p]; });
        if (c.wp.length > 1 && !contended) { c.x.res.choose.push(ds); return; }
        apply(c, plan.get(c));
      });
      extra.forEach(function (c) { // "Hepsini aktar" seçildi: boş yer yoksa aynı yere de işlenir
        var free = c.ok.filter(function (p) { return !occupied[p] && taken.indexOf(p) < 0; });
        var p = free[0] || c.ok[0]; taken.push(p); apply(c, p);
      });
      losers.forEach(function (c) {
        c.x.res.senLost++;
        var winners = [];
        matched.forEach(function (o) { var p = plan.get(o); if (c.ok.indexOf(p) >= 0) winners.push(o.x.name + ' – ' + p); });
        c.ok.forEach(function (p) { if (occupied[p]) winners.push(occupied[p] + ' – ' + p + ' (önceden işaretli)'); });
        report.seniority.push({ ds: ds, name: c.x.name, winners: winners });
      });
    });

    P.forEach(function (x) {
      appDates.forEach(function (dd) { if (x.d.avail[dd.str] && !Object.keys(x.d.avail[dd.str]).length) delete x.d.avail[dd.str]; });
      report.total += x.res.applied;
      report.persons.push(x.res);
    });
    return report;
  }
  function dayLabel(ds) { return C.marksText((function () { var o = {}; o[ds] = 'wanted'; return o; })()).replace(/^[^:]*:\s*/, ''); }
  function importCalendar() {
    var p = S.msg.periods.find(function (x) { return x.id === S.msg.periodId; }); if (!p) return;
    var withMarks = S.msg.rows.filter(function (r) { return r.message_id && r.marks && Object.keys(r.marks).length; });
    if (!withMarks.length) { alertBox('Takvimden Aktar', 'Bu dönemde takvim işaretlemesi yapan personel yok.'); return; }
    var appStart = $('startDate') && $('startDate').value, appEnd = $('endDate') && $('endDate').value;
    if (S.impPrio === undefined) S.impPrio = true;
    S.impChoices = {};
    var opts = function () { return { prio: S.impPrio, choices: S.impChoices }; };
    var render = function () {
      var rep = planCalendarImport(false, opts());
      var rowsHtml = rep.persons.map(function (x) {
        var skip = [];
        if (x.cleared) skip.push(x.cleared + ' eski işaret silinecek');
        if (x.quotaSkip) skip.push(x.quotaSkip + ' istenen gün nöbet sayısını aştığı için aktarılmayacak (elle girin)');
        if (x.senLost) skip.push(x.senLost + ' istenen gün kıdem nedeniyle aktarılmayacak');
        if (x.tieLost) skip.push(x.tieLost + ' istenen gün eşit kıdem seçimine göre aktarılmayacak');
        if (x.rule) skip.push(x.rule + ' istenen gün kota/boşluk kuralına uymadı veya kişiye nöbet yeri atanmamış');
        if (x.outside) skip.push(x.outside + ' gün uygulamadaki tarih aralığı dışında');
        var choose = x.choose.length ? '<div class="nc-choose"><i class="fas fa-hand-pointer"></i> Yer seçimi sizde (birden fazla nöbet yerinde çalışıyor): <b>' +
          esc(C.marksText(x.choose.reduce(function (o, ds) { o[ds] = 'wanted'; return o; }, {}))) + '</b> → 4. İstekler\'de uygun yere işaretleyin.</div>' : '';
        return '<tr><td>' + esc(x.name) + '</td><td><b>' + x.applied + '</b></td><td class="nc-muted">' + esc(skip.join(', ') || (x.choose.length ? '' : '—')) + choose + '</td></tr>';
      }).join('');
      var h = '<p class="nc-hint">Uygulamadaki nöbet dönemi: <b>' + esc(C.fmtDate(appStart) || '?') + ' – ' + esc(C.fmtDate(appEnd) || '?') + '</b>. İstek dönemi: <b>' + esc(p.title) + '</b>. Yalnızca bu dönemin listesinde (2. Asistanlar) bulunan kişilere aktarılır.</p>';
      h += '<label class="nc-check" style="margin:4px 0 6px"><input type="checkbox" ' + (S.impPrio ? 'checked' : '') + ' onchange="NobetCloud.impPrio(this.checked)"> <b>Kıdemli isteği önceliklidir</b> <span class="nc-muted">(yalnızca istenen günler; sıra: Admin Paneli → Asistanlar → Kıdem Düzenle)</span></label>';
      if (S.impPrio && !seniorityState().saved) h += '<p class="nc-warn"><i class="fas fa-exclamation-triangle"></i> Kıdem sırası henüz düzenlenmedi; asistan listesi sırası kıdem sırası olarak kullanılıyor.</p>';
      if (rep.ties.length) {
        h += '<div class="nc-imp-sec" style="border-color:#f59e0b"><h4><i class="fas fa-balance-scale" style="color:#d97706"></i> Eşit kıdem — seçiminiz gerekli (' + rep.ties.length + ')</h4>' +
          rep.ties.map(function (t) {
            var opt = function (val, label) {
              return '<label class="' + (t.choice === val ? 'on' : '') + '"><input type="radio" name="tie_' + esc(t.key) + '" ' + (t.choice === val ? 'checked' : '') +
                ' onchange="NobetCloud.impChoice(this.dataset.k,this.dataset.v)" data-k="' + esc(t.key) + '" data-v="' + esc(val) + '"> ' + esc(label) + '</label>';
            };
            return '<div class="nc-tie"><b>' + esc(dayLabel(t.ds)) + '</b> · ' + esc(t.places.join(' / ')) + ' — ' + esc(t.names.join(', ')) + ' aynı günü istedi ve kıdemleri eşit.' +
              '<div class="nc-tie-opts">' + t.names.map(function (n) { return opt(n, 'Yalnızca ' + n); }).join('') + opt('__all', 'Hepsini aktar') + opt('__none', 'Hiçbirini aktarma') + '</div>' +
              (t.choice ? '' : '<div class="nc-muted" style="margin-top:4px">Seçim yapmazsanız bu gün bu kişiler için aktarılmaz.</div>') + '</div>';
          }).join('') + '</div>';
      }
      if (rep.overQuota.length) {
        h += '<div class="nc-imp-sec" style="border-color:#fca5a5;background:#fef2f2"><h4><i class="fas fa-exclamation-circle" style="color:#dc2626"></i> Nöbet sayısından fazla istek (' + rep.overQuota.length + ') — istenen günleri aktarılmayacak</h4><ul>' +
          rep.overQuota.map(function (q) { return '<li><b>' + esc(q.name) + '</b>: ' + q.wd + ' hafta içi / ' + q.we + ' hafta sonu istedi; 2. Asistanlar\'daki nöbet sayısı ' + q.qw + ' hafta içi / ' + q.qe + ' hafta sonu. İstekleri dışa aktarımda görünmeye devam eder; 4. İstekler\'e elle girebilirsiniz.</li>'; }).join('') + '</ul></div>';
      }
      if (rep.seniority.length) {
        h += '<div class="nc-imp-sec" style="border-color:#fca5a5"><h4><i class="fas fa-exclamation-triangle" style="color:#dc2626"></i> Kıdem nedeniyle aktarılmayacak istekler (' + rep.seniority.length + ')</h4><ul>' +
          rep.seniority.map(function (s) { return '<li><b>' + esc(dayLabel(s.ds)) + '</b>: ' + esc(s.name) + ' — aynı gün aynı nöbet yerini kıdemi daha yüksek olan ' + esc(s.winners.join(', ') || 'kişi') + ' istedi.</li>'; }).join('') + '</ul></div>';
      }
      h += '<table class="nc-table"><thead><tr><th>Asistan</th><th>Aktarılacak gün</th><th>Notlar</th></tr></thead><tbody>' + (rowsHtml || '<tr><td colspan="3" class="nc-muted">Aktarılacak kişi yok.</td></tr>') + '</tbody></table>' +
        (rep.missing.length ? '<p class="nc-warn" style="margin-top:8px">Bu dönemin asistan listesinde olmadığı için atlanacak: ' + rep.missing.map(esc).join(', ') + '</p>' : '') +
        '<p class="nc-hint"><i class="fas fa-info-circle"></i> Personel yalnızca günü işaretler; nöbet yerini siz 2. Asistanlar\'da belirlersiniz ve aktarım bunu değiştirmez. İzinli ve istenmeyen günler günün tamamı için işlenir. ' +
        'Aynı günü isteyenler farklı yerlerde nöbet tutuyorsa her biri kendi yerine yerleştirilir; birden fazla yerde nöbet tutan kişi gerekirse boş kalan yere yerleştirilir, çakışma yoksa yer seçimi size bırakılır. ' +
        'Aktarım, istek değişikliği olduğu için daha önce oluşturulmuş nöbet listesi sonuçlarını sıfırlar.</p>' +
        '<p class="nc-warn"><i class="fas fa-exclamation-triangle"></i> Takvim işaretlemesi yapan kişilerin bu nöbet dönemindeki <b>eski işaretleri (toplam ' + rep.cleared + ') silinir</b>, yerine takvimden gelenler yazılır. Takvim kullanmayan kişilerin işaretlerine dokunulmaz.</p>';
      $('ncImpBody').innerHTML = h;
      $('ncImpGo').disabled = rep.total === 0 && rep.cleared === 0;
      $('ncImpGo').innerHTML = '<i class="fas fa-file-import"></i> ' + rep.total + ' günü aktar';
    };
    S._impRender = render;
    ensureModal('ncImportModal', '<div class="modal-content nc-modal-lg">' +
      '<div class="modal-header"><h2><i class="fas fa-file-import" style="color:var(--primary)"></i> Takvimden Aktar</h2><span class="close-modal" onclick="NobetCloud.close(\'ncImportModal\')">&times;</span></div>' +
      '<div id="ncImpBody"></div>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncImportModal\')">Vazgeç</button><button class="btn btn-success" id="ncImpGo"></button></div></div>');
    $('ncImpGo').onclick = function () {
      var rep = planCalendarImport(true, opts());
      try { if (typeof window.invalidateResults === 'function') window.invalidateResults(); } catch (e) {}
      try { if (typeof window.saveData === 'function') window.saveData(); } catch (e) {}
      try { if (typeof window.renderCal === 'function') window.renderCal(); } catch (e) {}
      NobetCloud.close('ncImportModal');
      toast(rep.total + ' gün 4. İstekler takvimine aktarıldı', 'ok');
      // Kıdem / eşit kıdem kararları uyarı olarak gösterilir
      var lines = [];
      rep.overQuota.forEach(function (q) { lines.push('• ' + q.name + ': nöbet sayısından fazla istenen gün (' + q.wd + ' H.İ / ' + q.we + ' H.S istendi; nöbet ' + q.qw + ' H.İ / ' + q.qe + ' H.S). İstenen günleri aktarılmadı, elle girin.'); });
      rep.seniority.forEach(function (s) { lines.push('• ' + dayLabel(s.ds) + ': ' + s.name + ' aktarılmadı — kıdemi daha yüksek ' + (s.winners.join(', ') || 'kişi') + ' aynı günü istedi.'); });
      rep.ties.forEach(function (t) {
        var what = t.choice === '__all' ? 'hepsi aktarıldı' : t.choice === '__none' || !t.choice ? 'hiçbiri aktarılmadı' : 'yalnızca ' + t.choice + ' aktarıldı';
        lines.push('• ' + dayLabel(t.ds) + ' (eşit kıdem: ' + t.names.join(', ') + '): ' + what + '.');
      });
      if (lines.length) C.dialog({ title: 'Aktarım Uyarısı', message: 'Aşağıdaki istenen günler aktarılmadı ya da kıdem sırasına göre işlendi:\n\n' + lines.join('\n'), cancelText: null, okText: 'Tamam' });
    };
    show('ncImportModal');
    render();
  }
  // Ekranda görünen (filtre + arama + sıralama uygulanmış) liste; dışa aktarmada da aynısı kullanılır
  function visibleMessageRows() {
    var M = S.msg, q = M.search.trim().toLocaleLowerCase('tr-TR');
    var rows = M.rows.filter(function (r) {
      if (q && r.full_name.toLocaleLowerCase('tr-TR').indexOf(q) < 0) return false;
      if (M.filter === 'sent') return !!r.message_id;
      if (M.filter === 'notsent') return !r.message_id && r.is_active;
      return !!r.message_id || r.is_active;
    });
    rows.sort(function (a, b) {
      if (M.sort === 'name') return a.full_name.localeCompare(b.full_name, 'tr');
      var ta = a.updated_at ? Date.parse(a.updated_at) : 0, tb = b.updated_at ? Date.parse(b.updated_at) : 0;
      if (!ta && !tb) return a.sort_order - b.sort_order;
      if (!ta) return 1; if (!tb) return -1;
      return M.sort === 'date_asc' ? ta - tb : tb - ta;
    });
    return rows;
  }

  // Yazdır / Word / PDF: yalnızca başlık ("Dönem – Asistan İstekleri") ve Ad Soyad + İstek Mesajı tablosu
  function msgExport(kind) {
    var p = S.msg.periods.find(function (x) { return x.id === S.msg.periodId; }); if (!p) return;
    var rows = visibleMessageRows().slice();
    if (!rows.length) { if (kind === 'archive') return null; alertBox('Liste boş', 'Dışa aktarılacak kayıt yok.'); return; }
    var sen = seniorityState(), senIdx = {};
    sen.order.forEach(function (n, i) { senIdx[lc(n)] = i; });
    rows.sort(function (a, b) {
      var ia = senIdx[lc(a.full_name)], ib = senIdx[lc(b.full_name)];
      if (ia == null && ib == null) return String(a.full_name).localeCompare(String(b.full_name), 'tr');
      if (ia == null) return 1; if (ib == null) return -1;
      return ia - ib;
    });
    var title = p.title + ' – Asistan İstekleri';
    // Renkler (gruplara göre)
    var COL = { name: '#1e3a8a', no: '#64748b', head: '#1e3a8a', headBg: '#dbeafe', label: '#334155', body: '#111827', none: '#94a3b8', sep: '#94a3b8',
                wanted: '#15803d', unwanted: '#b91c1c', permit: '#a16207', duty: '#6d28d9' };
    var TYPES = [['wanted', 'İstenen'], ['unwanted', 'İstenmeyen'], ['permit', 'İzinli']];
    var appDocs = (typeof docs !== 'undefined' && Array.isArray(docs)) ? docs : [];
    var wOf = {}; ((typeof dates !== 'undefined' && Array.isArray(dates)) ? dates : []).forEach(function (x) { wOf[x.str] = !!x.isW; });
    var places = (typeof activePlaces !== 'undefined' && Array.isArray(activePlaces)) ? activePlaces.slice() : [];
    if (typeof refakatciMode !== 'undefined' && refakatciMode) places.push('Refakatçi');
    // Hafta sonu: uygulamanın kendi hesabı (cumartesi/pazar veya 1. Ayarlar'daki tatil listesi; resmî tatil oradan
    // kaldırıldıysa hafta içi). Uygulama döneminin dışındaki günlerde aynı kural tatil listesi ve resmî tatillerle uygulanır.
    /* global holidays, isDefaultTurkeyHoliday */
    var isWeekend = function (ds) {
      if (Object.prototype.hasOwnProperty.call(wOf, ds)) return wOf[ds];
      var g = new Date(ds + 'T00:00:00').getDay(); if (g === 0 || g === 6) return true;
      try { if (typeof holidays !== 'undefined' && holidays && holidays.has(ds)) return true; } catch (e) {}
      try { if (typeof isDefaultTurkeyHoliday === 'function' && isDefaultTurkeyHoliday(ds)) return true; } catch (e) {}
      return false;
    };
    // İstenen günler tek tek, hafta içi/sonu kısaltmasıyla: "3 Mart H.İ, 6 Mart H.S"
    var wantedText = function (marks) {
      var ds = Object.keys(marks).filter(function (k) { return marks[k] === 'wanted'; }).sort();
      if (!ds.length) return '';
      return 'İstenen: ' + ds.map(function (k) {
        return parseInt(k.slice(8, 10), 10) + ' ' + C.TR_MONTHS[parseInt(k.slice(5, 7), 10) - 1] + ' ' + (isWeekend(k) ? 'H.S' : 'H.İ');
      }).join(', ');
    };
    var cloudDuty = {};
    var cp = (S.defs && S.defs.duty_targets && S.defs.duty_targets.people) || {};
    Object.keys(cp).forEach(function (n) { cloudDuty[lc(n)] = cp[n]; });
    // Nöbeti olmayan (tutacağı nöbet sayısı 0) asistanlar çıktıya alınmaz; hiç nöbet bilgisi yoksa liste olduğu gibi kalır
    var dutyTotal = function (r) {
      var t = cloudDuty[lc(r.full_name)];
      if (!t) { var d = appDocs.find(function (x) { return x && lc(x.name) === lc(r.full_name); }); if (d) t = dutySnapshotOf([d])[d.name]; }
      return t ? Object.keys(t).reduce(function (sum, k) { return sum + (+(t[k] || [])[0] || 0) + (+(t[k] || [])[1] || 0); }, 0) : 0;
    };
    var withDuty = rows.filter(function (r) { return dutyTotal(r) > 0; });
    if (withDuty.length) rows = withDuty;
    var sep = function () { return { t: ' · ', c: COL.sep }; };
    var countText = function (wd, we) { return [wd ? wd + ' hafta içi' : '', we ? we + ' hafta sonu' : ''].filter(Boolean).join(', '); };
    // Bir kişinin hücresi: satırlar ve her satırda renkli parçalar
    var linesOf = function (r) {
      var L = [];
      if (!r.message_id) L.push({ parts: [{ t: '(istek göndermedi)', c: COL.none, i: true }] });
      else {
        var marks = r.marks || {}, cal = [];
        TYPES.forEach(function (ty) {
          var sub = {}; Object.keys(marks).forEach(function (ds) { if (marks[ds] === ty[0]) sub[ds] = ty[0]; });
          var txt = ty[0] === 'wanted' ? wantedText(sub) : C.marksText(sub); if (!txt) return;
          if (cal.length) cal.push(sep());
          cal.push({ t: txt, c: COL[ty[0]] });
        });
        if (cal.length) L.push({ parts: [{ t: 'Takvim: ', c: COL.label, b: true }].concat(cal) });
        String(msgBody(r) || '').trim().split(/\r?\n/).forEach(function (ln) { if (ln.trim()) L.push({ parts: [{ t: ln, c: COL.body }] }); });
        // (İstenen / istenmeyen / izinli gün sayıları satırı çıktıda gösterilmez — kullanıcı kararı 2026-12-04)
      }
      // Tutacağı nöbet (2. Asistanlar; önce Supabase'teki ortak kopya)
      var t = cloudDuty[lc(r.full_name)];
      if (!t) { var d = appDocs.find(function (x) { return x && lc(x.name) === lc(r.full_name); }); if (d) t = dutySnapshotOf([d])[d.name]; }
      if (t) {
        var keys = Object.keys(t).sort(function (a, b) { var ia = places.indexOf(a), ib = places.indexOf(b); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
        var q = keys.map(function (pl) {
          var w = +(t[pl] || [])[0] || 0, e = +(t[pl] || [])[1] || 0;
          if (!w && !e) return '';
          return pl + ' ' + [w ? w + ' hafta içi' : '', e ? e + ' hafta sonu' : ''].filter(Boolean).join(', ');
        }).filter(Boolean);
        if (q.length) L.push({ small: true, parts: [{ t: 'Tutacağı nöbet: ', c: COL.duty, b: true }, { t: q.join('; '), c: COL.duty }] });
      }
      return L;
    };
    var spanHtml = function (pt) {
      return '<span style="color:' + pt.c + (pt.b ? ';font-weight:bold' : '') + (pt.i ? ';font-style:italic' : '') + '">' + esc(pt.t) + '</span>';
    };
    var cellHtml = function (r) {
      return linesOf(r).map(function (ln) { return '<div class="' + (ln.small ? 's' : 'l') + '">' + ln.parts.map(spanHtml).join('') + '</div>'; }).join('');
    };
    var fname = (p.title + ' - Asistan İstekleri').replace(/[\\/:*?"<>|]+/g, ' ').trim();
    var tableHtml = function (forWord) {
      return '<table' + (forWord ? ' width="100%" border="1" cellspacing="0" cellpadding="3"' : '') + '><colgroup><col style="width:6%"><col style="width:23%"><col style="width:71%"></colgroup>' +
        '<thead><tr><th class="n">No</th><th>Ad Soyad</th><th>İstek Mesajı</th></tr></thead><tbody>' +
        rows.map(function (r, i) { return '<tr><td class="n">' + (i + 1) + '</td><td class="nm"' + (forWord ? ' style="font-size:9pt;font-weight:bold"' : '') + '>' + esc(r.full_name) + '</td><td class="m">' + cellHtml(r) + '</td></tr>'; }).join('') +
        '</tbody></table>';
    };
    var css = 'html,body{-webkit-text-size-adjust:none!important;text-size-adjust:none!important}h1,th,td,div,span{max-height:999999px}' + // iPhone ve Android yazıyı kendiliğinden büyütmesin
      'body{font-family:Arial,Helvetica,sans-serif;margin:0;color:#000;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
      'h1{font-size:9pt;margin:0 0 2mm;color:' + COL.head + '}' +
      'table{width:calc(100% - 1mm);table-layout:fixed;border-collapse:collapse;font-size:8.5pt}' +
      'thead{display:table-header-group}tr{page-break-inside:avoid}' +
      'th,td{border:0.3mm solid #94a3b8;padding:0.6mm 1.5mm;text-align:left;vertical-align:top;overflow-wrap:anywhere;word-wrap:break-word;line-height:1.25}' +
      'th{background:' + COL.headBg + ';color:' + COL.head + '}th.n,td.n{text-align:center;padding-left:0.5mm;padding-right:0.5mm}td.n{color:' + COL.no + '}' +
      'td.nm,td.m .l,td.m .s{font-size:9pt}td.nm{color:' + COL.name + ';font-weight:bold}.s{font-style:italic;margin-top:0.4mm}';
    if (kind === 'archive') return { html: '<h1>' + esc(title) + '</h1>' + tableHtml(false), css: css };
    if (kind === 'print') { printDoc(title, css, '<h1>' + esc(title) + '</h1>' + tableHtml(false), { pdf: function () { return msgExport('pdfobj'); }, fname: fname }); return; }
    if (kind === 'word') {
      var doc = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">' +
        '<head><meta charset="utf-8"><title>' + esc(title) + '</title><style>@page WordSection1{size:21cm 29.7cm;margin:1cm}div.WordSection1{page:WordSection1}' +
        'body{font-family:Arial;font-size:8.5pt}h1{font-size:9pt;margin:0 0 4pt;color:' + COL.head + '}table{border-collapse:collapse;width:100%;table-layout:fixed}' +
        'th,td{border:0.5pt solid #94a3b8;padding:1pt 3pt;vertical-align:top;font-size:8.5pt;mso-line-height-rule:exactly;line-height:10pt}' +
        'th{background:' + COL.headBg + ';color:' + COL.head + '}th.n,td.n{text-align:center}td.n{color:' + COL.no + '}td.nm{color:' + COL.name + ';font-weight:bold;font-size:9pt}div.l{font-size:9pt}' +
        'tr{page-break-inside:avoid}div.s{font-size:9pt;font-style:italic;margin-top:1pt}</style></head>' +
        '<body><div class="WordSection1"><h1>' + esc(title) + '</h1>' + tableHtml(true) + '</div></body></html>';
      deliverFile(new Blob(['\ufeff', doc], { type: 'application/msword' }), fname + '.doc', 'application/msword');
      return;
    }
    if (kind === 'pdf' || kind === 'pdfobj') { // pdfobj: paylaşım için PDF nesnesi döner (indirilmez)
      if (!window.pdfMake) { if (kind === 'pdfobj') return null; alertBox('PDF', 'PDF kütüphanesi yüklenemedi; internet bağlantınızı kontrol edin.'); return; }
      var pdfLine = function (ln) {
        return { text: ln.parts.map(function (pt) { return { text: pt.t, color: pt.c, bold: !!pt.b, italics: !!pt.i || !!ln.small }; }),
                 fontSize: 8.5, margin: ln.small ? [0, 1, 0, 0] : [0, 0, 0, 0] };
      };
      var hd = function (t, al) { return { text: t, bold: true, fillColor: COL.headBg, color: COL.head, alignment: al || 'left' }; };
      var body = [[hd('No', 'center'), hd('Ad Soyad'), hd('İstek Mesajı')]]
        .concat(rows.map(function (r, i) {
          return [{ text: String(i + 1), alignment: 'center', color: COL.no }, { text: r.full_name, bold: true, color: COL.name, fontSize: 8.5 },
            { stack: linesOf(r).map(pdfLine) }];
        }));
      var pdfDoc = window.pdfMake.createPdf({
        pageSize: 'A4', pageMargins: [28, 28, 28, 28],
        content: [
          { text: title, fontSize: 8.5, bold: true, color: COL.head, margin: [0, 0, 0, 6] },
          { table: { headerRows: 1, dontBreakRows: true, widths: [18, '23%', '*'], body: body },
            layout: { hLineWidth: function () { return 0.5; }, vLineWidth: function () { return 0.5; }, hLineColor: function () { return '#94a3b8'; }, vLineColor: function () { return '#94a3b8'; },
                      paddingLeft: function () { return 3; }, paddingRight: function () { return 3; }, paddingTop: function () { return 1.5; }, paddingBottom: function () { return 1.5; } } }
        ],
        defaultStyle: { fontSize: 8, lineHeight: 1.1 }
      });
      if (kind === 'pdfobj') return pdfDoc;
      if (isTouchDevice()) pdfDoc.getBlob(function (b) { deliverFile(b, fname + '.pdf', 'application/pdf'); });
      else pdfDoc.download(fname + '.pdf');
    }
  }

  // Takvim işareti olan mesajda, önceden kalmış "İstek yok." yazısı gösterilmez
  function msgBody(r) {
    var b = String(r.body || '');
    return b.trim() === 'İstek yok.' && r.marks && Object.keys(r.marks).length ? '' : b;
  }
  function renderMessageList() {
    var rows = visibleMessageRows();
    var el = $('ncMsgList'); if (!el) return;
    el.innerHTML = rows.length ? rows.map(function (r) {
      if (!r.message_id) return '<div class="nc-msg none"><div class="nc-msg-head"><b>' + esc(r.full_name) + '</b><span class="nc-badge amber">İstek göndermedi</span></div></div>';
      var mt = C.marksText(r.marks);
      return '<div class="nc-msg"><div class="nc-msg-head"><b>' + esc(r.full_name) + '</b>' + (r.is_active ? '' : '<span class="nc-badge gray">Pasif</span>') +
        '<span class="nc-muted">' + esc(C.fmtDateTime(r.updated_at)) + (r.edit_count ? ' · ' + r.edit_count + ' kez düzenlendi (ilk: ' + esc(C.fmtDateTime(r.created_at)) + ')' : '') + '</span>' +
        '<button class="nc-copy" title="Kopyala" onclick="NobetCloud.copyMsg(\'' + r.message_id + '\')"><i class="fas fa-copy"></i></button></div>' +
        (mt ? '<div class="nc-msg-marks"><i class="fas fa-calendar-check"></i> ' + esc(mt) + '</div>' : '') +
        (msgBody(r).trim() ? '<div class="nc-msg-body">' + esc(msgBody(r)) + '</div>' : '') + '</div>';
    }).join('') : '<div class="nc-empty">Sonuç yok.</div>';
  }
  function periodForm(p, after) {
    var sd = (p && p.start_date) || ($('startDate') && $('startDate').value) || '';
    var ed = (p && p.end_date) || ($('endDate') && $('endDate').value) || '';
    var title = (p && p.title) || (typeof window.getFormattedMonthYear === 'function' && sd ? window.getFormattedMonthYear() : '');
    ensureModal('ncEditModal', '<div class="modal-content nc-modal-sm">' +
      '<div class="modal-header"><h2><i class="fas fa-calendar-alt" style="color:var(--primary)"></i> ' + (p ? 'Dönemi Düzenle' : 'Yeni Nöbet Dönemi') + '</h2><span class="close-modal" onclick="NobetCloud.close(\'ncEditModal\')">&times;</span></div>' +
      '<label class="nc-label">Dönem adı</label><input class="nc-input" id="ncPTitle" value="' + esc(title) + '" placeholder="ör. Aralık 2026">' +
      '<label class="nc-label">Başlangıç tarihi</label><input class="nc-input" type="date" id="ncPStart" value="' + esc(sd) + '" onclick="try{this.showPicker()}catch(e){}">' +
      '<label class="nc-label">Bitiş tarihi</label><input class="nc-input" type="date" id="ncPEnd" value="' + esc(ed) + '" onclick="try{this.showPicker()}catch(e){}">' +
      '<div id="ncPErr" class="nc-err"></div>' +
      '<div class="nc-row-end"><button class="btn btn-ghost nc-ghost" onclick="NobetCloud.close(\'ncEditModal\')">Vazgeç</button><button class="btn btn-primary" id="ncPSave">' + (p ? 'Kaydet' : 'Oluştur ve Aç') + '</button></div></div>');
    // Başlangıç tarihi seçilince bitiş tarihi o ayın son günü, dönem adı "<Ay> <Yıl>" olur.
    // Kullanıcı bitiş tarihini ya da adı elle değiştirdiyse o alan artık kendiliğinden değişmez.
    var AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
    var manual = { t: false, e: false };
    $('ncPTitle').oninput = function () { manual.t = true; };
    $('ncPEnd').oninput = $('ncPEnd').onchange = function () { manual.e = true; };
    $('ncPStart').onchange = $('ncPStart').oninput = function () {
      var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(this.value || ''); if (!m) return;
      var y = +m[1], mo = +m[2], last = new Date(y, mo, 0).getDate();
      if (!manual.e) $('ncPEnd').value = m[1] + '-' + m[2] + '-' + String(last).padStart(2, '0');
      if (!manual.t) $('ncPTitle').value = AYLAR[mo - 1] + ' ' + y;
      $('ncPErr').textContent = '';
    };
    $('ncPSave').onclick = async function () {
      var t = $('ncPTitle').value.trim(), s = $('ncPStart').value, e = $('ncPEnd').value;
      if (!t || !s || !e) { $('ncPErr').textContent = 'Tüm alanları doldurun.'; return; }
      if (e < s) { $('ncPErr').textContent = 'Bitiş tarihi başlangıçtan önce olamaz.'; return; }
      if (!p) { // yeni dönem hemen açılır: önce onay
        var on = await staffNotifyOn('staff_period_open');
        confirmBox('Dönemi Aç', '"' + t + '" oluşturulup açılacak. Personel bu döneme istek ve mesaj gönderebilir.' + periodOpenNotifyNote(on) + ' Onaylıyor musunuz?', function () { savePeriodNow(t, s, e); });
        return;
      }
      savePeriodNow(t, s, e);
    };
    var savePeriodNow = async function (t, s, e) {
      var c = C.getClient();
      var r = p ? await c.from('request_periods').update({ title: t, start_date: s, end_date: e }).eq('id', p.id).eq('version', p.version).select()
                : await c.from('request_periods').insert({ title: t, start_date: s, end_date: e, is_open: true }).select();
      if (r.error) { $('ncPErr').textContent = C.friendlyError(r.error); return; }
      if (!r.data || !r.data.length) { $('ncPErr').textContent = 'Dönem başka bir oturumda değiştirildi; pencereyi kapatıp tekrar deneyin.'; return; }
      NobetCloud.close('ncEditModal'); toast(p ? 'Dönem güncellendi' : 'Dönem oluşturuldu ve açıldı', 'ok');
      S.quickPeriods = null;
      if (typeof after === 'function') after();
      if ($('ncMsgBody')) loadPeriods(r.data[0].id);
    };
    show('ncEditModal');
  }
  // Dönem açılınca (Bildirim Ayarları'nda açıksa) asistanlara "Nöbet istekleri açıldı" bildirimi gider; onay penceresinde söylenir
  function periodOpenNotifyNote(on) {
    return on ? ' Bildirim Ayarları\'na göre bildirimleri açık asistanlara "Nöbet istekleri açıldı" bildirimi gidecek.' : ' Bildirim Ayarları\'nda bu bildirim kapalı; kimseye bildirim gitmez.';
  }
  function togglePeriod() {
    var p = S.msg.periods.find(function (x) { return x.id === S.msg.periodId; }); if (!p) return;
    var go = async function () {
      var r = await C.getClient().from('request_periods').update({ is_open: !p.is_open }).eq('id', p.id).eq('version', p.version).select();
      if (r.error) alertBox('İşlem yapılamadı', C.friendlyError(r.error));
      else if (!r.data.length) alertBox('Çakışma', 'Dönem başka bir oturumda değiştirildi; güncel hâli yüklendi.');
      else toast(p.is_open ? 'Dönem kapatıldı' : 'Dönem açıldı', 'ok');
      S.quickPeriods = null;
      loadPeriods(p.id);
    };
    if (p.is_open) confirmBox('Dönemi Kapat', '"' + p.title + '" kapatılacak. Personel bu döneme mesaj yazamaz ve kendi mesajı personel ekranından kalkar. Mesajlar silinmez; burada "Eski Dönem Mesajları" altında saklanır. Dönemi tekrar açabilirsiniz.', go);
    else staffNotifyOn('staff_period_open').then(function (on) { confirmBox('Dönemi Aç', '"' + p.title + '" açılacak. Personel bu döneme istek ve mesaj gönderebilir.' + periodOpenNotifyNote(on) + ' Onaylıyor musunuz?', go); });
  }
  function copyMsg(id) {
    var r = S.msg.rows.find(function (x) { return x.message_id === id; }); if (!r) return;
    var mt = C.marksText(r.marks);
    navigator.clipboard.writeText(r.full_name + ':\n' + (mt ? 'Takvim: ' + mt + '\n' : '') + msgBody(r)).then(function () { toast('Kopyalandı', 'ok'); });
  }

  // ------------------------------------------------------------------ arayüz iskeleti
  function injectCss() {
    if ($('ncStyles')) return;
    var st = document.createElement('style'); st.id = 'ncStyles';
    st.textContent = [
      '.nc-admin-btn{background:rgba(255,255,255,.1);color:#fff;border:none;border-radius:20px;padding:5px 12px;font-weight:400;font-size:.85rem;font-family:inherit;line-height:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:.2s}',
      '.nc-admin-btn:hover{background:rgba(255,255,255,.2)}',
      '.nc-login-btn{background:transparent;color:rgba(255,255,255,.55);border:1px solid rgba(255,255,255,.25);border-radius:50%;width:30px;height:30px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:.8rem}',
      '.nc-login-btn:hover{color:#fff;border-color:#fff}',
      '.header>div:last-child{flex-wrap:wrap;justify-content:flex-end}',
      '@media (max-width:640px){.header{flex-wrap:wrap;gap:10px}.header>div:last-child{width:100%;justify-content:flex-start}}',
      // Telefon: liste satırları iki satıra bölünür (üstte ad, altta durum ve düğmeler); araç çubukları alt satıra iner
      '@media (max-width:760px){.nc-item{flex-wrap:wrap;row-gap:6px}.nc-item .nc-name{flex:1 1 150px;min-width:150px}.nc-item .nc-actions{flex-wrap:wrap;justify-content:flex-end}' +
        '.nc-toolbar{flex-wrap:wrap}.nc-toolbar .nc-input{flex:1 1 180px;min-width:0}.nc-tabs .nc-tab{padding:6px 10px;font-size:.78rem}.nc-subtab{font-size:.74rem;padding:5px 9px}' +
        '.nc-period{flex-wrap:wrap;gap:8px}.nc-msg-head{flex-wrap:wrap}.nc-table{font-size:.75rem}.nc-imp-sec ul{padding-left:14px}}',
      '.nc-overlay .modal-content{box-sizing:border-box}',
      // Katman sırası: Admin Paneli < paneldeki alt pencereler < uygulamanın onay/uyarı pencereleri
      '#ncAdminModal{z-index:1000}#ncMsgModal{z-index:1050}',
      '.nc-chip{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:16px;padding:5px 12px;font-weight:700;font-size:.82rem;cursor:pointer}',
      '.nc-chip.active{background:var(--primary,#0f172a);color:#fff;border-color:var(--primary,#0f172a)}.nc-chip.green.active{background:#166534;border-color:#166534}.nc-chip.amber.active{background:#b45309;border-color:#b45309}',
      'input[type=date].nc-input{cursor:pointer}',
      '#ncLoginModal,#ncEditModal,#ncCodesModal,#ncNewPwModal,#ncAccModal,#ncImportModal{z-index:1100}',
      '.nc-copylink{background:#fff;border:1px solid #cbd5e1;border-radius:6px;width:26px;height:26px;cursor:pointer;color:#2563eb;display:inline-flex;align-items:center;justify-content:center}.nc-copylink:hover{background:#eff6ff}.nc-red{background:#dc2626;color:#fff}.nc-red:hover{background:#b91c1c}.nc-subbox{background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:8px}.nc-choose{margin-top:4px;color:#92400e;background:#fffbeb;border-radius:6px;padding:3px 6px;font-size:.8rem}.nc-msg-marks{margin-top:6px;font-size:.85rem;color:#1e3a8a;background:#eff6ff;border-radius:6px;padding:4px 8px}.nc-pdel{color:#b91c1c}.nc-msgsec{border-top:1px solid #e2e8f0;margin-top:6px;padding-top:10px}',
      '#generalConfirmModal,#generalAlertModal{z-index:100004}',
      '.nc-modal-lg{width:980px!important;max-width:96%!important;max-height:90vh!important;padding:22px!important}',
      '.nc-modal-sm{width:440px!important;max-width:94%!important;padding:22px!important}',
      '.nc-head-right{display:flex;align-items:center;gap:14px}',
      '.nc-jkx{gap:4px}.nc-jkx button{border:none;background:transparent;color:#94a3b8;cursor:pointer;padding:0 2px}.nc-jkx button:hover{color:#dc2626}' +
      '.nc-bell{border:1px solid #cbd5e1;background:#fff;color:#475569;border-radius:16px;padding:4px 10px;font-size:.78rem;font-weight:700;cursor:pointer;white-space:nowrap}.nc-bell.on{background:#ecfdf5;border-color:#86efac;color:#15803d}',
      '.nc-sync{font-size:.78rem;color:#475569;display:inline-flex;align-items:center;gap:6px}.nc-dot{width:9px;height:9px;border-radius:50%;display:inline-block}',
      '.nc-tabs{margin:-8px 0 16px;border-bottom:1px solid #e2e8f0;padding-bottom:10px}',
      '.nc-tabrow,.nc-subtabs{display:flex;gap:6px;flex-wrap:wrap}',
      '.nc-subtabs{margin-top:10px;padding:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px}',
      '.nc-subtab{background:#fff;border:1px solid #cbd5e1;color:#334155;border-radius:16px;padding:5px 11px;font-weight:600;font-size:.78rem;cursor:pointer}',
      '.nc-subtab.active{background:#334155;color:#fff;border-color:#334155}',
      '.nc-tab{background:#f1f5f9;border:1px solid #e2e8f0;color:#334155;border-radius:20px;padding:6px 12px;font-weight:700;font-size:.82rem;cursor:pointer}',
      '.nc-tab.active{background:var(--primary,#0f172a);color:#fff;border-color:var(--primary,#0f172a)}',
      '.nc-tab.nc-tab-red{background:#dc2626;border-color:#dc2626;color:#fff}.nc-tab.nc-tab-red.active{background:#991b1b;border-color:#7f1d1d;box-shadow:0 0 0 2px #fecaca}',
      '.nc-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px}',
      '.nc-input{padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px;font-size:.9rem;flex:1 1 220px;min-width:0;box-sizing:border-box;width:100%}',
      '.nc-select{flex:0 1 auto;width:auto}',
      '.nc-label{display:block;font-size:.8rem;font-weight:700;color:#475569;margin:10px 0 4px}',
      '.nc-check{display:inline-flex;align-items:center;gap:6px;font-size:.85rem;color:#334155;margin:10px 0;cursor:pointer;white-space:nowrap}',
      '.nc-check input{width:auto!important;margin:0;flex:0 0 auto}',
      '.nc-err{color:#b91c1c;font-size:.85rem;min-height:1.1em;margin:6px 0}',
      '.nc-row-end{display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}',
      '.nc-ghost{background:#f1f5f9!important;color:#334155!important;border:1px solid #cbd5e1!important}',
      '.nc-h3{font-size:.95rem;color:#1e293b;margin:18px 0 6px;display:flex;align-items:center;gap:8px}',
      '.nc-count{background:#e2e8f0;border-radius:10px;padding:1px 8px;font-size:.75rem}',
      '.nc-hint{font-size:.8rem;color:#64748b;margin:4px 0 10px}',
      '.nc-muted{font-size:.8rem;color:#64748b}',
      '.nc-list{display:flex;flex-direction:column;gap:5px}',
      '.nc-item{display:flex;align-items:center;gap:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:7px 9px;min-height:38px}',
      '.nc-item.inactive{opacity:.75;background:#f1f5f9}',
      '.nc-item.dragging{opacity:.4}.nc-item.drop-target{border-color:var(--accent,#3b82f6);box-shadow:0 0 0 2px rgba(59,130,246,.25)}',
      '.nc-handle{cursor:grab;color:#94a3b8;padding:0 2px}',
      '.nc-arrows{display:inline-flex;gap:2px}.nc-arrows button,.nc-actions button,.nc-copy{background:#fff;border:1px solid #e2e8f0;border-radius:6px;width:28px;height:28px;cursor:pointer;color:#475569;display:inline-flex;align-items:center;justify-content:center}',
      '.nc-arrows button:disabled{opacity:.3;cursor:default}',
      '.nc-actions{margin-left:auto;display:inline-flex;gap:4px;align-items:center}.nc-actions .warn{color:#b45309}.nc-actions .ok{color:#15803d}.nc-actions .danger{color:#b91c1c}',
      '.nc-period-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-left:auto}',
      '.nc-pedit{background:#fff;border:1px solid #cbd5e1;border-radius:6px;width:30px;height:30px;cursor:pointer;color:#475569}',
      '.nc-senlv{flex:0 0 26px;height:26px;border-radius:50%;background:#0f172a;color:#fff;font-weight:800;font-size:.78rem;display:inline-flex;align-items:center;justify-content:center}.nc-sen.tied{border-left:4px solid #f59e0b}.nc-sen.tied .nc-senlv{background:#f59e0b}',
      '.nc-imp-sec{border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;margin:10px 0;background:#fff}.nc-imp-sec h4{margin:0 0 6px;font-size:.88rem}.nc-imp-sec ul{margin:0;padding-left:18px;font-size:.82rem;color:#334155}.nc-imp-sec li{margin:3px 0}',
      '.nc-tie{border-top:1px dashed #e2e8f0;padding:8px 0;font-size:.84rem}.nc-tie:first-of-type{border-top:none}.nc-tie-opts{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.nc-tie-opts label{display:inline-flex;align-items:center;gap:5px;border:1px solid #cbd5e1;border-radius:8px;padding:5px 9px;cursor:pointer;background:#f8fafc}.nc-tie-opts label.on{background:#0f172a;color:#fff;border-color:#0f172a}',
      '.nc-oldbox{border:1px solid #e2e8f0;background:#f8fafc;border-radius:12px;padding:10px;margin:0 0 12px}.nc-oldtitle{font-weight:800;font-size:.85rem;color:#334155;margin-bottom:8px}.nc-oldtitle .nc-muted{font-weight:500}',
      '.btn.nc-yellow{background:#facc15;border:1px solid #eab308;color:#422006;font-weight:700}.btn.nc-yellow:hover{background:#eab308}',
      '.nc-oldbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}.nc-oldsel-del{padding:6px 12px;font-size:.8rem}.nc-oldsel-del:disabled{opacity:.45;cursor:not-allowed}',
      '.nc-oldwrap{display:flex;align-items:stretch;gap:4px;border:1px solid transparent;border-radius:12px;padding:2px}.nc-oldwrap.sel{border-color:#fca5a5;background:#fef2f2}.nc-oldwrap>input{align-self:center;margin:0 2px;width:16px;height:16px;cursor:pointer}',
      '.nc-olddel{border:1px solid #fecaca;background:#fff;color:#dc2626;border-radius:10px;padding:0 9px;cursor:pointer}.nc-olddel:hover{background:#fee2e2}',
      '.nc-oldlist{display:flex;flex-wrap:wrap;gap:6px}.nc-oldp{display:flex;flex-direction:column;align-items:flex-start;gap:1px;background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:6px 11px;cursor:pointer;font-size:.8rem;color:#334155;text-align:left;max-width:100%}.nc-oldp span{font-size:.72rem;color:#64748b}.nc-oldp:hover{border-color:#64748b}.nc-oldp.active{background:#334155;border-color:#334155;color:#fff}.nc-oldp.active span{color:#cbd5e1}',
      '.nc-ptoggle{border:none;border-radius:8px;padding:7px 14px;font-weight:700;font-size:.85rem;color:#fff;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:6px}.nc-ptoggle.close{background:#d97706}.nc-ptoggle.open{background:#16a34a}.nc-ptoggle:hover{filter:brightness(.95)}',
      '.nc-name{font-weight:600;color:#0f172a;display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere}.nc-name small{font-weight:400;color:#64748b;font-size:.75rem}',
      '.nc-lock{color:#94a3b8;font-size:.75rem}',
      '.nc-rank{font-weight:800;color:var(--primary,#0f172a);width:22px;text-align:center}',
      '.btn.nc-gray{background:#e2e8f0;color:#334155}.btn.nc-gray:hover{background:#cbd5e1}',
      '#ncPanelBody .btn:disabled,#ncGenModal .btn:disabled{opacity:.45;cursor:not-allowed;filter:grayscale(.3)}',
      '.nc-sen2{display:flex;flex-direction:column}.nc-sen-row{display:flex;align-items:center;gap:8px;border:1px solid #e2e8f0;border-radius:12px;padding:8px 10px;background:#fff}',
      '.nc-sen-row.drop-target{border-color:#2563eb;background:#eff6ff}.nc-sen-chips{display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1;min-width:0}',
      '.nc-sen-chip{display:inline-flex;align-items:center;gap:7px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:999px;padding:7px 12px;font-weight:600;color:#0f172a;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}',
      '.nc-sen-chip:hover{border-color:#94a3b8;background:#f1f5f9}.nc-sen-chip.drop-target{border-color:#2563eb;background:#dbeafe}.nc-sen-chip.dragging{opacity:.35}',
      '.nc-sen-eq{color:#dc2626;font-size:1.7rem;font-weight:900;line-height:.8;margin:0 0 0 18px}.nc-sen-x{border:none;background:none;color:#94a3b8;cursor:pointer;font-size:1.1rem;line-height:1;padding:0 0 0 2px}.nc-sen-x:hover{color:#dc2626}',
      '.nc-sen-gap{min-height:12px;border-radius:8px;display:flex;justify-content:center;align-items:center;margin:2px 0}.nc-sen-gap.drop-target{min-height:30px;background:#dbeafe;outline:2px dashed #2563eb}',
      '.nc-sen-merge{border:none;background:#fee2e2;color:#dc2626;font-weight:900;border-radius:8px;padding:0 12px;font-size:1rem;cursor:pointer;line-height:20px}.nc-sen-merge:hover{background:#fecaca}',
      '.nc-sen-ghost{position:fixed;z-index:99999;pointer-events:none;transform:translate(-50%,-50%);box-shadow:0 10px 24px rgba(0,0,0,.25);background:#fff;cursor:grabbing}',
      '.nc-archit{display:inline-flex;align-items:center;gap:4px}.nc-archit input{width:16px;height:16px}',
      '.nc-arch-top{display:flex;justify-content:flex-end;align-items:center;gap:10px;margin-bottom:10px}.nc-arch-info{position:relative;display:inline-flex}',
      '.nc-arch-i{width:32px;height:32px;border-radius:50%;border:1px solid #cbd5e1;background:#fff;color:#2563eb;font:italic 700 1.15rem Georgia,"Times New Roman",serif;cursor:pointer;line-height:1}',
      '.nc-arch-i:hover{background:#eff6ff;border-color:#93c5fd}',
      '.nc-arch-tip{display:none;position:fixed;width:min(360px,82vw);background:#0f172a;color:#f8fafc;border-radius:10px;padding:12px 32px 12px 14px;font-size:.84rem;line-height:1.5;z-index:60;box-shadow:0 10px 25px rgba(0,0,0,.25);text-align:left}',
      '.nc-arch-tip.open{display:block}@media (hover:hover){.nc-arch-info:hover .nc-arch-tip{display:block}.nc-arch-tipx{display:none}}',
      '.nc-arch-tipx{position:absolute;top:4px;right:8px;border:none;background:none;color:#cbd5e1;font-size:1.3rem;cursor:pointer;line-height:1}',
      '.nc-notify-home{display:flex;flex-direction:column;gap:12px}',
      '.nc-pc-modal{max-width:min(1200px,96vw);width:96vw}',
      '.nc-pc-wrap{overflow:auto;max-height:62vh;border:1px solid #e2e8f0;border-radius:10px;-webkit-overflow-scrolling:touch}',
      '.nc-pc-table{border-collapse:separate;border-spacing:0;font-size:.85rem;min-width:100%}',
      '.nc-pc-table th,.nc-pc-table td{border-bottom:1px solid #e2e8f0;border-right:1px solid #e2e8f0;padding:4px;text-align:center;white-space:nowrap}',
      '.nc-pc-table thead th{position:sticky;top:0;background:#f1f5f9;z-index:2;font-weight:700;padding:8px 6px;color:#0f172a}',
      '.nc-pc-table .nc-pc-name{position:sticky;left:0;background:#fff;z-index:1;text-align:left;font-weight:600;padding:4px 10px;max-width:180px;overflow:hidden;text-overflow:ellipsis}',
      '.nc-pc-table thead .nc-pc-name{z-index:3;background:#f1f5f9}.nc-pc-table tbody tr:hover td,.nc-pc-table tbody tr:hover .nc-pc-name{background:#f8fafc}',
      '.nc-pc-nm{display:inline}.nc-pc-ten{position:relative;display:table;color:#dc2626;font-style:italic;font-weight:400;font-size:.74rem;cursor:pointer;line-height:1.2}',
      '.nc-pc-ten.empty{color:#94a3b8}.nc-pc-ten:hover{text-decoration:underline}button.nc-pc-ten{background:none;border:0;padding:2px 0;margin:0;text-align:left;font-family:inherit;min-height:22px}',
      '.nc-multi{border:1px solid #cbd5e1;background:#fff;color:#64748b;border-radius:999px;padding:3px 10px;font-size:.74rem;font-weight:600;cursor:pointer;margin-left:6px;white-space:nowrap}.nc-multi:hover{border-color:#0ea5e9;color:#0369a1}',
      '.nc-multi.on{background:#e0f2fe;border-color:#0ea5e9;color:#0369a1}.nc-multi.on b{color:#0369a1}',
      '.nc-dp-bar{display:flex;gap:6px;align-items:center;margin-bottom:8px}.nc-dp-sel{flex:1;min-width:0;padding:6px 8px}.nc-dp-grid{gap:4px}',
      '.nc-dp-day{border:1px solid #e2e8f0;background:#fff;border-radius:8px;min-height:40px;font:inherit;font-weight:700;cursor:pointer;color:#0f172a}.nc-dp-day:hover{border-color:var(--primary)}',
      '.nc-dp-day.today{border-color:#0ea5e9;color:#0369a1}.nc-dp-day.sel{background:var(--primary);border-color:var(--primary);color:#fff}',
      '.nc-icap-modal{width:780px!important;max-width:97%!important}.nc-icap-cov{border:1px solid #99f6e4;background:#f0fdfa;color:#115e59;border-radius:10px;padding:8px 12px;margin:0 0 10px;font-size:.9rem}',
      '.nc-icap-cov.warn{border-color:#fcd34d;background:#fffbeb;color:#92400e}.nc-icap-cov.bad{border-color:#fca5a5;background:#fef2f2;color:#991b1b}',
      '.nc-icap-fl,.nc-icap-wl{display:flex;flex-direction:column;gap:5px}.nc-icap-f,.nc-icap-w{display:flex;gap:6px;align-items:center;flex-wrap:wrap;border:1px solid #e2e8f0;border-radius:10px;padding:5px 8px;background:#fff}',
      '.nc-icap-f .nc-input,.nc-icap-w .nc-input{padding:5px 8px;margin:0}.nc-icap-f input.nc-input{flex:1;min-width:150px}.nc-icap-title{width:auto;max-width:150px}',
      '.nc-icap-w select.nc-input{flex:1;min-width:170px}.nc-icap-dt{font-weight:700;font-size:.88rem;min-width:170px;color:#0f172a}.nc-icap-dt em{color:#0f766e;font-style:normal;font-size:.75rem;margin-left:4px}',
      '.nc-icap-w.now{border-color:#0f766e;background:#f0fdfa}.nc-icap-w.empty{border-color:#fca5a5}.nc-icap-raw{color:#64748b;font-style:italic;min-width:120px}.nc-icap-imp{border:1px dashed #0f766e;background:#f8fffd;border-radius:12px;padding:10px 12px;margin:8px 0}',
      '.nc-icap-warn{border:1px solid #fca5a5;background:#fef2f2;color:#991b1b;border-radius:10px;padding:10px 12px;margin:10px 0;font-size:.92rem;line-height:1.5}.nc-icap-addbtn{margin-left:6px;padding:4px 10px;font-size:.85rem}',
      '.nc-pc-table .nc-pc-tot{position:sticky;right:0;background:#fef3c7;font-weight:800;min-width:56px;z-index:1}.nc-pc-table thead .nc-pc-tot{z-index:3;background:#fde68a}',
      '.nc-pc-exp{display:inline-flex;flex-wrap:wrap;gap:6px;margin-left:auto}',
      '.nc-pc-cols{display:flex;flex-direction:column;gap:4px}.nc-pc-colrow{display:flex;align-items:center;gap:8px;border:1px solid #e2e8f0;border-radius:8px;padding:5px 8px}',
      '.nc-pc-colrow label{flex:1;display:flex;align-items:center;gap:6px;flex-wrap:wrap;cursor:pointer}.nc-pc-colrow small{color:#64748b}.nc-pc-colrow.off{background:#f8fafc;color:#94a3b8}.nc-pc-colrow.off b{text-decoration:line-through}',
      '.nc-pc-mv{display:flex;justify-content:center;gap:2px;margin-top:3px}.nc-pc-mv button{border:1px solid #cbd5e1;background:#fff;border-radius:5px;color:#475569;cursor:pointer;padding:1px 6px;font-size:.65rem;line-height:1.4}',
      '.nc-pc-mv button:hover:not(:disabled){background:#e0f2fe;color:#0369a1}.nc-pc-mv button:disabled,.nc-pc-pen:disabled{opacity:.3;cursor:default}',
      '.nc-pc-colrow input[type=checkbox],.nc-pc-chip input[type=checkbox]{width:16px;height:16px;margin:0;flex:none}.nc-pc-chip.on{background:#dbeafe;border-color:#60a5fa}',
      '.nc-pc-grip{display:inline-flex;align-items:center;justify-content:center;color:#94a3b8;cursor:grab;touch-action:none;padding:2px 5px;font-size:.8rem}.nc-pc-grip:hover{color:#0369a1}',
      '.nc-pc-table thead th.nc-pc-dr{cursor:grab}.nc-pc-colrow.nc-pc-dr{cursor:grab}.nc-pc-dragging{opacity:.35}',
      '.nc-pc-drop-b{box-shadow:inset 3px 0 0 #0ea5e9}.nc-pc-drop-a{box-shadow:inset -3px 0 0 #0ea5e9}.nc-pc-colrow.nc-pc-drop-b{box-shadow:inset 0 3px 0 #0ea5e9}.nc-pc-colrow.nc-pc-drop-a{box-shadow:inset 0 -3px 0 #0ea5e9}',
      '.nc-pc-ghost{position:fixed;z-index:100001;pointer-events:none;transform:translate(-50%,-130%);background:#0ea5e9;color:#fff;font-weight:700;font-size:.85rem;padding:5px 10px;border-radius:8px;box-shadow:0 8px 20px rgba(0,0,0,.25);white-space:nowrap}',
      '.nc-req-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}.nc-req-tab{flex:1;min-width:140px;border:1px solid #cbd5e1;background:#f8fafc;border-radius:10px;padding:9px 10px;font-weight:600;cursor:pointer;font-size:.92rem}.nc-req-tab.on{background:#eff6ff;border-color:#3b82f6;box-shadow:0 0 0 2px #bfdbfe}',
      '.nc-req-lim{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px 10px;margin:8px 0}.nc-req-lim label{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.nc-req-lim small{color:#64748b;display:block;margin-top:4px}.nc-req-modal{width:760px!important;max-width:96%!important}.nc-req-num{width:76px!important;flex:none!important;min-width:0;padding:4px 6px!important;text-align:center}.nc-genitem.nc-req .nc-req-num{height:30px}',
      '.nc-oj-modal{width:1100px!important;max-width:97%!important}.nc-oj-status{margin:6px 0;font-size:.88rem}.nc-oj-ok{color:#15803d;font-weight:600}.nc-oj-warn{color:#b45309;font-weight:600}',
      '.nc-oj-wrap{overflow:auto;max-height:55vh;border:1px solid #e2e8f0;border-radius:10px;margin:8px 0}.nc-oj-table{border-collapse:collapse;width:100%;font-size:.85rem}.nc-oj-table th{background:#dcfce7;position:sticky;top:0;z-index:1;padding:3px}',
      '.nc-oj-table td{border-top:1px solid #f1f5f9;padding:2px}.nc-oj-table input,.nc-oj-table textarea{width:100%;min-width:84px;box-sizing:border-box;border:1px solid #e2e8f0;border-radius:6px;padding:4px 5px;font:inherit;text-align:center;background:#fff}.nc-oj-table textarea{resize:vertical;font-weight:600}',
      '.nc-milk-modal{width:640px!important;max-width:96%!important}.nc-milk-list{max-height:55vh}.nc-milk-row{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #f1f5f9;flex-wrap:wrap}.nc-milk-row.on{background:#fdf2f8}',
      '.nc-milk-nm{flex:1;display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;min-width:160px}.nc-milk-nm input{width:18px;height:18px;margin:0}.nc-milk-times{display:flex;gap:6px}',
      '.nc-gico{pointer-events:none;margin-right:4px;font-size:.85em;font-style:normal}.nc-gico.k{color:#db2777}.nc-gico.e{color:#2563eb}@media print{.nc-gico{display:none!important}}',
      '.nc-gender{border:0;background:transparent;width:26px;height:26px;border-radius:50%;cursor:pointer;font-size:1.05rem;flex:none;display:inline-flex;align-items:center;justify-content:center;margin-right:2px}.nc-gender.k{color:#db2777;background:#fdf2f8}.nc-gender.e{color:#2563eb;background:#eff6ff}.nc-gender.u{color:#94a3b8;background:#f1f5f9;font-size:.85rem}',
      '.nc-gender-warn{background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:8px;padding:8px 10px;margin:6px 0;font-size:.88rem}.nc-gender-warn a{color:#92400e;font-weight:700}.nc-gender-pick{display:flex;gap:8px}.nc-gpick{flex:1;border:2px solid #e2e8f0;background:#fff;border-radius:10px;padding:12px;font-weight:700;font-size:1rem;cursor:pointer}',
      '.nc-gpick.k{color:#db2777}.nc-gpick.e{color:#2563eb}.nc-gpick.k.sel{background:#db2777;border-color:#db2777;color:#fff}.nc-gpick.e.sel{background:#2563eb;border-color:#2563eb;color:#fff}',
      '.nc-milk-modal{width:640px!important}.nc-milk-cal{flex-basis:100%;background:#fff;border:1px solid #fbcfe8;border-radius:10px;padding:10px;margin-top:4px}.nc-milk-calbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}.nc-milk-calbar b{min-width:110px;text-align:center}',
      '.nc-milk-nav{border:1px solid #cbd5e1;background:#fff;border-radius:8px;width:30px;height:30px;cursor:pointer}.nc-milk-brush{margin-left:auto;display:flex;gap:5px;align-items:center;font-size:.85rem;color:#475569}.nc-milk-b{border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:4px 9px;font-weight:600;cursor:pointer;font-size:.82rem}',
      '.nc-milk-b.sel{background:#db2777;border-color:#db2777;color:#fff}.nc-milk-b.del.sel{background:#475569;border-color:#475569}.nc-milk-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.nc-milk-dow{text-align:center;font-size:.75rem;font-weight:700;color:#64748b}.nc-milk-dow.we{color:#cbd5e1}',
      '.nc-milk-day{border:1px solid #e2e8f0;background:#fff;border-radius:8px;min-height:44px;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer;padding:2px;font:inherit}.nc-milk-day span{font-weight:700;font-size:.9rem}.nc-milk-day small{font-size:.68rem;font-weight:700;min-height:.8rem}',
      '.nc-milk-day.we{background:#f1f5f9;color:#cbd5e1;cursor:not-allowed;border-style:dashed}.nc-milk-day.t13{background:#db2777;border-color:#db2777;color:#fff}.nc-milk-day.t15{background:#7c3aed;border-color:#7c3aed;color:#fff}',
      '.nc-milk-t{border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:5px 10px;font-weight:600;cursor:pointer;font-size:.85rem}.nc-milk-t:disabled{opacity:.35;cursor:not-allowed}.nc-milk-t.sel{background:#db2777;border-color:#db2777;color:#fff}',
      '.nc-pc-out{border:0;background:none;color:#94a3b8;cursor:pointer;padding:0 2px;margin-left:4px;font-size:.78rem;vertical-align:baseline}.nc-pc-out:hover{color:#dc2626}.nc-pc-gone{margin-top:10px}.nc-pc-gone .nc-pc-chip{cursor:pointer;margin:2px 4px 2px 0}',
      '.nc-pc-table th.nc-pc-nt{font-style:italic;font-weight:600;color:#64748b}.nc-pc-tag-nt{background:#f1f5f9;color:#64748b}',
      '.nc-pc-tag{background:#e0f2fe;color:#0369a1;border-radius:999px;padding:1px 7px;font-size:.7rem;font-weight:600}.nc-pc-del{color:#dc2626}.nc-pc-del:hover{background:#fef2f2}',
      '.nc-pc-pen{border:1px solid #cbd5e1;background:#fff;border-radius:6px;color:#2563eb;cursor:pointer;padding:4px 8px}.nc-pc-pen:hover{background:#eff6ff}',
      '.nc-pc-in{width:48px;padding:5px 2px;border:1px solid #cbd5e1;border-radius:6px;text-align:center;font:inherit;font-weight:700;color:#0f172a;background:#fff}',
      '@media (max-width:520px){.nc-pc-table .nc-pc-name{max-width:110px;padding:4px 6px;font-size:.8rem}.nc-pc-modal{width:100vw;max-width:100vw}}',
      '.nc-pc-in:focus{outline:2px solid #0ea5e9;border-color:#0ea5e9}.nc-pc-in::placeholder{color:#cbd5e1;font-weight:400}.nc-pc-in:disabled{opacity:.6}',
      '.nc-pc-months{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 10px;font-size:.85rem}',
      '.nc-pc-month,.nc-pc-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid #bae6fd;background:#f0f9ff;border-radius:999px;padding:3px 10px;cursor:pointer;font-size:.82rem}',
      '.nc-pc-month.off,.nc-pc-chip.off{background:#f8fafc;border-color:#e2e8f0;color:#94a3b8;text-decoration:line-through}',
      '.nc-pc-month input,.nc-pc-chip input{width:15px;height:15px;margin:0}.nc-pc-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.nc-pc-group{display:flex;align-items:center;gap:10px;flex-wrap:wrap;border:1px solid #e2e8f0;border-radius:10px;padding:8px 10px;margin:6px 0}.nc-pc-group .btn{margin-left:auto}',
      '.nc-notify-big{display:flex;align-items:center;gap:14px;width:100%;text-align:left;border:1px solid #cbd5e1;border-radius:14px;padding:18px 16px;background:#f8fafc;cursor:pointer;font:inherit;color:#0f172a}',
      '.nc-notify-big:hover{border-color:#94a3b8;background:#f1f5f9}',
      '.nc-notify-big>i:first-child{font-size:1.5rem;color:var(--primary);width:32px;text-align:center}',
      '.nc-notify-big span{flex:1;display:flex;flex-direction:column;gap:3px}.nc-notify-big b{font-size:1.02rem}.nc-notify-big small{color:#64748b;font-size:.8rem}',
      '.nc-notify-go{color:#94a3b8}',
      '.nc-notify-back{margin:0 0 10px}',
      '.nc-switch-all{background:#eef2ff;border-color:#c7d2fe;margin-bottom:6px}',
      '.nc-notify-h{font-size:.95rem;margin:0 0 6px;color:#0f172a;display:flex;align-items:center;gap:7px}',
      '.nc-switch-row{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;background:#f8fafc;cursor:pointer}',
      '.nc-switch-row small{color:#64748b;font-weight:400}',
      'input.nc-switch,.nc-genitem input.nc-switch{appearance:none;-webkit-appearance:none;box-sizing:border-box;width:48px;height:28px;min-width:48px;margin:0;padding:0;border:none;border-radius:999px;background:#cbd5e1;position:relative;cursor:pointer;flex:none;transition:background .2s ease;box-shadow:inset 0 1px 2px rgba(0,0,0,.12)}',
      'input.nc-switch::after{content:"";position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .2s ease}',
      'input.nc-switch:checked{background:#16a34a}input.nc-switch:checked::after{transform:translateX(20px)}',
      'input.nc-switch:focus-visible{outline:2px solid #93c5fd;outline-offset:2px}',
      '.nc-genitem.nc-req{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;align-items:center;gap:10px;padding:10px 12px}',
      '.nc-genitem.nc-req .nc-name{overflow-wrap:anywhere}',
      '@media (max-width:520px){.nc-genitem.nc-req{grid-template-columns:minmax(0,1fr) auto;row-gap:4px}.nc-genitem.nc-req .nc-badge{grid-row:2;grid-column:1;justify-self:start}.nc-genitem.nc-req input.nc-switch{grid-row:1 / span 2;grid-column:2}}',
      '.nc-idea{align-items:flex-start}.nc-idea-text{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;color:#0f172a}.nc-idea-text small{display:block;color:#94a3b8;font-size:.72rem;margin-top:3px}',
      '.nc-genlist{max-height:50vh;overflow:auto;border:1px solid #e2e8f0;border-radius:10px}.nc-genitem{display:flex;align-items:center;gap:10px;padding:9px 10px;border-bottom:1px solid #f1f5f9;cursor:pointer}',
      '.nc-genitem:hover{background:#f8fafc}.nc-genitem input{width:18px;height:18px;flex:none}.nc-genitem .nc-name{flex:1}',
      '@media (max-width:760px){.nc-toolbar .btn{flex:1 1 auto;justify-content:center}.nc-sen-row{padding:6px;gap:6px}.nc-sen-chip{padding:7px 10px;font-size:.88rem}.nc-sen-eq{font-size:1.5rem;margin-left:14px}}',
      '.nc-badge{font-size:.72rem;font-weight:700;border-radius:10px;padding:2px 8px;white-space:nowrap}.nc-badge.green{background:#dcfce7;color:#166534}.nc-badge.amber{background:#fef3c7;color:#92400e}.nc-badge.gray{background:#e2e8f0;color:#475569}.nc-badge.red{background:#fee2e2;color:#b91c1c}.nc-badge.blue{background:#dbeafe;color:#1e40af}',
      '.nc-empty{padding:14px;text-align:center;color:#64748b;font-size:.85rem;background:#f8fafc;border-radius:8px}',
      '.nc-import,.nc-info,.nc-warn{background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 14px;margin-bottom:12px;font-size:.85rem;color:#1e3a8a}',
      '.nc-warn{background:#fffbeb;border-color:#fcd34d;color:#92400e}.nc-import p{margin:6px 0}',
      '.nc-details{margin-top:16px;font-size:.85rem}.nc-details summary{cursor:pointer;color:#475569}',
      '.nc-table{width:100%;border-collapse:collapse;font-size:.82rem}.nc-table th,.nc-table td{border-bottom:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}.nc-table th{background:#f8fafc}',
      '.nc-code{font-size:1rem;font-weight:800;letter-spacing:1px;color:var(--primary,#0f172a)}',
      '.nc-foot{display:flex;justify-content:space-between;align-items:center;margin-top:16px;border-top:1px solid #f1f5f9;padding-top:10px;gap:8px;flex-wrap:wrap}',
      '.nc-period{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;border-radius:10px;padding:10px 12px;margin-bottom:10px;font-size:.88rem}.nc-period.open{background:#f0fdf4;border:1px solid #bbf7d0}.nc-period.closed{background:#f8fafc;border:1px solid #e2e8f0}',
      '.nc-stats{display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap}',
      '.nc-msg{border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;margin-bottom:8px;background:#fff}.nc-msg.none{background:#fffbeb;border-color:#fde68a;padding:8px 12px}',
      '.nc-msg-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.nc-msg-head .nc-copy{margin-left:auto}',
      '.nc-msg-body{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px;font-size:.9rem;color:#1e293b;line-height:1.45}',
      '.nc-toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,20px);background:#0f172a;color:#fff;padding:10px 18px;border-radius:10px;font-size:.88rem;opacity:0;transition:.25s;z-index:5000;max-width:90vw}.nc-toast.show{opacity:1;transform:translate(-50%,0)}.nc-toast.ok{background:#166534}',
      '.nc-pasif-warn{background:#fffbeb;border:1px solid #fcd34d;border-left:5px solid #f59e0b;color:#92400e;padding:12px 15px;border-radius:8px;margin-bottom:15px;font-size:.88rem}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function bindChrome() {
    var a = $('ncAdminBtn'); if (a) a.onclick = function () { openAdminPanel(); };
    var l = $('ncLoginBtn'); if (l) l.onclick = function () { openAdminPanel(); };
    var m = $('ncMessagesBtn'); if (m) m.onclick = function () { openMessagesPanel(); };
    updateChrome();
  }

  // Uygulamadaki "birim düzenle/sil" pencereleri Admin Paneli'ne yönlendirilir (silme/pasife alma merkezi yapılır).
  // "Ekle" pencereleri ise çalışmaya devam eder ve hookLocalAdders ile Supabase'e eşleştirilir.
  function redirectLocalEditors() {
    var map = { openEditSpecialUnitsModal: 'special', deleteWorkplaceUnit: 'work' };
    Object.keys(map).forEach(function (fn) {
      var orig = window[fn];
      if (typeof orig !== 'function') return;
      window[fn] = function () {
        if (C.configured) { openAdminPanel(map[fn]); return; }
        return orig.apply(this, arguments);
      };
    });
  }

  async function start() {
    injectCss();
    bindChrome();
    redirectLocalEditors();
    hookLocalAdders();
    hookSaveData();
    hookJokerExports();
    hookIcapExports();
    gicoStart();
    var cache = cacheRead();
    if (cache) { applyDefinitions(cache, { fromCache: true }); setStatus('cache'); }
    if (!C.configured) return;
    hookClearData();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) checkRemoteData(); });
    var c = C.getClient();
    c.auth.onAuthStateChange(function (evt, session) {
      if (evt === 'PASSWORD_RECOVERY') { setTimeout(openNewPasswordModal, 50); }
      if (evt === 'SIGNED_IN' || evt === 'SIGNED_OUT' || evt === 'INITIAL_SESSION') setTimeout(function () { handleSession(session); }, 0);
    });
    // Tanımlar yönetici oturumu açıldığında (handleSession) çekilir ve anlık izlenir
    window.addEventListener('online', function () {
      if (S.isAdmin) { subscribeRealtime(); fetchDefinitions(); return; }
      c.auth.getSession().then(function (x) { S.roleRetry = 0; handleSession(x.data.session); });
    });
    window.addEventListener('offline', function () { setStatus('offline'); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && S.isAdmin && Date.now() - S.lastFetch > 60000) fetchDefinitions();
    });
    if (location.hash === '#admin') openAdminPanel();
  }

  window.NobetCloud = {
    start: start, isAdmin: function () { return S.isAdmin; }, toast: toast,
    getJokerHierarchy: function () { return S.jokerHierarchy ? S.jokerHierarchy.slice() : null; },
    openAdminPanel: openAdminPanel, openMessagesPanel: openMessagesPanel, openLogin: openLogin, logout: logout,
    refresh: fetchDefinitions,
    close: function (id) { var m = $(id); if (m) m.style.display = 'none'; },
    tab: function (t) { for (var gi = 0; gi < GROUPS.length; gi++) if (GROUPS[gi][0] === t && !leafLabel(t)) t = GROUP_LAST[t] || GROUPS[gi][3][0]; if (S.tab === 'joker' && t !== 'joker' && S.jokerDirty && !S._jokerLeaveOk) { C.dialog({ title: 'Kaydedilmemiş Değişiklik', message: 'Joker sıralamasındaki kaydedilmemiş değişiklikler kaybolacak. Devam edilsin mi?', danger: true, okText: 'Devam et' }).then(function (ok) { if (ok) { S._jokerLeaveOk = true; try { NobetCloud.tab(t); } finally { S._jokerLeaveOk = false; } } }); return; } if (t !== 'joker') { S.jokerDirty = false; S.jokerDraft = null; } S.tab = t; renderPanel(); },
    addAssistant: addAssistant, editAssistant: editAssistant, setActive: setActive, deleteAssistant: deleteAssistant,
    bulkActivation: bulkActivation, codeFor: codeFor, runImport: runImport,
    addUnit: addUnit, renameUnit: renameUnit, toggleUnit: toggleUnit, deleteUnit: deleteUnit, move: move,
    jokerSave: jokerSave, jokerReset: jokerReset, jokerDefault: jokerDefault,
    msgPeriod: function (id) { S.msg.periodId = id; loadMessages(); },
    msgExport: msgExport, importCalendar: importCalendar, deletePeriod: deletePeriod,
    // Test kancası: verilen istek satırlarıyla aktarım önizlemesini hesaplar (hiçbir şeyi kaydetmez)
    _setMsgRows: function (rows) { S.msg.rows = rows; },
    _previewImport: function (rows, opts) { var old = S.msg.rows; S.msg.rows = rows; try { return planCalendarImport(false, opts); } finally { S.msg.rows = old; } },
    openPlaceCounter: openPlaceCounter, pcExport: pcExport, pcMoveCol: pcMoveCol, pcDraft: pcDraftSave, pcAddExtra: pcAddExtra, pcDelExtra: pcDelExtra, pcHideA: pcHideA,
    genderEdit: genderEdit, genderSet: genderSet,
    wpSaveOrder: wpSaveOrder, toggleUnitMulti: toggleUnitMulti, openIcap: openIcap, icapClose: icapClose, icapFile: icapFile, icapImpSet: icapImpSet, icapImpCancel: icapImpCancel, icapImpApply: icapImpApply, icapSave: icapSave,
    icapFac: icapFac, icapFacAdd: icapFacAdd, icapFacDel: icapFacDel, icapWeekSet: icapWeekSet, icapWeekDel: icapWeekDel, icapWeekAdd: icapWeekAdd, icapWarnRefresh: icapWarnRefresh,
    datePick: datePick, dpSet: dpSet, dpMonth: dpMonth, dpTyped: dpTyped, dpSave: dpSave, dpPick: dpPick, pcStartPick: pcStartPick, parseTrDate: parseTrDate,
    openMilk: openMilk, milkPick: milkPick, milkTime: milkTime, milkSave: milkSave, milkCal: milkCal, milkMonth: milkMonth, milkBrush: milkBrush, milkDay: milkDay,
    openOldJoker: openOldJoker, ojFile: ojFile, ojSet: ojSet, ojRow: ojRow, ojExport: ojExport,
    pcExtraDraft: function (t) { S.pcExtraDraft = t; }, pcStart: pcSetStart, pcRenameCol: pcRenameCol, pcSet: pcSet, pcBlur: pcBlur, pcHide: pcHide, pcGroup: pcGroup, pcUngroup: pcUngroup,
    pcView: function (v) { S.pcView = v; renderPlaceCounter(); },
    toggleSeniority: function () { S.showSeniority = !S.showSeniority; renderPanel(); },
    senMove: function (i, dir) { var o = seniorityState().order; if (o[i]) seniorityMove(o[i], dir); },
    senTie: function (i) { var o = seniorityState().order; if (o[i]) seniorityTie(o[i]); },
    impPrio: function (on) { S.impPrio = !!on; if (S._impRender) S._impRender(); },
    impChoice: function (key, val) { S.impChoices = S.impChoices || {}; S.impChoices[key] = val; if (S._impRender) S._impRender(); },
    toggleCodes: function () { S.showCodeBtns = !S.showCodeBtns; markCodesSeen(); renderPanel(); if (S.showCodeBtns) loadReqCodes(); },
    toggleAsList: function () { S.showAsList = !S.showAsList; renderPanel(); },
    openCodeGen: openCodeGen, genGo: genGo,
    genFilter: function (v) { S.genQ = v; renderGenList(); },
    genPick: function (id, on) { if (on) S.genSel[id] = true; else delete S.genSel[id]; renderGenList(); },
    genAll: function (on) { if (on) genVisible().forEach(function (a) { S.genSel[a.id] = true; }); else S.genSel = {}; renderGenList(); },
    senRow: senRow, senMerge: senMerge,
    senSplit: function (i) { var o = seniorityState().order; if (o[i]) senSplit(o[i]); },
    adm: adm,
    ideaAdd: ideaAdd, ideaCopy: ideaCopy, ideaCopyOne: ideaCopyOne, ideaDelete: ideaDelete,
    ideaSel: function (id, on) { S.ideaSel = S.ideaSel || {}; if (on) S.ideaSel[id] = true; else delete S.ideaSel[id]; renderPanel(); },
    ideaSelAll: function (on) { S.ideaSel = {}; if (on && S.ideas && S.ideas.items) S.ideas.items.forEach(function (x) { S.ideaSel[x.id] = true; }); renderPanel(); },
    openAnnounce: openAnnounce, annSend: annSend,
    annTo: function (all) { S.annAll = !!all; var pk = $('ncAnnPick'); if (pk) pk.style.display = all ? 'none' : 'block'; renderAnnList(); },
    annFilter: function (v) { S.annQ = v; renderAnnList(); },
    annPick: function (id, on) { if (on) S.annSel[id] = true; else delete S.annSel[id]; renderAnnList(); },
    annAll: function (on) { if (on) annVisible().forEach(function (a) { S.annSel[a.id] = true; }); else S.annSel = {}; renderAnnList(); },
    openReqSettings: openReqSettings, reqSetGlobal: reqSetGlobal, reqSetPerson: reqSetPerson,
    reqSetTab: function (k) { S.reqTab = k; S.reqQ = ''; renderReqSettings(); }, reqSetLimit: reqSetLimit, reqSetPersonLimit: reqSetPersonLimit, reqSetWeekday: reqSetWeekday,
    openNotifySettings: openNotifySettings, notifySet: notifySet, notifySetAll: notifySetAll, notifyView: notifyView, staffNotifyOn: staffNotifyOn, notifyStaffTest: notifyStaffTest,
    reqSetFilter: function (v) { S.reqQ = v; renderReqSettings(); },
    archOpen: archOpen, archDelete: archDelete, archUpload: archUpload, archUploadOpen: archUploadOpen, archInfo: archInfo, archTipPlace: archTipPlace,
    archYear: function (y) { S.archYear = y; renderPanel(); },
    archSel: function (id, on) { S.archSel = S.archSel || {}; if (on) S.archSel[id] = true; else delete S.archSel[id]; renderPanel(); },
    archSelAll: function (on) {
      S.archSel = {};
      if (on && Array.isArray(S.archList)) S.archList.forEach(function (x) { if (!S.archYear || x.month_key.slice(0, 4) === S.archYear) S.archSel[x.id] = true; });
      renderPanel();
    },
    archiveNow: archiveApp,
    deliverFile: deliverFile, pdfToJpegFile: pdfToJpegFile, isTouchDevice: isTouchDevice,
    isCloudAssistant: function (name) { return !!cloudAssistantByName(name); },
    toggleReqHistory: function () { S.showReqHistory = !S.showReqHistory; renderPanel(); },
    issueReqCode: issueReqCode, cancelReq: cancelReq,
    rulesAdd: rulesAdd, rulesMove: rulesMove, rulesDel: rulesDel, rulesJoker: rulesJoker, rulesAddJoker: rulesAddJoker, rulesDelJoker: rulesDelJoker,
    copyStaffUrl: function () {
      var url = new URL("personel.html", location.href).href;
      var done = function () { toast("Personel giriş adresi kopyalandı: " + url, "ok"); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () { copyFallback(url); });
      else copyFallback(url);
    },
    toggleMsgList: function () { S.msg.showList = !S.msg.showList; renderMessages(); },
    toggleOldPeriods: function () {
      var M = S.msg; M.showOld = !M.showOld;
      // Kutu kapatılırken eski bir dönem görüntüleniyorsa açık döneme dönülür
      var cur = M.periods.find(function (x) { return x.id === M.periodId; }), openP = M.periods.find(function (x) { return x.is_open; });
      if (!M.showOld && cur && !cur.is_open && openP) { M.periodId = openP.id; loadMessages(); return; }
      renderMessages();
    },
    oldSel: function (id, on) { S.msg.oldSel = S.msg.oldSel || {}; if (on) S.msg.oldSel[id] = true; else delete S.msg.oldSel[id]; renderMessages(); },
    oldSelAll: function (on) { var M = S.msg; M.oldSel = {}; if (on) M.periods.forEach(function (x) { if (!x.is_open) M.oldSel[x.id] = true; }); renderMessages(); },
    deleteOldPeriods: deleteOldPeriods,
    msgFilter: function (v) { S.msg.filter = v; renderMessages(); },
    msgExport: msgExport,
    msgSort: function (v) { S.msg.sort = v; renderMessageList(); },
    msgReload: function () { loadPeriods(S.msg.periodId); },
    newPeriod: function () { periodForm(null); },
    editPeriod: function () { periodForm(S.msg.periods.find(function (x) { return x.id === S.msg.periodId; })); },
    togglePeriod: togglePeriod, copyMsg: copyMsg,
    allCodes: allCodes, quickPeriod: quickPeriod, syncNow: syncExtraDefinitions, accountSettings: openAccountSettings,
    downloadSyncBackup: downloadSyncBackup,
    // Anlık bildirimler: bu cihaz şifre kodu taleplerinin bildirimini alır
    togglePush: async function () {
      var b = $('ncBellBtn'); if (b) b.disabled = true;
      try {
        if (await C.push.status('admin')) {
          var off = await C.dialog({ title: 'Bildirimler açık', message: 'Bu cihaz, Bildirim Ayarları\'nda seçtiğiniz durumlarda bildirim alıyor. Kapatmak istiyor musunuz?', okText: 'Bildirimleri kapat', cancelText: 'Vazgeç', danger: true });
          if (off) await C.push.disable('admin');
        } else {
          await C.push.enable('admin');
          await C.push.test('admin');
          C.dialog({ title: 'Bildirimler açıldı', message: 'Bu cihaza bir test bildirimi gönderildi; birkaç saniye içinde görmeniz gerekir.\n\nHangi durumlarda bildirim geleceğini "Bildirim Ayarları" düğmesinden seçebilirsiniz.', cancelText: null });
        }
      } catch (e) { C.dialog({ title: 'Bildirimler açılamadı', message: e && e.message ? e.message : C.friendlyError(e), cancelText: null }); }
      finally { if (b) b.disabled = false; refreshAdminBell(); }
    },
    exportBackup: function () { if (typeof window.exportSettings === 'function') window.exportSettings(); },
    importBackup: function () { var i = $('importSettingsInput'); if (i) i.click(); },
    _state: S, _derive: deriveDefinitions
  };
  // Açılış eşitlemesi uygulama verisini okumadan önce kurulmalı (window.onload'dan önce çalışır)
  try { if (C && C.configured) installStartupSync(); } catch (e) { console.warn('Eşitleme kurulamadı:', e); }
  // Yönetici bildirimleri: uygulama her açıldığında ve öne geldiğinde bu cihazın aboneliği kontrol edilir, düşmüşse yenilenir
  try {
    if (C && C.configured && C.push) {
      var healPush = function () { C.push.heal('admin').then(function () { refreshAdminBell(); }); };
      setTimeout(healPush, 5000);
      document.addEventListener('visibilitychange', function () { if (!document.hidden) { clearTimeout(S._healT); S._healT = setTimeout(healPush, 1500); } });
    }
  } catch (e) {}
})();
