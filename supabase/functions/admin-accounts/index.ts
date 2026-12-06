// Yönetici hesap işlemleri: aktivasyon/sıfırlama kodu üretme, pasife alma (oturum iptali),
// kullanıcı adı değiştirme ve asistan silme. Yalnızca app_admins tablosundaki kullanıcılar çağırabilir.
import { createClient } from "jsr:@supabase/supabase-js@2.45.4";
import {
  corsHeaders, json, HttpError, serviceClient, staffEmail, normalizeUsername, isValidUsername,
  suggestUsername, generateCode, hashCode, STAFF_PW_PREFIX, notifyPush,
  getAdminConfig, adminEmailOf, adminPasswordSession, randomSecret,
} from "../_shared/util.ts";

// Yönetici şifresi de serbest (kullanıcı kararı): Supabase'in 6 karakter alt sınırı için ön ekle saklanır.
// Eski (ön eksiz) şifreler de kabul edilir; giriş sayfası önce ön ekli, sonra ön eksiz dener.
const adminAuthPassword = (p: string) => STAFF_PW_PREFIX + p;

// Mevcut şifreyi doğrular (ön ekli veya eski ön eksiz biçim)
async function verifyCurrentPassword(email: string, current: string): Promise<boolean> {
  if (!current) return false;
  const anon = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
  for (const pw of [adminAuthPassword(current), current]) {
    const { data, error } = await anon.auth.signInWithPassword({ email, password: pw });
    if (!error && data?.session) { await anon.auth.signOut(); return true; }
  }
  return false;
}

const ACTIVATION_TTL_HOURS = 72;
const RESET_TTL_HOURS = 24;
const BAN_FOREVER = "876000h"; // ~100 yıl

type Admin = ReturnType<typeof serviceClient>;

// Şifresiz yönetim (kullanıcı kararı, 2026-11-27): kullanıcı oturumu olmayan çağrı yönetici kabul edilir.
// Personel oturumuyla gelen çağrı reddedilir (personel yetki yükseltemez). Dönüş: kullanıcı kimliği veya null.
// Kilit ("Admin ekranını şifrele") açıkken yalnızca app_admins kaydı olan oturum kabul edilir.
async function requireAdmin(req: Request, svc: Admin): Promise<string | null> {
  const locked = (await getAdminConfig(svc)).lock_enabled;
  const needLogin = () => new HttpError(401, "Yönetici girişi gerekli. Admin Paneli'ni açıp kullanıcı adı ve şifrenizle giriş yapın.");
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) { if (locked) throw needLogin(); return null; }
  const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data } = await userClient.auth.getUser();
  if (!data?.user) { if (locked) throw needLogin(); return null; } // anon anahtarı / oturumsuz
  const { data: adm } = await svc.from("app_admins").select("user_id").eq("user_id", data.user.id).maybeSingle();
  if (adm) return data.user.id;
  const { data: staff } = await svc.from("assistants").select("id").eq("auth_user_id", data.user.id).maybeSingle();
  if (staff) throw new HttpError(403, "Bu işlem için yönetici yetkisi gerekir.");
  if (locked) throw needLogin();
  return data.user.id;
}

async function audit(svc: Admin, actor: string | null, action: string, rowId: string | null, info: Record<string, unknown>) {
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: rowId, action, actor, new_data: info });
}

async function getAssistant(svc: Admin, id: unknown) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(400, "Geçersiz asistan.");
  const { data, error } = await svc.from("assistants").select("*").eq("id", id).maybeSingle();
  if (error) throw new HttpError(500, "Asistan okunamadı.");
  if (!data) throw new HttpError(404, "Asistan bulunamadı.");
  return data;
}

async function uniqueUsername(svc: Admin, base: string, excludeId?: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? base : `${base}${i + 1}`;
    let q = svc.from("assistants").select("id").eq("username", candidate);
    if (excludeId) q = q.neq("id", excludeId);
    const { data } = await q.maybeSingle();
    if (!data) return candidate;
  }
  throw new HttpError(409, "Benzersiz kullanıcı adı üretilemedi.");
}

