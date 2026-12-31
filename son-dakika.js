// =====================================================================================
// Son Dakika İzni (Admin Paneli → Asistanlar)
// Sürpriz izni olan asistanın yerine çalışacak asistanı seçme ekranı.
// Kayıtlar ve yüklenen belgelerden okunan bilgiler Supabase'te (app_settings) tutulur; her bilgisayarda aynıdır.
// Uygulamanın kendi verisine (nöbet listesi, Joker, görev yerleri) yalnızca okumak için bakılır; hiçbir şey değiştirilmez.
// =====================================================================================
/* global docs, dates, schedule, activePlaces, specialUnits, workplaceUnits, jokerConfig, refakatciMode, jokerSchedule,
   getAsistanGunlukDurum, getWorkplacePeople, findDocByNameLoose, pdfToDocxTableXml, docBinaryToDocxXml, loadPdfJsLib,
   downloadPdfMakeAsPng, titleCase, JSZip, pdfMake */
(function () {
  'use strict';
  var C = window.NobetCore;
  if (!C) return;
  var KEY = 'son_dakika', DOCS_KEY = 'son_dakika_docs';
  var st = { recs: [], row: null, docs: {}, docsRow: null, permits: null, open: false, saveT: null, channel: null };
  var TR_DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];

  function $(id) { return document.getElementById(id); }
  function esc(s) { return C.esc(s == null ? '' : String(s)); }
  function lc(s) { return String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR'); }
  function toast(msg, kind) { if (window.NobetCloud && window.NobetCloud.toast) window.NobetCloud.toast(msg, kind); }
  // Uygulamanın (index.html) genel değişkenleri; yalnızca okunur
  function g(name) {
    try {
      switch (name) {
        case 'docs': return typeof docs !== 'undefined' ? docs : undefined;
        case 'dates': return typeof dates !== 'undefined' ? dates : undefined;
        case 'schedule': return typeof schedule !== 'undefined' ? schedule : undefined;
        case 'activePlaces': return typeof activePlaces !== 'undefined' ? activePlaces : undefined;
        case 'specialUnits': return typeof specialUnits !== 'undefined' ? specialUnits : undefined;
        case 'workplaceUnits': return typeof workplaceUnits !== 'undefined' ? workplaceUnits : undefined;
        case 'jokerConfig': return typeof jokerConfig !== 'undefined' ? jokerConfig : undefined;
      }
    } catch (e) {}
    return undefined;
  }
  function appArr(name) { var v = g(name); return Array.isArray(v) ? v : []; }
  function uid() { return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function isoAdd(iso, n) { var p = iso.split('-'); var d = new Date(+p[0], +p[1] - 1, +p[2] + n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function dayText(iso) { if (!iso) return ''; var p = iso.split('-'); var d = new Date(+p[0], +p[1] - 1, +p[2]); return p[2] + '.' + p[1] + '.' + p[0] + ' ' + TR_DAYS[d.getDay()]; }
  function tc(s) { try { return typeof titleCase === 'function' ? titleCase(s) : s; } catch (e) { return s; } }

  // ------------------------------------------------------------------ Supabase kaydı
  async function load() {
    var c = C.getClient();
    var r = await Promise.all([
      c.from('app_settings').select('*').eq('key', KEY).maybeSingle(),
      c.from('app_settings').select('*').eq('key', DOCS_KEY).maybeSingle(),
      c.from('son_dakika_notices').select('record_id,sent_key') // hangi kayıt için bildirim gönderildi
    ]);
    if (r[0].error) throw r[0].error;
    st.row = r[0].data || null; st.recs = (st.row && st.row.value && st.row.value.records) || [];
    st.notice = (st.row && st.row.value && typeof st.row.value.notice === 'string') ? st.row.value.notice : '';
    st.docsRow = r[1].data || null; st.docs = (st.docsRow && st.docsRow.value) || {};
    st.sent = {}; (r[2].data || []).forEach(function (x) { var k = x.record_id + '||' + x.sent_key; st.sent[k] = (st.sent[k] || 0) + 1; });
  }
  // Bildirim gönderim anahtarı: aynı kişi/gün/görev yeri için bir kez (sunucudaki ile aynı biçim)
  function sentKey(r) { return [lc(r.sub), r.date, lc(r.place)].join('|').slice(0, 300); }
  function sentCount(r) { return (st.sent && st.sent[r.id + '||' + sentKey(r)]) || 0; }
  function notifyBtn(r, i) {
    var n = sentCount(r);
    if (n && st.sending !== r.id) return '<span class="sd-sentbadge"><i class="fas fa-check"></i> Bildirim Gönderildi' + (n > 1 ? ' (' + n + ')' : '') + '</span>' +
      '<button class="btn sd-notify" title="Aynı bildirimi yeniden gönderir" onclick="SonDakika.notify(' + i + ')"><i class="fas fa-redo"></i> Tekrar Gönder</button>';
    if (st.sending === r.id) return '<button class="btn sd-notify" disabled><i class="fas fa-spinner fa-spin"></i> Gönderiliyor…</button>';
    return '<button class="btn sd-notify" title="Görevlendirilen asistana anlık bildirim gönderir" onclick="SonDakika.notify(' + i + ')"><i class="fas fa-bell"></i> Kullanıcılara Bildirim Gönder</button>';
  }
  async function notify(i) {
    var r = rec(i); if (!r || !r.confirmed || st.sending) return;
    var n = sentCount(r);
    if (st.saveT) await saveNow(); else if (st.savingP) await st.savingP; // kayıt sunucuya ulaşmadan gönderilmesin
    // Yönetici "Kullanıcıya giden bildirimler" bölümünde bu bildirimi kapattıysa gönderilmez
    var NC = window.NobetCloud;
    if (NC && NC.staffNotifyOn && !(await NC.staffNotifyOn('staff_son_dakika'))) {
      C.dialog({ title: 'Bildirim gönderilmedi', cancelText: null, message: 'Son Dakika İzni bildirimi Admin Paneli → Bildirim Ayarları → Kullanıcı Bildirim Ayarları bölümünde kapalı. Göndermek için önce bu ayarı açın; kişiye kendiniz de haber verebilirsiniz.' });
      return;
    }
    var ok = await C.dialog({ title: 'Bildirim gönderilsin mi?', okText: 'Gönder',
      message: r.sub + ' adlı asistana bildirim gönderilecek: ' + dayText(r.date) + ' günü ' + (r.place || '') + ' görevine görevlendirildiniz.' + (n ? ' Bu kayıt için daha önce ' + n + ' kez bildirim gönderildi; yeniden gönderilecek.' : '') });
    if (!ok) return;
    st.sending = r.id; render();
    try {
      var res = await C.callFunction('admin-accounts', { action: 'son_dakika_notify', record_id: r.id });
      if (res.delivered > 0) { var k = r.id + '||' + res.sent_key; st.sent[k] = (st.sent[k] || 0) + 1; toast('Bildirim gönderildi (' + res.delivered + ' cihaz)', 'ok'); }
      else C.dialog({ title: 'Bildirim gönderilemedi', cancelText: null, message: res.reason === 'no_assistant'
        ? r.sub + ' adı asistan listesinde bulunamadı; bildirim gönderilemedi.'
        : r.sub + ' adlı asistanın bildirimleri kapalı (bildirime kayıtlı cihazı yok). Kişiye kendiniz haber verin; bildirimleri açtıktan sonra yeniden gönderebilirsiniz.' });
    } catch (e) {
      C.dialog({ title: 'Bildirim', message: C.friendlyError(e), cancelText: null });
    }
    st.sending = null; render();
  }
  async function writeKey(key, value, rowName) {
    var c = C.getClient(), row = st[rowName];
    var r = row ? await c.from('app_settings').update({ value: value }).eq('key', key).eq('version', row.version).select()
                : await c.from('app_settings').insert({ key: key, value: value }).select();
    if (r.error && /23505|duplicate/i.test(String(r.error.code) + r.error.message)) r = { data: [] };
    if (r.error) throw r.error;
    if (!r.data || !r.data.length) { // başka bir bilgisayarda değişti: güncelini al
      await load(); render();
      C.dialog({ title: 'Kayıt güncellendi', message: 'Son Dakika İzni kayıtları başka bir bilgisayarda değiştirilmiş; güncel hâli yüklendi. Son değişikliğinizi tekrar yapın.', cancelText: null });
      return false;
    }
    st[rowName] = r.data[0];
    return true;
  }
  function saveSoon() {
    clearTimeout(st.saveT);
    st.saveT = setTimeout(saveNow, 700);
  }
  async function saveNow() {
    clearTimeout(st.saveT); st.saveT = null; st.lastSave = Date.now();
    var p = (async function () {
      try { await writeKey(KEY, { records: st.recs, notice: st.notice || '', updated_at: new Date().toISOString() }, 'row'); st.lastSave = Date.now(); }
      catch (e) { C.dialog({ title: 'Kaydedilemedi', message: C.friendlyError(e), cancelText: null }); }
    })();
    st.savingP = p; await p; if (st.savingP === p) st.savingP = null;
  }
  // Asistan İstekleri'ndeki izinli (permit) işaretleri: ad → { iso: true }
  async function loadPermits() {
    st.permits = {};
    try {
      var r = await C.getClient().from('request_messages').select('marks, assistants(full_name)');
      if (r.error) throw r.error;
      (r.data || []).forEach(function (m) {
        var n = m.assistants && m.assistants.full_name; if (!n || !m.marks) return;
        Object.keys(m.marks).forEach(function (ds) { if (m.marks[ds] === 'permit') { (st.permits[lc(n)] = st.permits[lc(n)] || {})[ds] = true; } });
      });
    } catch (e) { console.warn('Asistan istekleri okunamadı:', e); }
  }

  // ------------------------------------------------------------------ Bilgi: kim, hangi gün nerede?
  function canonName(raw) {
    var t = String(raw || '').trim().replace(/\s+/g, ' '); if (!t) return '';
    var d = appArr('docs').find(function (x) { return x && lc(x.name) === lc(t); });
    if (d) return d.name;
    var cloud = cloudAssistants().find(function (n) { return lc(n) === lc(t); }); if (cloud) return cloud;
    try { if (typeof findDocByNameLoose === 'function') { var m = findDocByNameLoose(t); if (m) return m.name; } } catch (e) {}
    return tc(t);
  }
  function cloudAssistants() {
    var S = window.NobetCloud && window.NobetCloud._state;
    return ((S && S.defs && S.defs.assistants) || []).filter(function (a) { return a.is_active; }).map(function (a) { return a.full_name; });
  }
  function allNames() {
    var out = [], seen = {};
    var add = function (n) { n = String(n || '').trim(); if (n && !seen[lc(n)]) { seen[lc(n)] = true; out.push(n); } };
    appArr('docs').forEach(function (d) { if (d) add(d.name); });
    var dd = st.docs || {};
    if (dd.duty && dd.duty.days) Object.keys(dd.duty.days).forEach(function (k) { var o = dd.duty.days[k]; Object.keys(o).forEach(function (p) { add(o[p]); }); });
    if (dd.places && dd.places.units) Object.keys(dd.places.units).forEach(function (u) { (dd.places.units[u] || []).forEach(add); });
    if (!out.length) cloudAssistants().forEach(add);
    return out.sort(function (a, b) { return a.localeCompare(b, 'tr'); });
  }
  function knownUnits() {
    var out = [], seen = {};
    var add = function (u) { u = String(u || '').trim(); if (u && !seen[lc(u)]) { seen[lc(u)] = true; out.push(u); } };
    ['Servis', 'Yoğun Bakım'].forEach(add);
    appArr('specialUnits').forEach(add); appArr('workplaceUnits').forEach(add); appArr('activePlaces').forEach(add);
    var S = window.NobetCloud && window.NobetCloud._state, defs = S && S.defs;
    if (defs) { (defs.special_units || []).forEach(function (u) { if (u.is_active) add(u.name); }); (defs.work_places || []).forEach(function (u) { if (u.is_active) add(u.name); }); }
    var dd = st.docs || {}; if (dd.places && dd.places.units) Object.keys(dd.places.units).forEach(add);
    return out;
  }
  function specialList() {
    var out = appArr('specialUnits').slice();
    var S = window.NobetCloud && window.NobetCloud._state, defs = S && S.defs;
    if (defs) (defs.special_units || []).forEach(function (u) { if (out.indexOf(u.name) < 0) out.push(u.name); });
    return out;
  }
  // O gün nöbetçi olunan yer (yüklenen nöbet listesi, yoksa uygulamadaki 5. Nöbet Listesi)
  function dutyOn(name, iso) {
    var k = lc(name), dd = st.docs || {};
    var day = dd.duty && dd.duty.days && dd.duty.days[iso];
    if (day) { for (var p in day) if (lc(day[p]) === k) return p; return ''; }
    var sch = appArr('schedule'), row = sch.find(function (r) { return r && r.date && r.date.str === iso; });
    if (row && row.assign) { for (var q in row.assign) { var a = row.assign[q]; if (a && lc(a.name) === k) return q; } return ''; }
    // dönemin ilk gününden önceki gün: 4. İstekler'deki "Önceki dönem nöbetçileri"
    var ds = appArr('dates'), jc = g('jokerConfig');
    if (ds.length && iso === isoAdd(ds[0].str, -1) && jc && jc.prevDuty && jc.prevDuty.d1) {
      for (var p2 in jc.prevDuty.d1) if (lc(jc.prevDuty.d1[p2]) === k) return p2;
    }
    return '';
  }
  function dutyMonthKnown(iso) {
    var m = iso.slice(0, 7), dd = st.docs || {};
    if (dd.duty && dd.duty.days && Object.keys(dd.duty.days).some(function (k) { return k.slice(0, 7) === m; })) return 'doc';
    if (appArr('schedule').some(function (r) { return r && r.date && String(r.date.str).slice(0, 7) === m; })) return 'app';
    return '';
  }
  function isDutyTaker(name, iso) {
    var src = dutyMonthKnown(iso), k = lc(name), m = iso.slice(0, 7);
    if (src === 'doc') { var days = st.docs.duty.days; return Object.keys(days).some(function (ds) { if (ds.slice(0, 7) !== m) return false; var o = days[ds]; return Object.keys(o).some(function (p) { return lc(o[p]) === k; }); }); }
    if (src === 'app') return appArr('schedule').some(function (r) { return r && r.date && String(r.date.str).slice(0, 7) === m && r.assign && Object.keys(r.assign).some(function (p) { return r.assign[p] && lc(r.assign[p].name) === k; }); });
    var d = appArr('docs').find(function (x) { return x && lc(x.name) === k; });
    var places = appArr('activePlaces');
    return !!(d && (d.allowed || []).some(function (p) { return places.indexOf(p) >= 0 || p === 'Refakatçi'; }));
  }
  function permitOn(name, iso) {
    if (st.permits && st.permits[lc(name)] && st.permits[lc(name)][iso]) return true;
    var d = appArr('docs').find(function (x) { return x && lc(x.name) === lc(name); });
    return !!(d && d.avail && d.avail[iso] && Object.values(d.avail[iso]).indexOf('permit') >= 0);
  }
  // Kişinin her zamanki görev yeri (gün bağımsız): yüklenen görev yeri belgesi, yoksa uygulamadaki atamalar
  function staticPlace(name) {
    var k = lc(name), dd = st.docs || {};
    if (dd.places && dd.places.units) {
      var found = '';
      Object.keys(dd.places.units).forEach(function (u) { if ((dd.places.units[u] || []).some(function (n) { return lc(n) === k; })) { if (!found || lc(found) === 'servis') found = u; } });
      if (found) return found;
    }
    var jc = g('jokerConfig'), owners = (jc && jc.owners) || {};
    var su = Object.keys(owners).find(function (u) { return lc(owners[u]) === k; });
    if (!su) { var ox = (jc && jc.ownerExtras) || {}; su = Object.keys(ox).find(function (u) { return (ox[u] || []).some(function (n) { return lc(n) === k; }); }); }
    if (su) return /^Yoğun Bakım/i.test(su) ? 'Yoğun Bakım' : su;
    var res = '';
    appArr('workplaceUnits').forEach(function (u) {
      try { var ppl = (getWorkplacePeople(u) || {}).combined || []; if (ppl.some(function (n) { return lc(n) === k; })) { if (!res || lc(res) === 'servis') res = u; } } catch (e) {}
    });
    return res;
  }
  // Verilen gün nerede: Joker belgesi → uygulamanın günlük durumu → görev yeri; nöbet ertesi ve izin ayrıca işaretlenir
  function placeOn(name, iso) {
    var k = lc(name), dd = st.docs || {}, label = '';
    var jd = dd.jokers && dd.jokers.days && dd.jokers.days[iso];
    if (jd) { for (var n in jd) if (lc(n) === k && jd[n]) { label = jd[n]; break; } }
    if (!label && appArr('dates').some(function (d) { return d && d.str === iso; }) && typeof getAsistanGunlukDurum === 'function') {
      try { var s = getAsistanGunlukDurum(name, iso); if (s && s !== 'Yer Yok' && s !== '-') label = s; } catch (e) {}
    }
    if (!label) label = staticPlace(name);
    var prev = dutyOn(name, isoAdd(iso, -1));
    if (prev && !/izinli/i.test(label)) label = 'Nöbet Ertesi';
    if (permitOn(name, iso)) label = 'İzinli';
    return { label: label || '', duty: dutyOn(name, iso) };
  }
  function isSpecialPlace(label) {
    var l = lc(label); if (!l) return false;
    if (/^yoğun bakım/.test(l) || l === 'servis') return false;
    if (l === 'konsültan' || l === 'servis kıdemlisi') return true;
    return specialList().some(function (u) { var x = lc(u); return x && (l === x || l.indexOf(x) === 0) && !/^yoğun bakım/.test(x); });
  }
  function isSeniorOrConsultant(name, label) {
    var jc = g('jokerConfig'), owners = (jc && jc.owners) || {}, k = lc(name);
    if (lc(owners['Konsültan']) === k || lc(owners['Servis Kıdemlisi']) === k) return true;
    var ox = (jc && jc.ownerExtras) || {};
    if (['Konsültan', 'Servis Kıdemlisi'].some(function (u) { return (ox[u] || []).some(function (n) { return lc(n) === k; }); })) return true;
    var l = lc(label); return l === 'konsültan' || l === 'servis kıdemlisi';
  }
  function candidates(r) {
    if (!r.absent || !r.date) return [];
    var busy = {};
    st.recs.forEach(function (o) { if (o !== r && o.date === r.date) { if (o.absent) busy[lc(o.absent)] = true; if (o.sub) busy[lc(o.sub)] = true; } });
    var out = [];
    allNames().forEach(function (n) {
      if (lc(n) === lc(r.absent)) return;
      var pl = placeOn(n, r.date), item = { name: n, place: pl.label, duty: pl.duty };
      if (r.showAll) { out.push(item); return; }
      if (busy[lc(n)]) return;                                   // aynı gün başka kayıtta izinli/görevli
      if (!isDutyTaker(n, r.date)) return;                       // nöbet tutmayan
      if (/^(izinli|nöbet ertesi)$/i.test(pl.label)) return;     // izinli ya da nöbet ertesi
      if (permitOn(n, r.date)) return;                           // Asistan İstekleri'nde o gün izin işareti
      if (isSeniorOrConsultant(n, pl.label)) return;             // serviste konsültan / kıdemli
      if (isSpecialPlace(pl.label)) return;                      // özellikli birim (yoğun bakım ve servis hariç)
      out.push(item);
    });
    return out;
  }

  // ------------------------------------------------------------------ Ekran
  function ensureModal() {
    if ($('sdModal')) return;
    var m = document.createElement('div');
    m.id = 'sdModal'; m.className = 'modal-overlay'; m.style.zIndex = '1080';
    m.innerHTML = '<div class="modal-content nc-modal-lg" style="max-width:1100px">' +
      '<div class="modal-header"><h2><i class="fas fa-user-clock" style="color:#0d9488"></i> Son Dakika İzni</h2><span class="close-modal" onclick="SonDakika.close()">&times;</span></div>' +
      '<div id="sdBody"><div class="nc-empty"><i class="fas fa-spinner fa-spin"></i> Yükleniyor…</div></div></div>';
    m.addEventListener('mousedown', function (e) { if (e.target === m) SonDakika.close(); });
    document.body.appendChild(m);
    var css = document.createElement('style'); css.id = 'sdCss';
    css.textContent = [
      '.sd-top{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px}',
      '.sd-add{background:#16a34a;color:#fff}.sd-add:hover{background:#15803d}',
      '.sd-exp{display:flex;gap:6px;flex-wrap:wrap}',
      '.sd-row{display:grid;grid-template-columns:minmax(190px,1.1fr) minmax(150px,.8fr) minmax(220px,1.6fr) auto;gap:12px;align-items:start;border:1px solid #e2e8f0;border-radius:12px;padding:12px;margin-bottom:10px;background:#fff}',
      '.sd-row.done{grid-template-columns:1fr auto;background:#f0fdf4;border-color:#bbf7d0;align-items:center}',
      '.sd-lbl{font-size:.72rem;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.3px;margin-bottom:4px}',
      '.sd-row input{width:100%;box-sizing:border-box}.sd-row input[type=checkbox]{width:auto;margin:0}',
      '.sd-place{margin-top:6px;font-size:.8rem;color:#334155}.sd-place input{margin-top:3px}',
      '.sd-daybtn{background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe}',
      '.sd-date{cursor:pointer}',
      '.sd-cands{display:flex;flex-direction:column;gap:5px;max-height:230px;overflow:auto;padding-right:2px}',
      '.sd-cand{display:flex;justify-content:space-between;gap:8px;align-items:center;text-align:left;border:1px solid #e2e8f0;background:#f8fafc;border-radius:9px;padding:6px 9px;cursor:pointer;font:inherit;color:#0f172a}',
      '.sd-cand:hover{border-color:#94a3b8}.sd-cand.on{background:#0f172a;color:#fff;border-color:#0f172a}',
      '.sd-cand small{font-size:.74rem;color:#475569;text-align:right}.sd-cand.on small{color:#cbd5e1}',
      '.sd-tog{display:flex;align-items:center;gap:6px;font-size:.78rem;color:#334155;margin:0 0 6px;cursor:pointer}',
      '.sd-act{display:flex;flex-direction:column;gap:6px}',
      '.sd-notice{margin:0 0 12px}.sd-notice label{display:block;font-weight:700;color:#0f172a;margin-bottom:5px}.sd-notice label span{font-weight:400;color:#64748b;font-size:.8rem}',
      '.sd-notice textarea{width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:9px 11px;font:inherit;resize:vertical;min-height:64px}',
      '.sd-ok{background:#16a34a;color:#fff;min-width:44px}.sd-ok:disabled{opacity:.4;cursor:not-allowed}',
      '.sd-sentbadge{display:inline-flex;align-items:center;gap:6px;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:8px;padding:6px 10px;font-size:.8rem;font-weight:700;white-space:nowrap}',
      '.sd-notify{background:#2563eb;color:#fff;font-size:.8rem;white-space:nowrap}.sd-notify.sent{background:#dcfce7;color:#166534;border:1px solid #86efac;opacity:1;cursor:default}',
      '.sd-del{background:#fff;color:#dc2626;border:1px solid #fecaca;min-width:44px}',
      '.sd-edit{background:#fff;color:#334155;border:1px solid #cbd5e1;min-width:44px}',
      '.sd-sum{font-size:.9rem;color:#0f172a;line-height:1.5}.sd-sum .k{color:#64748b;font-size:.78rem}.sd-sum b.sub{color:#15803d}',
      '.sd-ups{margin-top:18px;border-top:2px solid #f1f5f9;padding-top:14px;display:grid;grid-template-columns:1fr 1fr;gap:12px}',
      '.sd-up{border:1px dashed #cbd5e1;border-radius:12px;padding:12px;background:#f8fafc;font-size:.84rem}',
      '.sd-up h4{margin:0 0 4px;font-size:.92rem}.sd-up .st{margin-top:8px;font-size:.78rem;color:#334155}.sd-up .st div{margin:2px 0}',
      '.sd-up .rm{background:none;border:none;color:#dc2626;cursor:pointer;font-size:.78rem}',
      '.sd-empty{border:1px dashed #cbd5e1;border-radius:12px;padding:30px;text-align:center;color:#94a3b8}',
      '@media (max-width:760px){.sd-row{grid-template-columns:1fr}.sd-act{flex-direction:row;justify-content:flex-end}.sd-ups{grid-template-columns:1fr}.sd-row.done{grid-template-columns:1fr}}'
    ].join('\n');
    document.head.appendChild(css);
  }
  function render() {
    var body = $('sdBody'); if (!body) return;
    var names = allNames(), units = knownUnits();
    var h = '<datalist id="sdNames">' + names.map(function (n) { return '<option value="' + esc(n) + '">'; }).join('') + '</datalist>' +
      '<datalist id="sdUnits">' + units.map(function (u) { return '<option value="' + esc(u) + '">'; }).join('') + '</datalist>';
    var confirmed = st.recs.filter(function (r) { return r.confirmed; }).length + (String(st.notice || '').trim() ? 1 : 0);
    h += '<div class="sd-top"><button class="btn sd-add" onclick="SonDakika.add()"><i class="fas fa-plus"></i> Ekle</button>' +
      '<div class="sd-exp"><button class="btn btn-ghost nc-ghost" ' + (confirmed ? '' : 'disabled') + ' onclick="SonDakika.exp(\'word\')"><i class="fas fa-file-word" style="color:#2b579a"></i> Word</button>' +
      '<button class="btn btn-ghost nc-ghost" ' + (confirmed ? '' : 'disabled') + ' onclick="SonDakika.exp(\'pdf\')"><i class="fas fa-file-pdf" style="color:#b91c1c"></i> PDF</button>' +
      '<button class="btn btn-ghost nc-ghost" ' + (confirmed ? '' : 'disabled') + ' onclick="SonDakika.exp(\'png\')"><i class="fas fa-file-image" style="color:#059669"></i> PNG</button></div></div>';
    h += '<div class="sd-notice"><label for="sdNotice"><i class="fas fa-bullhorn" style="color:#0d9488"></i> Duyuru <span>(isteğe bağlı; yazarsanız çıktılarda başlığın altında görünür)</span></label>' +
      '<textarea id="sdNotice" rows="3" placeholder="Duyurmak istediğiniz bir not varsa buraya yazın…" oninput="SonDakika.setNotice(this.value)">' + esc(st.notice || '') + '</textarea></div>';
    if (!st.recs.length) h += '<div class="sd-empty">Henüz kayıt yok. Sürpriz izni olan asistanı eklemek için <b>Ekle</b>\'ye basın.</div>';
    st.recs.forEach(function (r, i) { h += rowHtml(r, i); });
    if (st.recs.length) h += '<button class="btn sd-add" onclick="SonDakika.add()"><i class="fas fa-plus"></i> Ekle</button>';
    h += uploadsHtml();
    body.innerHTML = h;
  }
  function rowHtml(r, i) {
    if (r.confirmed) {
      return '<div class="sd-row done"><div class="sd-sum"><i class="fas fa-calendar-day" style="color:#0d9488"></i> <b>' + esc(dayText(r.date)) + '</b> · ' +
        '<span class="k">Görev yeri:</span> <b>' + esc(r.place || '—') + '</b><br>' +
        '<span class="k">İzinli:</span> ' + esc(r.absent) + ' &nbsp;→&nbsp; <span class="k">Yerine görevlendirilen:</span> <b class="sub">' + esc(r.sub) + '</b></div>' +
        '<div class="sd-act" style="flex-direction:row;flex-wrap:wrap;justify-content:flex-end">' + notifyBtn(r, i) + '<button class="btn sd-edit" title="Düzenle" onclick="SonDakika.edit(' + i + ')"><i class="fas fa-pen"></i></button>' +
        '<button class="btn sd-del" title="Sil" onclick="SonDakika.del(' + i + ')"><i class="fas fa-trash"></i></button></div></div>';
    }
    var h = '<div class="sd-row">';
    // 1) İzinli asistan + görev yeri
    h += '<div><div class="sd-lbl">İzinli asistan</div><input list="sdNames" placeholder="Listeden seçin, arayın veya yazın…" value="' + esc(r.absent || '') + '" onchange="SonDakika.setAbsent(' + i + ',this.value)">';
    if (r.absent) h += '<div class="sd-place"><span class="sd-lbl" style="text-transform:none">Görev yeri</span><input list="sdUnits" value="' + esc(r.place || '') + '" placeholder="Görev yeri" onchange="SonDakika.setPlace(' + i + ',this.value)"></div>';
    h += '</div>';
    // 2) Gün
    h += '<div><div class="sd-lbl">Gün</div>';
    if (!r.absent || !r.place) h += '<div class="nc-muted" style="font-size:.8rem">Önce izinli asistanı ve görev yerini belirleyin.</div>';
    else if (!r.date && !r.dayOpen) h += '<button class="btn sd-daybtn" onclick="SonDakika.openDay(' + i + ')"><i class="fas fa-calendar-alt"></i> Gün seç</button>';
    else h += '<input type="date" class="sd-date" id="sdDate' + i + '" value="' + esc(r.date || '') + '" onclick="try{this.showPicker()}catch(e){}" onchange="this.blur();SonDakika.setDate(' + i + ',this.value)">' + (r.date ? '<div class="nc-muted" style="font-size:.78rem;margin-top:3px">' + esc(dayText(r.date)) + '</div>' : '');
    h += '</div>';
    // 3) Yerine çalışacak asistan
    h += '<div><div class="sd-lbl">Yerine çalışabilecek asistanlar</div>';
    if (!r.date || !r.place || !r.absent) h += '<div class="nc-muted" style="font-size:.8rem">Görev yeri ve gün seçildiğinde uygun asistanlar listelenir.</div>';
    else {
      var list = candidates(r);
      h += '<label class="sd-tog"><input type="checkbox" ' + (r.showAll ? 'checked' : '') + ' onchange="SonDakika.toggleAll(' + i + ',this.checked)"> Tüm Asistanları Göster</label>';
      if (r.sub && !list.some(function (c) { return lc(c.name) === lc(r.sub); })) list.unshift({ name: r.sub, place: placeOn(r.sub, r.date).label, duty: '' });
      h += list.length ? '<div class="sd-cands">' + list.map(function (c) {
        var info = (c.place || 'görev yeri bilinmiyor') + (c.duty ? ' · bugün nöbetçi (' + c.duty + ')' : '');
        return '<button class="sd-cand' + (lc(c.name) === lc(r.sub) ? ' on' : '') + '" onclick="SonDakika.pick(' + i + ',this.dataset.n)" data-n="' + esc(c.name) + '"><span>' + esc(c.name) + '</span><small>' + esc(info) + '</small></button>';
      }).join('') + '</div>'
        : '<div class="nc-muted" style="font-size:.8rem">Kurallara uyan asistan bulunamadı. "Tüm Asistanları Göster" ile herkesi listeleyebilirsiniz.</div>';
    }
    h += '</div>';
    // 4) Onay / sil
    h += '<div class="sd-act"><button class="btn sd-ok" title="Onayla" ' + (r.absent && r.place && r.date && r.sub ? '' : 'disabled') + ' onclick="SonDakika.confirm(' + i + ')"><i class="fas fa-check"></i></button>' +
      '<button class="btn sd-del" title="Sil" onclick="SonDakika.del(' + i + ')"><i class="fas fa-trash"></i></button></div>';
    return h + '</div>';
  }
  function uploadsHtml() {
    var dd = st.docs || {}, when = function (x) { return x && x.at ? ' · ' + C.fmtDateTime(x.at) : ''; };
    var duty = dd.duty ? '<div><i class="fas fa-check-circle" style="color:#16a34a"></i> ' + esc(dd.duty.file) + ' — ' + Object.keys(dd.duty.days || {}).length + ' gün' + esc(when(dd.duty)) +
      ' <button class="rm" onclick="SonDakika.removeDoc(\'duty\')">Kaldır</button></div>' : '<div class="nc-muted">Yüklü nöbet listesi yok; uygulamadaki 5. Nöbet Listesi kullanılır.</div>';
    var pl = dd.places ? '<div><i class="fas fa-check-circle" style="color:#16a34a"></i> Görev yerleri: ' + esc(dd.places.file) + ' — ' + Object.keys(dd.places.units || {}).length + ' birim' + esc(when(dd.places)) +
      ' <button class="rm" onclick="SonDakika.removeDoc(\'places\')">Kaldır</button></div>' : '';
    var jk = dd.jokers ? '<div><i class="fas fa-check-circle" style="color:#16a34a"></i> Joker listesi: ' + esc(dd.jokers.file) + ' — ' + Object.keys(dd.jokers.days || {}).length + ' gün' + esc(when(dd.jokers)) +
      ' <button class="rm" onclick="SonDakika.removeDoc(\'jokers\')">Kaldır</button></div>' : '';
    return '<div class="sd-ups">' +
      '<div class="sd-up"><h4><i class="fas fa-calendar-check" style="color:#2563eb"></i> Nöbet listesi yükle</h4><div class="nc-muted">Word (.doc/.docx) veya PDF. Nöbet ertesi ve nöbet tutan asistanlar buradan öğrenilir.</div>' +
      '<input type="file" accept=".doc,.docx,.pdf" style="margin-top:8px" onchange="SonDakika.upload(\'duty\', this.files); this.value=\'\'"><div class="st">' + duty + '</div></div>' +
      '<div class="sd-up"><h4><i class="fas fa-map-marked-alt" style="color:#d97706"></i> Görev yeri belgeleri yükle</h4><div class="nc-muted">PDF: programın Görev Yerleri listesi ve/veya Joker listesi. Asistanların çalıştığı yerler buradan öğrenilir.</div>' +
      '<input type="file" accept=".pdf" multiple style="margin-top:8px" onchange="SonDakika.upload(\'places\', this.files); this.value=\'\'"><div class="st">' + (pl || jk ? pl + jk : '<div class="nc-muted">Yüklü belge yok; uygulamadaki görev yeri ve Joker bilgileri kullanılır.</div>') + '</div></div>' +
      '</div>';
  }

  // ------------------------------------------------------------------ Belge okuma
  function xmlRows(xml) {
    var doc = new DOMParser().parseFromString(xml, 'text/xml');
    return Array.prototype.map.call(doc.getElementsByTagName('w:tr'), function (tr) {
      return Array.prototype.map.call(tr.getElementsByTagName('w:tc'), function (tc) {
        return Array.prototype.map.call(tc.getElementsByTagName('w:t'), function (t) { return t.textContent; }).join('').trim();
      });
    });
  }
  function loadJsZip() {
    return new Promise(function (res, rej) {
      if (typeof JSZip !== 'undefined') return res();
      var s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
      s.onload = res; s.onerror = function () { rej(new Error('Word okuyucu yüklenemedi; internet bağlantınızı kontrol edin.')); }; document.head.appendChild(s);
    });
  }
  async function fileTableRows(file) {
    var buf = await file.arrayBuffer(), h = new Uint8Array(buf.slice(0, 8));
    if (h[0] === 0x25 && h[1] === 0x50 && h[2] === 0x44 && h[3] === 0x46) return xmlRows(await pdfToDocxTableXml(buf.slice(0)));
    if (h[0] === 0xD0 && h[1] === 0xCF && h[2] === 0x11 && h[3] === 0xE0) return xmlRows(docBinaryToDocxXml(buf));
    if (h[0] === 0x50 && h[1] === 0x4B) {
      await loadJsZip();
      var zip = await JSZip.loadAsync(buf), f = zip.file('word/document.xml');
      if (!f) throw new Error('Word belgesinde tablo bulunamadı.');
      return xmlRows(await f.async('string'));
    }
    throw new Error('Desteklenmeyen dosya türü.');
  }
  function isoOf(cell) { var m = String(cell || '').match(/(\d{2})\.(\d{2})\.(\d{4})/); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; }
  function parseDutyRows(rows) {
    if (rows.length < 2) throw new Error('Nöbet tablosu bulunamadı.');
    var head = rows[0], cols = [];
    var places = appArr('activePlaces').concat(['Yoğun Bakım', 'Servis']);
    head.forEach(function (t, i) {
      if (!i || !t) return; var u = t.toLocaleUpperCase('tr-TR');
      if (/TARİH|İCAPÇI|DOK\.KODU|SAYFA|YAYIN/.test(u)) return;
      var name = /REFAKAT/.test(u) ? 'Refakatçi' : (places.find(function (p) { return u.indexOf(p.toLocaleUpperCase('tr-TR')) >= 0; }) || '');
      if (!name) { var m = t.match(/\(([^)]+)\)/); name = tc(m ? m[1].trim() : t.replace(/NÖBETÇİ\s+ASİSTANLAR/gi, '').replace(/NÖBET/gi, '').trim()); }
      if (name) cols.push([i, name]);
    });
    var days = {};
    rows.slice(1).forEach(function (r) {
      var iso = isoOf(r[0]); if (!iso) return;
      var o = {};
      cols.forEach(function (c) { var v = String(r[c[0]] || '').trim(); if (v && v !== '-' && !/^\(?BOŞ\)?$/i.test(v)) o[c[1]] = canonName(v); });
      days[iso] = o;
    });
    if (!Object.keys(days).length) throw new Error('Nöbet listesinde tarih satırı bulunamadı.');
    return days;
  }
  function parseJokerRows(rows) {
    var head = rows[0], cols = [];
    head.forEach(function (t, i) {
      if (!i || !t || /serviste aktif|asistan sayısı/i.test(t)) return;
      var name = t.replace(/^\s*(\d+\.\s*Joker|İzin Jokeri)\s*/i, '').trim();
      if (name) cols.push([i, canonName(name)]);
    });
    var days = {};
    rows.slice(1).forEach(function (r) {
      var iso = isoOf(r[0]); if (!iso) return;
      var o = {};
      cols.forEach(function (c) { var v = String(r[c[0]] || '').trim(); if (v && v !== '-') o[c[1]] = v; });
      days[iso] = o;
    });
    return days;
  }
  // Programın "Görev Yerleri" PDF'i: büyük yazılı birim başlıkları, altlarında o birimdeki asistanlar
  async function parsePlacesPdf(buf) {
    var lib = await loadPdfJsLib(), pdf = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
    var units = {}, known = knownUnits(), names = allNames();
    var unitName = function (t) { var k = known.find(function (u) { return lc(u) === lc(t); }); return k || tc(t); };
    for (var pn = 1; pn <= pdf.numPages; pn++) {
      var page = await pdf.getPage(pn), tcn = await page.getTextContent();
      var raw = tcn.items.filter(function (it) { return it.str && it.str.trim(); }).map(function (it) {
        return { s: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0, h: Math.abs(it.transform[3]) || it.height || 10 };
      }).sort(function (a, b) { return Math.abs(a.y - b.y) > 1.5 ? b.y - a.y : a.x - b.x; });
      var items = [];
      raw.forEach(function (it) {
        var last = items[items.length - 1], gap = last ? it.x - (last.x + last.w) : Infinity;
        if (last && Math.abs(last.y - it.y) <= 1.5 && gap < Math.max(last.h, it.h) * 0.45) { last.s = last.s.replace(/\s+$/, '') + (gap > 0.5 ? ' ' : '') + it.s.replace(/^\s+/, ''); last.w = it.x + it.w - last.x; }
        else items.push(Object.assign({}, it));
      });
      var heads = items.filter(function (it) { return it.h >= 12.3 && !/GÖREV YERİ LİSTESİ|ÜNİVERSİTESİ|FAKÜLTESİ|Prof\.|Başkan/i.test(it.s); });
      var rowsY = []; heads.forEach(function (hd) { if (!rowsY.some(function (y) { return Math.abs(y - hd.y) < 3; })) rowsY.push(hd.y); });
      rowsY.sort(function (a, b) { return b - a; });
      rowsY.forEach(function (y, ri) {
        var hs = heads.filter(function (hd) { return Math.abs(hd.y - y) < 3; });
        var bottom = ri + 1 < rowsY.length ? rowsY[ri + 1] : -Infinity;
        var lines = items.filter(function (it) { return it.h < 12.3 && it.y < y - 2 && it.y > bottom + 2 && !/Prof\.|Başkan|Anabilim/i.test(it.s); });
        hs.forEach(function (hd) {
          var cx = hd.x + hd.w / 2, u = unitName(hd.s.trim());
          var mine = lines.filter(function (ln) {
            var lcx = ln.x + ln.w / 2, best = hs.reduce(function (b, o) { return Math.abs(o.x + o.w / 2 - lcx) < Math.abs(b.x + b.w / 2 - lcx) ? o : b; }, hs[0]);
            return best === hd;
          }).sort(function (a, b) { return b.y - a.y; });
          var ppl = [];
          for (var k = 0; k < mine.length; k++) {
            var t = mine[k].s.trim();
            // hücreye sığmayıp alt satıra kayan uzun adlar birleştirilir
            if (k + 1 < mine.length && !names.some(function (n) { return lc(n) === lc(t); }) && names.some(function (n) { return lc(n) === lc(t + ' ' + mine[k + 1].s.trim()); })) { t = t + ' ' + mine[k + 1].s.trim(); k++; }
            ppl.push(canonName(t));
          }
          if (ppl.length) units[u] = (units[u] || []).concat(ppl);
        });
      });
    }
    if (!Object.keys(units).length) throw new Error('Görev yeri belgesinde birim ve asistan bulunamadı.');
    return units;
  }
  async function upload(kind, files) {
    files = Array.prototype.slice.call(files || []); if (!files.length) return;
    var docsCopy = JSON.parse(JSON.stringify(st.docs || {})), notes = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i], at = new Date().toISOString();
      try {
        if (kind === 'duty') {
          docsCopy.duty = { file: f.name, at: at, days: parseDutyRows(await fileTableRows(f)) };
          notes.push(f.name + ': ' + Object.keys(docsCopy.duty.days).length + ' günlük nöbet listesi okundu.');
        } else {
          var buf = await f.arrayBuffer(), rows = null;
          try { rows = xmlRows(await pdfToDocxTableXml(buf.slice(0))); } catch (e) { rows = null; }
          if (rows && rows.length > 1 && /joker/i.test(rows[0].join(' '))) {
            docsCopy.jokers = { file: f.name, at: at, days: parseJokerRows(rows) };
            notes.push(f.name + ': Joker listesi — ' + Object.keys(docsCopy.jokers.days).length + ' gün okundu.');
          } else {
            docsCopy.places = { file: f.name, at: at, units: await parsePlacesPdf(buf.slice(0)) };
            var u = docsCopy.places.units;
            notes.push(f.name + ': Görev yerleri — ' + Object.keys(u).map(function (k) { return k + ' (' + u[k].length + ')'; }).join(', '));
          }
        }
      } catch (e) { notes.push(f.name + ': okunamadı — ' + (e && e.message ? e.message : e)); }
    }
    try {
      st.lastSave = Date.now();
      if (await writeKey(DOCS_KEY, docsCopy, 'docsRow')) st.docs = docsCopy;
      st.lastSave = Date.now();
    } catch (e) { notes.push('Kaydedilemedi: ' + C.friendlyError(e)); }
    render();
    C.dialog({ title: 'Belge yükleme', message: notes.join('\n'), cancelText: null });
  }

  // ------------------------------------------------------------------ Çıktılar (Word / PDF / PNG)
  // Çıktıda izinli kişinin adı yer almaz; her kayıt için gün, yerine görevlendirilen asistan ve görev yeri yazılır.
  function exportRows() {
    return st.recs.filter(function (r) { return r.confirmed; }).slice().sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  }
  function exportTitle(rows) {
    var months = []; rows.forEach(function (r) { var m = C.TR_MONTHS[parseInt(r.date.slice(5, 7), 10) - 1] + ' ' + r.date.slice(0, 4); if (months.indexOf(m) < 0) months.push(m); });
    if (!months.length) { var d = new Date(); months.push(C.TR_MONTHS[d.getMonth()] + ' ' + d.getFullYear()); }
    return { inst: 'SELÇUK ÜNİVERSİTESİ TIP FAKÜLTESİ NÖROLOJİ AD.', title: months.join(' – ') + ' Olağan Dışı Çalışma Yeri Bilgilendirmesi',
             notice: String(st.notice || '').trim() };
  }
  function docDef(rows) {
    var t = exportTitle(rows);
    var hd = function (x) { return { text: x, bold: true, fillColor: '#dbeafe', color: '#1e3a8a', alignment: 'center' }; };
    var body = [[hd('Tarih'), hd('Görev Yeri'), hd('Görevlendirilen Asistan')]].concat(rows.map(function (r) {
      return [{ text: dayText(r.date), alignment: 'center' }, { text: r.place || '', alignment: 'center', color: '#b45309', bold: true }, { text: r.sub, alignment: 'center', bold: true, color: '#15803d' }];
    }));
    return {
      pageSize: 'A4', pageMargins: [40, 34, 40, 34],
      content: [
        { text: t.inst, fontSize: 13, bold: true, alignment: 'center' },
        { text: t.title, fontSize: 12, bold: true, alignment: 'center', margin: [0, 4, 0, 12], color: '#0f172a' }
      ].concat(t.notice ? [{ table: { widths: ['*'], body: [[{ text: t.notice, margin: [4, 3, 4, 3] }]] },
          layout: { hLineWidth: function () { return 0.8; }, vLineWidth: function () { return 0.8; }, hLineColor: function () { return '#0d9488'; }, vLineColor: function () { return '#0d9488'; },
                    fillColor: function () { return '#f0fdfa'; } }, margin: [0, 0, 0, 12] }] : [])
      .concat(rows.length ? [{ table: { headerRows: 1, widths: ['*', '*', '*'], body: body },
          layout: { hLineWidth: function () { return 0.5; }, vLineWidth: function () { return 0.5; }, hLineColor: function () { return '#94a3b8'; }, vLineColor: function () { return '#94a3b8'; },
                    paddingTop: function () { return 5; }, paddingBottom: function () { return 5; } } }] : []),
      defaultStyle: { fontSize: 11 }
    };
  }
  function exp(kind) {
    var rows = exportRows();
    if (!rows.length && !String(st.notice || '').trim()) { C.dialog({ title: 'Çıktı', message: 'Onaylanmış kayıt veya duyuru yok.', cancelText: null }); return; }
    var fname = 'olagan_disi_calisma_yeri_bilgilendirmesi';
    if (kind === 'word') {
      var t = exportTitle(rows);
      var html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>Olağan Dışı Çalışma Yeri Bilgilendirmesi</title>' +
        '<style>@page WordSection1{size:21cm 29.7cm;margin:1.5cm}div.WordSection1{page:WordSection1}body{font-family:Arial;font-size:11pt}h1{font-size:13pt;text-align:center;margin:0}h2{font-size:12pt;text-align:center;margin:4pt 0 12pt}' +
        'table{border-collapse:collapse;width:100%}th,td{border:0.5pt solid #94a3b8;padding:5pt;text-align:center}th{background:#dbeafe;color:#1e3a8a}td.p{color:#b45309;font-weight:bold}td.s{color:#15803d;font-weight:bold}' +
        'p.duyuru{border:0.8pt solid #0d9488;background:#f0fdfa;padding:5pt 7pt;margin:0 0 12pt;text-align:left}</style></head><body><div class="WordSection1">' +
        '<h1>' + esc(t.inst) + '</h1><h2>' + esc(t.title) + '</h2>' +
        (t.notice ? '<p class="duyuru">' + esc(t.notice).replace(/\n/g, '<br>') + '</p>' : '') +
        (rows.length ? '<table><thead><tr><th>Tarih</th><th>Görev Yeri</th><th>Görevlendirilen Asistan</th></tr></thead><tbody>' +
        rows.map(function (r) { return '<tr><td>' + esc(dayText(r.date)) + '</td><td class="p">' + esc(r.place || '') + '</td><td class="s">' + esc(r.sub) + '</td></tr>'; }).join('') +
        '</tbody></table>' : '') + '</div></body></html>';
      var blob = new Blob(['\ufeff', html], { type: 'application/msword' });
      var NC = window.NobetCloud;
      if (NC && NC.deliverFile) { NC.deliverFile(blob, fname + '.doc', 'application/msword'); return; } // telefonda dosya olarak paylaşılır
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname + '.doc';
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 200);
      return;
    }
    if (typeof pdfMake === 'undefined') { C.dialog({ title: 'Çıktı', message: 'PDF kütüphanesi yüklenemedi; internet bağlantınızı kontrol edin.', cancelText: null }); return; }
    var NC = window.NobetCloud, touch = !!(NC && NC.isTouchDevice && NC.isTouchDevice());
    // Telefon/tablette çıktı, geçici bir internet adresi yerine dosyanın kendisi olarak paylaşılır (resim JPG olarak)
    if (kind === 'pdf') {
      var pd = pdfMake.createPdf(docDef(rows));
      if (touch) pd.getBlob(function (b) { NC.deliverFile(b, fname + '.pdf', 'application/pdf'); }); else pd.download(fname + '.pdf');
    } else if (kind === 'png') {
      if (touch && NC.pdfToJpegFile) NC.pdfToJpegFile(pdfMake.createPdf(docDef(rows)), fname).then(function (f) { NC.deliverFile(f, f.name, 'image/jpeg'); }, function () { downloadPdfMakeAsPng(docDef(rows), fname + '.png'); });
      else downloadPdfMakeAsPng(docDef(rows), fname + '.png');
    }
  }

  // ------------------------------------------------------------------ Dışa açık işlemler
  function rec(i) { return st.recs[i]; }
  window.SonDakika = {
    open: async function () {
      ensureModal(); $('sdModal').style.display = 'flex'; st.open = true;
      try { await Promise.all([load(), loadPermits()]); } catch (e) { $('sdBody').innerHTML = '<div class="nc-err">' + esc(C.friendlyError(e)) + '</div>'; return; }
      render(); watch();
    },
    close: function () { if ($('sdModal')) $('sdModal').style.display = 'none'; st.open = false; if (st.saveT) saveNow(); },
    add: function () { st.recs.push({ id: uid(), absent: '', place: '', date: '', sub: '', confirmed: false, showAll: false }); render(); saveSoon(); },
    setAbsent: function (i, v) {
      var r = rec(i); if (!r) return;
      r.absent = canonName(v); r.place = r.absent ? (staticPlace(r.absent) || r.place || '') : ''; r.sub = '';
      if (r.absent && !r.place) toast('Görev yeri bulunamadı; lütfen görev yerini yazın.', '');
      render(); saveSoon();
    },
    setNotice: function (v) {
      st.notice = String(v || '');
      saveSoon();
      // çıktı düğmeleri: kayıt veya duyuru varsa etkin
      var on = st.recs.some(function (r) { return r.confirmed; }) || !!st.notice.trim();
      document.querySelectorAll('#sdBody .sd-exp .btn').forEach(function (b) { b.disabled = !on; });
    },
    setPlace: function (i, v) { var r = rec(i); if (!r) return; r.place = String(v || '').trim(); render(); saveSoon(); },
    openDay: function (i) {
      var r = rec(i); if (!r) return; r.dayOpen = true; render();
      var el = $('sdDate' + i); if (el) { el.focus(); try { if (el.showPicker) el.showPicker(); } catch (e) {} }
    },
    setDate: function (i, v) { var r = rec(i); if (!r) return; r.date = v || ''; r.sub = ''; render(); saveSoon(); },
    toggleAll: function (i, on) { var r = rec(i); if (!r) return; r.showAll = !!on; render(); saveSoon(); },
    pick: function (i, n) { var r = rec(i); if (!r) return; r.sub = n; render(); saveSoon(); },
    confirm: function (i) { var r = rec(i); if (!r || !(r.absent && r.place && r.date && r.sub)) return; r.confirmed = true; render(); saveNow(); toast('Kayıt onaylandı; bildirim için "Kullanıcılara Bildirim Gönder"e basın', 'ok'); },
    notify: notify,
    edit: function (i) { var r = rec(i); if (!r) return; r.confirmed = false; render(); saveSoon(); },
    del: function (i) {
      var r = rec(i); if (!r) return;
      C.dialog({ title: 'Kaydı Sil', message: (r.absent ? r.absent + (r.date ? ' — ' + dayText(r.date) : '') + ' kaydı' : 'Bu kayıt') + ' silinecek. Devam edilsin mi?', danger: true, okText: 'Sil' })
        .then(function (ok) { if (!ok) return; st.recs.splice(st.recs.indexOf(r), 1); render(); saveNow(); });
    },
    upload: upload,
    removeDoc: function (kind) {
      C.dialog({ title: 'Belgeyi Kaldır', message: 'Yüklenen belgeden okunan bilgiler kaldırılacak; öneriler uygulamadaki bilgilerle yapılır. Devam edilsin mi?', danger: true, okText: 'Kaldır' })
        .then(async function (ok) {
          if (!ok) return;
          var d = JSON.parse(JSON.stringify(st.docs || {})); delete d[kind];
          try { if (await writeKey(DOCS_KEY, d, 'docsRow')) st.docs = d; } catch (e) { C.dialog({ title: 'Kaldırılamadı', message: C.friendlyError(e), cancelText: null }); }
          render();
        });
    },
    exp: exp,
    // test kancası: verilen kayıt için öneriler (hiçbir şey kaydetmez)
    _candidates: function (r) { return candidates(r); }, _placeOn: placeOn, _state: st
  };
  // Başka bir bilgisayarda yapılan değişiklikler ekran açıkken anında gelir
  function watch() {
    if (st.channel) return;
    try {
      st.channel = C.getClient().channel('son-dakika-' + Math.random().toString(36).slice(2))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, function (p) {
          var k = p && ((p.new && p.new.key) || (p.old && p.old.key));
          // kendi kaydımızın bildirimi (son 3 sn) ve bekleyen kayıt varken yeniden yüklenmez
          if ((k === KEY || k === DOCS_KEY) && st.open && !st.saveT && Date.now() - (st.lastSave || 0) > 3000) {
            load().then(render).catch(function () {});
          }
        }).subscribe();
    } catch (e) {}
  }
})();