async function revokeOpenCodes(svc: Admin, assistantId: string) {
  await svc.from("account_codes").update({ revoked_at: new Date().toISOString() })
    .eq("assistant_id", assistantId).is("used_at", null).is("revoked_at", null);
}

// Kod düz metin saklanmaz (yalnızca özeti). requestId: kod bir "Kod İste" talebi için üretildiyse o talep.
async function issueCode(svc: Admin, actor: string | null, assistantId: string, purpose: "activation" | "reset", ttlHours: number, requestId: string | null = null) {
  await revokeOpenCodes(svc, assistantId);
  const code = generateCode();
  const expires = new Date(Date.now() + ttlHours * 3600_000).toISOString();
  const { error } = await svc.from("account_codes").insert({
    assistant_id: assistantId, purpose, code_hash: await hashCode(code), expires_at: expires, created_by: actor, request_id: requestId,
  });
  if (error) throw new HttpError(500, "Kod kaydedilemedi.");
  return { code, expires_at: expires };
}

const REQUEST_TTL_HOURS = 24; // yanıtlanmayan talep 24 saat sonra geçersiz
const CLEAR_DEVICE = { push_endpoint: null, push_p256dh: null, push_auth: null, code_view: null };

// "Kod İste" talebi için kod üretir ve yalnızca talebi oluşturan cihaza gönderir.
// Cihaza ulaşılamazsa kod yöneticiye gösterilir (kişiye kendisi iletir).
async function issueRequestCode(svc: Admin, actor: string | null, requestId: unknown) {
  if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(requestId)) throw new HttpError(400, "Geçersiz talep.");
  const { data: r } = await svc.from("code_requests").select("id, assistant_id, short_no, status, created_at").eq("id", requestId).maybeSingle();
  if (!r) throw new HttpError(404, "Talep bulunamadı.");
  if (r.status !== "pending" && r.status !== "code_issued") throw new HttpError(409, r.status === "completed" ? "Bu talep tamamlanmış." : "Bu talep iptal edilmiş.");
  if (Date.now() - new Date(r.created_at).getTime() > REQUEST_TTL_HOURS * 3600_000) {
    await svc.from("code_requests").update({ status: "cancelled", cancel_reason: "Süresi doldu", cancelled_at: new Date().toISOString(), ...CLEAR_DEVICE }).eq("id", r.id);
    throw new HttpError(409, "Talebin süresi dolmuş (24 saat). Kişi yeniden kod istemeli.");
  }
  const a = await getAssistant(svc, r.assistant_id);
  if (!a.is_active) throw new HttpError(409, "Pasif asistan için kod üretilemez.");
  const purpose = a.auth_user_id && a.account_status === "active" ? "reset" : "activation";
  const c = await issueCode(svc, actor, a.id, purpose, purpose === "reset" ? RESET_TTL_HOURS : ACTIVATION_TTL_HOURS, r.id);
  // Durum kod gönderilmeden önce güncellenir: push-notify yalnızca "code_issued" talebe gönderir
  const { data: upd } = await svc.from("code_requests").update({ status: "code_issued", code_issued_at: new Date().toISOString(), code_expires_at: c.expires_at, code_delivered: false, code_view: c.code })
    .eq("id", r.id).in("status", ["pending", "code_issued"]).select("id");
  if (!upd?.length) throw new HttpError(409, "Talep bu sırada değişti; listeyi yenileyin.");
  const pr = await notifyPush({ type: "request_code", request_id: r.id, code: c.code, username: a.username });
  const delivered = (pr?.results ?? []).reduce((n, x) => n + (x?.ok ?? 0), 0) > 0;
  if (delivered) await svc.from("code_requests").update({ code_delivered: true }).eq("id", r.id);
  await audit(svc, actor, purpose === "reset" ? "issue_reset" : "issue_activation", a.id, { request_id: r.id, delivered });
  const base = { request_id: r.id, short_no: r.short_no, assistant_id: a.id, full_name: a.full_name, username: a.username, expires_at: c.expires_at, delivered };
  return { ...base, code: c.code };
}

async function cancelRequest(svc: Admin, actor: string | null, requestId: unknown) {
  if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(requestId)) throw new HttpError(400, "Geçersiz talep.");
  const { data: upd } = await svc.from("code_requests").update({ status: "cancelled", cancel_reason: "Yönetici iptal etti", cancelled_at: new Date().toISOString(), ...CLEAR_DEVICE })
    .eq("id", requestId).in("status", ["pending", "code_issued"]).select("id, assistant_id");
  if (!upd?.length) throw new HttpError(409, "Talep zaten kapanmış.");
  // Bu talep için üretilmiş, henüz kullanılmamış kod geçersiz olur
  await svc.from("account_codes").update({ revoked_at: new Date().toISOString() }).eq("request_id", requestId).is("used_at", null).is("revoked_at", null);
  await audit(svc, actor, "cancel_code_request", upd[0].assistant_id, { request_id: requestId });
  return { ok: true };
}

// Son Dakika İzni: onaylı kayıt için görevlendirilen asistana bildirim (yönetici düğmesiyle; tekrar gönderilebilir)
const lcTr = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
async function sonDakikaNotify(svc: Admin, actor: string | null, recordId: unknown) {
  if (typeof recordId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(recordId)) throw new HttpError(400, "Geçersiz kayıt.");
  const { data: row } = await svc.from("app_settings").select("value").eq("key", "son_dakika").maybeSingle();
  const rec = ((row?.value as any)?.records ?? []).find((x: any) => x && x.id === recordId);
  if (!rec || !rec.confirmed || !rec.sub || !rec.date) throw new HttpError(409, "Kayıt bulunamadı veya onaylı değil. Kaydedip tekrar deneyin.");
  const sentKey = [lcTr(rec.sub), rec.date, lcTr(rec.place)].join("|").slice(0, 300);
  // Aynı kayıt için birden çok gönderime izin verilir (kullanıcı kararı); her gönderim ayrı kaydedilir
  const pr = await notifyPush({ type: "son_dakika_one", record_id: recordId });
  const res = (pr?.results ?? [])[0] as { ok?: number; to?: number; matched?: boolean } | undefined;
  const delivered = res?.ok ?? 0;
  if (!delivered) return { ok: true, delivered: 0, reason: res?.matched === false ? "no_assistant" : "no_device", sent_key: sentKey };
  const { error } = await svc.from("son_dakika_notices").insert({ record_id: recordId, sent_key: sentKey, delivered });
  if (error) console.warn("gönderim kaydı yazılamadı:", error.message);
  await audit(svc, actor, "son_dakika_notify", null, { record_id: recordId, delivered });
  return { ok: true, delivered, sent_key: sentKey };
}

async function setBan(svc: Admin, authUserId: string, banned: boolean) {
  const { error } = await svc.auth.admin.updateUserById(authUserId, { ban_duration: banned ? BAN_FOREVER : "none" });
  if (error && !/not found/i.test(error.message)) throw new HttpError(500, "Hesap erişimi güncellenemedi.");
}

// Açık taleplerin kodları (yalnızca yönetici; süresi dolmamış "Kod Üretildi" talepleri)
async function listRequestCodes(svc: Admin) {
  const { data } = await svc.from("code_requests").select("id, code_view, code_expires_at").eq("status", "code_issued")
    .not("code_view", "is", null).gt("code_expires_at", new Date().toISOString());
  return { codes: (data ?? []).map((r) => ({ request_id: r.id, code: r.code_view, expires_at: r.code_expires_at })) };
}

// ---------------- Yönetici ayarları (kullanıcı adı, şifre, ekran kilidi)
// Oturum açmış yönetici (actor) mevcut şifre sormadan değiştirebilir; şifresiz modda (actor yok) şifre varsa mevcut şifre istenir.
async function adminUser(svc: Admin) {
  const c = await getAdminConfig(svc);
  if (!c.user_id) throw new HttpError(409, "Yönetici hesabı bulunamadı.");
  const email = await adminEmailOf(svc, c.user_id);
  if (!email) throw new HttpError(409, "Yönetici hesabı bulunamadı.");
  return { c, email };
}
async function checkCurrent(actor: string | null, c: { has_password: boolean; user_id: string | null }, email: string, current: unknown) {
  if (!c.has_password || (actor && actor === c.user_id)) return; // yalnızca yönetici hesabının kendi oturumu şifresiz geçer
  if (!(await adminPasswordSession(email, String(current ?? "")))) throw new HttpError(403, "Mevcut yönetici şifresi hatalı.");
}
async function saveConfig(svc: Admin, patch: Record<string, unknown>) {
  const { error } = await svc.from("admin_config").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", 1);
  if (error) throw new HttpError(500, "Yönetici ayarı kaydedilemedi.");
}
async function setAuthPassword(svc: Admin, userId: string, pw: string) {
  const { error } = await svc.auth.admin.updateUserById(userId, { password: STAFF_PW_PREFIX + pw });
  if (error) throw new HttpError(500, "Şifre kaydedilemedi.");
}
async function adminSettings(svc: Admin, actor: string | null, action: string, body: Record<string, any>) {
  const { c, email } = await adminUser(svc);
  const status = async () => { const n = await getAdminConfig(svc); return { username: n.username, has_password: n.has_password, lock_enabled: n.lock_enabled }; };
  switch (action) {
    case "admin_status": return await status();
    case "admin_set_username": {
      await checkCurrent(actor, c, email, body.current_password);
      const u = normalizeUsername(body.username);
      if (!isValidUsername(u)) throw new HttpError(400, "Kullanıcı adı 3-32 karakter olmalı; harf, rakam, nokta, tire veya alt çizgi kullanılabilir.");
      const { data: clash } = await svc.from("assistants").select("id").eq("username", u).maybeSingle();
      if (clash) throw new HttpError(409, "Bu kullanıcı adı bir asistan tarafından kullanılıyor.");
      await saveConfig(svc, { username: u });
      await audit(svc, actor, "admin_set_username", null, { username: u });
      return await status();
    }
    case "admin_remove_username": {
      await checkCurrent(actor, c, email, body.current_password);
      await setAuthPassword(svc, c.user_id!, randomSecret());
      await saveConfig(svc, { username: null, has_password: false, lock_enabled: false });
      await audit(svc, actor, "admin_remove_username", null, {});
      return await status();
    }
    case "admin_set_password": {
      await checkCurrent(actor, c, email, body.current_password);
      const pw = String(body.password ?? "");
      if (!pw || pw.length > 64) throw new HttpError(400, "Şifre boş olamaz (en çok 64 karakter).");
      await setAuthPassword(svc, c.user_id!, pw);
      await saveConfig(svc, { has_password: true });
      await audit(svc, actor, "admin_set_password", null, {});
      return await status();
    }
    case "admin_remove_password": {
      await checkCurrent(actor, c, email, body.current_password);
      await setAuthPassword(svc, c.user_id!, randomSecret());
      await saveConfig(svc, { has_password: false, lock_enabled: false });
      await audit(svc, actor, "admin_remove_password", null, {});
      return await status();
    }
    case "admin_set_lock": {
      if (body.enabled === true) {
        if (!c.username || !c.has_password) throw new HttpError(409, "Önce yönetici kullanıcı adı ve şifresi oluşturun.");
        // Kilit açılırken şifre doğrulanır; yönetici oturumu döner (kilitlendikten sonra panel açık kalsın)
        const session = await adminPasswordSession(email, String(body.password ?? ""));
        if (!session) throw new HttpError(403, "Yönetici şifresi hatalı.");
        await saveConfig(svc, { lock_enabled: true });
        await audit(svc, actor, "admin_lock_on", null, {});
        return { ...(await status()), access_token: session.access_token, refresh_token: session.refresh_token };
      }
      await saveConfig(svc, { lock_enabled: false });
      await audit(svc, actor, "admin_lock_off", null, {});
      return await status();
    }
  }
  throw new HttpError(400, "Bilinmeyen işlem.");
}

// Yönetici duyurusu: tüm veya seçilen aktif asistanların bildirim açık (çıkış yapılmamış) cihazlarına
async function announce(svc: Admin, actor: string | null, body: Record<string, any>) {
  const text = String(body.body ?? "").trim(), title = String(body.title ?? "").trim().slice(0, 120);
  if (!text) throw new HttpError(400, "Duyuru metni boş olamaz.");
  if (text.length > 2000) throw new HttpError(400, "Duyuru en çok 2000 karakter olabilir.");
  const all = body.all === true;
  const { data: act } = await svc.from("assistants").select("id, full_name").eq("is_active", true);
  const ids: string[] = Array.isArray(body.assistant_ids) ? body.assistant_ids.map(String) : [];
  const targets = (act ?? []).filter((a) => all || ids.includes(a.id));
  if (!targets.length) throw new HttpError(400, "Duyurunun gideceği asistanı seçin.");
  const { data: row, error } = await svc.from("announcements").insert({ title: title || null, body: text, target_all: all, target_ids: all ? [] : targets.map((a) => a.id) }).select("id").single();
  if (error || !row) throw new HttpError(500, "Duyuru kaydedilemedi.");
  const pr = await notifyPush({ type: "announce", announcement_id: row.id });
  const delivered = (pr?.results ?? []).reduce((n: number, r: any) => n + (r?.ok ?? 0), 0);
  await svc.from("announcements").update({ delivered }).eq("id", row.id);
  const { data: subs } = await svc.from("push_subscriptions").select("assistant_id").eq("role", "staff").is("signed_out_at", null).in("assistant_id", targets.map((a) => a.id));
  const withDev = new Set((subs ?? []).map((x) => x.assistant_id));
  await audit(svc, actor, "announce", null, { announcement_id: row.id, persons: targets.length, delivered });
  return { ok: true, id: row.id, persons: targets.length, delivered, no_device: targets.filter((a) => !withDev.has(a.id)).map((a) => a.full_name) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json(req, { error: "Yalnızca POST" }, 405);
  const svc = serviceClient();
  try {
    const actor = await requireAdmin(req, svc);
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "");

    switch (action) {
      // Toplu aktivasyon kodu (hesabı olmayan veya henüz aktive etmemiş asistanlar için)
      case "issue_activation": {
        const ids: unknown[] = Array.isArray(body.assistant_ids) ? body.assistant_ids.slice(0, 200) : [];
        if (ids.length === 0) throw new HttpError(400, "Asistan seçilmedi.");
        const results = [];
        for (const id of ids) {
          const a = await getAssistant(svc, id);
          if (!a.is_active) { results.push({ assistant_id: a.id, full_name: a.full_name, error: "Pasif asistan" }); continue; }
          if (a.account_status === "active" && a.auth_user_id) {
            results.push({ assistant_id: a.id, full_name: a.full_name, username: a.username, error: "Hesap zaten aktif (gerekirse şifre sıfırlayın)" });
            continue;
          }
          let username = a.username;
          if (!username) {
            username = await uniqueUsername(svc, suggestUsername(a.full_name), a.id);
          }
          const { error: upErr } = await svc.from("assistants").update({ username, account_status: "pending" }).eq("id", a.id);
          if (upErr) throw new HttpError(500, "Asistan güncellenemedi.");
          const c = await issueCode(svc, actor, a.id, "activation", ACTIVATION_TTL_HOURS);
          results.push({ assistant_id: a.id, full_name: a.full_name, username, ...c });
          await audit(svc, actor, "issue_activation", a.id, { username });
        }
        return json(req, { results });
      }

      case "issue_reset": {
        const a = await getAssistant(svc, body.assistant_id);
        if (!a.is_active) throw new HttpError(409, "Pasif asistan için sıfırlama başlatılamaz.");
        if (!a.auth_user_id || a.account_status !== "active") throw new HttpError(409, "Bu asistanın aktif hesabı yok; aktivasyon kodu üretin.");
        const c = await issueCode(svc, actor, a.id, "reset", RESET_TTL_HOURS);
        await audit(svc, actor, "issue_reset", a.id, {});
        return json(req, { assistant_id: a.id, full_name: a.full_name, username: a.username, ...c });
      }

      case "issue_request_code": return json(req, await issueRequestCode(svc, actor, body.request_id));
      case "list_request_codes": return json(req, await listRequestCodes(svc));
      case "announce": return json(req, await announce(svc, actor, body));
      case "admin_status": case "admin_set_username": case "admin_remove_username": case "admin_set_password":
      case "admin_remove_password": case "admin_set_lock":
        return json(req, await adminSettings(svc, actor, action, body));
      case "cancel_code_request": return json(req, await cancelRequest(svc, actor, body.request_id));
      case "son_dakika_notify": return json(req, await sonDakikaNotify(svc, actor, body.record_id));

      case "set_active": {
        const a = await getAssistant(svc, body.assistant_id);
        const active = body.active === true;
        const { data: upd, error } = await svc.from("assistants").update({ is_active: active }).eq("id", a.id).select("*").single();
        if (error) throw new HttpError(500, "Durum güncellenemedi.");
        if (!active) await revokeOpenCodes(svc, a.id);
        if (a.auth_user_id) await setBan(svc, a.auth_user_id, !active);
        await audit(svc, actor, active ? "activate" : "deactivate", a.id, {});
        return json(req, { assistant: upd });
      }

      // Yönetici kendi giriş e-postasını / şifresini değiştirir (mevcut şifre doğrulanır)
      case "set_own_account": {
        if (!actor) throw new HttpError(400, "Şifresiz yönetim modunda yönetici hesabı ayarı yoktur.");
        const { data: me } = await svc.auth.admin.getUserById(actor);
        const currentEmail = me?.user?.email ?? "";
        if (!(await verifyCurrentPassword(currentEmail, String(body.current_password ?? "")))) {
          throw new HttpError(400, "Mevcut şifre hatalı.");
        }
        const patch: Record<string, unknown> = {};
        const newEmail = String(body.email ?? "").trim().toLowerCase();
        if (newEmail && newEmail !== currentEmail.toLowerCase()) {
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(newEmail) || newEmail.length > 200) throw new HttpError(400, "Geçerli bir e-posta adresi yazın.");
          patch.email = newEmail; patch.email_confirm = true;
        }
        if (body.password !== undefined && body.password !== null && body.password !== "") {
          const pw = String(body.password);
          if ([...pw].length > 64) throw new HttpError(400, "Şifre en fazla 64 karakter olabilir.");
          patch.password = adminAuthPassword(pw);
        }
        if (!Object.keys(patch).length) throw new HttpError(400, "Değiştirilecek bir şey yok.");
        const { data: upd, error } = await svc.auth.admin.updateUserById(actor, patch);
        if (error) {
          if (/already|exists|registered/i.test(error.message)) throw new HttpError(409, "Bu e-posta başka bir hesapta kullanılıyor.");
          throw new HttpError(500, "Hesap bilgileri güncellenemedi.");
        }
        await audit(svc, actor, "admin_set_own_account", null, { email_changed: !!patch.email, password_changed: !!patch.password });
        return json(req, { ok: true, email: upd.user?.email ?? currentEmail });
      }

      case "set_username": {
        const a = await getAssistant(svc, body.assistant_id);
        const username = normalizeUsername(body.username);
        if (!isValidUsername(username)) throw new HttpError(400, "Kullanıcı adı 3-32 karakter olmalı; yalnızca a-z, 0-9, nokta, tire, alt çizgi.");
        const { data: clash } = await svc.from("assistants").select("id").eq("username", username).neq("id", a.id).maybeSingle();
        if (clash || (await getAdminConfig(svc)).username === username) throw new HttpError(409, "Bu kullanıcı adı kullanılıyor.");
        if (a.auth_user_id) {
          const { error } = await svc.auth.admin.updateUserById(a.auth_user_id, { email: staffEmail(username), email_confirm: true });
          if (error) throw new HttpError(500, "Giriş adı güncellenemedi.");
        }
        const { data: upd, error } = await svc.from("assistants").update({ username }).eq("id", a.id).select("*").single();
        if (error) throw new HttpError(500, "Kullanıcı adı kaydedilemedi.");
        await audit(svc, actor, "set_username", a.id, { username });
        return json(req, { assistant: upd });
      }

      // Hesabı kaldırır (asistan kaydı kalır). Mesajlar korunur.
      case "remove_account": {
        const a = await getAssistant(svc, body.assistant_id);
        await revokeOpenCodes(svc, a.id);
        if (a.auth_user_id) {
          const { error } = await svc.auth.admin.deleteUser(a.auth_user_id);
          if (error && !/not found/i.test(error.message)) throw new HttpError(500, "Hesap silinemedi.");
        }
        const { data: upd, error } = await svc.from("assistants").update({ auth_user_id: null, account_status: "none" }).eq("id", a.id).select("*").single();
        if (error) throw new HttpError(500, "Asistan güncellenemedi.");
        await audit(svc, actor, "remove_account", a.id, {});
        return json(req, { assistant: upd });
      }

      // Asistanı tamamen siler. Mesajı olan asistan silinmez (geçmiş korunur) → pasife alınmalı.
      case "delete_assistant": {
        const a = await getAssistant(svc, body.assistant_id);
        const { count } = await svc.from("request_messages").select("id", { count: "exact", head: true }).eq("assistant_id", a.id);
        // with_messages: kullanıcı onayıyla istek geçmişi de silinir (kullanıcı kararı 2026-12-03; geri alınamaz)
        if ((count ?? 0) > 0 && body.with_messages !== true) throw new HttpError(409, "Bu asistanın kayıtlı mesajları var. Geçmişi korumak için silmek yerine pasife alın.");
        if ((count ?? 0) > 0) {
          const { error: me } = await svc.from("request_messages").delete().eq("assistant_id", a.id);
          if (me) throw new HttpError(500, "İstek geçmişi silinemedi.");
        }
        if (a.auth_user_id) {
          const { error } = await svc.auth.admin.deleteUser(a.auth_user_id);
          if (error && !/not found/i.test(error.message)) throw new HttpError(500, "Hesap silinemedi.");
        }
        const { error } = await svc.from("assistants").delete().eq("id", a.id);
        if (error) throw new HttpError(500, "Asistan silinemedi.");
        await audit(svc, actor, "delete_assistant", a.id, { full_name: a.full_name, messages_deleted: count ?? 0 });
        return json(req, { deleted: a.id });
      }

      default:
        throw new HttpError(400, "Bilinmeyen işlem.");
    }
  } catch (e) {
    if (e instanceof HttpError) return json(req, { error: e.message }, e.status);
    console.error(e);
    return json(req, { error: "Beklenmeyen sunucu hatası." }, 500);
  }
});
