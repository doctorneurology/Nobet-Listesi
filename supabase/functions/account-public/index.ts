// Herkese açık hesap işlemleri (oturum gerektirmez):
//  - redeem: kullanıcı adı + tek kullanımlık kod + yeni şifre (aktivasyon veya sıfırlama)
//  - request_reset: "Kod İste" — kod otomatik üretilip kişinin kendi kayıtlı cihazlarına gider; olmazsa talep yöneticiye kalır
// Kaba kuvvet koruması: kullanıcı adı başına 5 hatalı denemede 15 dk kilit; kod başına 5 hatada kod iptal.
//  - set_own_username: oturum açmış personel kendi kullanıcı adını değiştirir
import { createClient } from "jsr:@supabase/supabase-js@2.45.4";
import {
  corsHeaders, json, HttpError, serviceClient, staffEmail, normalizeUsername, isValidUsername,
  normalizeCode, generateCode, hashCode, timingSafeEqual, validatePassword, staffAuthPassword, CODE_LENGTH, notifyPush,
  getAdminConfig, adminEmailOf, adminPasswordSession, adminPasswordlessSession,
} from "../_shared/util.ts";

const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const GENERIC_FAIL = "Kullanıcı adı veya kod hatalı ya da kodun süresi dolmuş.";

type Svc = ReturnType<typeof serviceClient>;

async function checkLock(svc: Svc, username: string) {
  const { data } = await svc.from("account_lockouts").select("*").eq("username", username).maybeSingle();
  if (data?.locked_until && new Date(data.locked_until) > new Date()) {
    throw new HttpError(429, "Çok fazla hatalı deneme. Lütfen 15 dakika sonra tekrar deneyin.");
  }
  return data;
}

async function registerFail(svc: Svc, username: string, prev: { failed_count?: number } | null) {
  const count = (prev?.failed_count ?? 0) + 1;
  const locked = count >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null;
  await svc.from("account_lockouts").upsert({
    username, failed_count: locked ? 0 : count, locked_until: locked, updated_at: new Date().toISOString(),
  });
}

async function redeem(svc: Svc, body: Record<string, unknown>) {
  const username = normalizeUsername(body.username);
  const code = normalizeCode(body.code);
  if (!isValidUsername(username) || code.length !== CODE_LENGTH) throw new HttpError(400, GENERIC_FAIL);
  const password = validatePassword(body.password);
  const lock = await checkLock(svc, username);

  const { data: a } = await svc.from("assistants").select("*").eq("username", username).maybeSingle();
  const nowIso = new Date().toISOString();
  const { data: codes } = a
    ? await svc.from("account_codes").select("*").eq("assistant_id", a.id).is("used_at", null).is("revoked_at", null).gt("expires_at", nowIso)
    : { data: [] as Record<string, unknown>[] };

  const h = await hashCode(code);
  const match = (codes ?? []).find((c) => timingSafeEqual(String(c.code_hash), h));

  if (!a || !a.is_active || !match) {
    await registerFail(svc, username, lock);
    for (const c of codes ?? []) {
      const n = Number(c.failed_attempts ?? 0) + 1;
      await svc.from("account_codes").update({ failed_attempts: n, ...(n >= MAX_FAILS ? { revoked_at: nowIso } : {}) }).eq("id", c.id);
    }
    throw new HttpError(400, GENERIC_FAIL);
  }

  // Kodu önce "kullanıldı" olarak işaretle (yarış durumunda ikinci kullanım engellenir)
  const { data: claimed } = await svc.from("account_codes").update({ used_at: nowIso })
    .eq("id", match.id).is("used_at", null).is("revoked_at", null).select("id");
  if (!claimed || claimed.length === 0) throw new HttpError(400, GENERIC_FAIL);

  let authUserId: string | null = a.auth_user_id;
  if (authUserId) {
    const { error } = await svc.auth.admin.updateUserById(authUserId, {
      password: staffAuthPassword(password), email: staffEmail(username), email_confirm: true, ban_duration: "none",
    });
    if (error) {
      if (!/not found/i.test(error.message)) throw new HttpError(500, "Şifre kaydedilemedi.");
      authUserId = null; // auth kaydı silinmişse yeniden oluştur
    }
  }
  if (!authUserId) {
    const { data: created, error } = await svc.auth.admin.createUser({
      email: staffEmail(username), password: staffAuthPassword(password), email_confirm: true,
      app_metadata: { role: "staff", assistant_id: a.id },
    });
    if (error || !created?.user) throw new HttpError(500, "Hesap oluşturulamadı.");
    authUserId = created.user.id;
  }

  const { error: upErr } = await svc.from("assistants").update({ auth_user_id: authUserId, account_status: "active" }).eq("id", a.id);
  if (upErr) throw new HttpError(500, "Hesap etkinleştirilemedi.");
  // Diğer açık kodları iptal et
  await svc.from("account_codes").update({ revoked_at: nowIso }).eq("assistant_id", a.id).is("used_at", null).is("revoked_at", null);
  await svc.from("account_lockouts").delete().eq("username", username);
  if (match.request_id) await svc.from("code_requests").update({ status: "completed", completed_at: nowIso, push_endpoint: null, push_p256dh: null, push_auth: null, code_view: null }).eq("id", match.request_id);
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: `redeem_${match.purpose}`, actor: authUserId, new_data: { username } });
  return { ok: true, username, purpose: match.purpose };
}

// Personel kendi kullanıcı adını değiştirir (aktif hesap ve geçerli oturum gerekir).
async function setOwnUsername(req: Request, svc: Svc, body: Record<string, unknown>) {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw new HttpError(401, "Oturum bulunamadı.");
  const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } }, auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: u, error: ue } = await userClient.auth.getUser();
  if (ue || !u?.user) throw new HttpError(401, "Oturum geçersiz. Lütfen yeniden giriş yapın.");
  const { data: a } = await svc.from("assistants").select("*").eq("auth_user_id", u.user.id).maybeSingle();
  if (!a || !a.is_active || a.account_status !== "active") throw new HttpError(403, "Hesabınız aktif değil.");
  const username = normalizeUsername(body.username);
  if (!isValidUsername(username)) throw new HttpError(400, "Kullanıcı adı 3-32 karakter olmalı; harf, rakam, nokta, tire veya alt çizgi kullanılabilir.");
  if (username === a.username) return { ok: true, username };
  const { data: clash } = await svc.from("assistants").select("id").eq("username", username).neq("id", a.id).maybeSingle();
  if (clash || (await getAdminConfig(svc)).username === username) throw new HttpError(409, "Bu kullanıcı adı başkası tarafından kullanılıyor.");
  const { error: ae } = await svc.auth.admin.updateUserById(u.user.id, { email: staffEmail(username), email_confirm: true });
  if (ae) throw new HttpError(500, "Kullanıcı adı değiştirilemedi.");
  const { error: re } = await svc.from("assistants").update({ username }).eq("id", a.id);
  if (re) {
    await svc.auth.admin.updateUserById(u.user.id, { email: staffEmail(a.username), email_confirm: true }); // geri al
    throw new HttpError(500, "Kullanıcı adı kaydedilemedi.");
  }
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: "self_set_username", actor: u.user.id, new_data: { username, old: a.username } });
  return { ok: true, username };
}

// Şifremi unuttum → "Kod İste" (kullanıcı kararları 2026-12-03):
//  - Her talep benzersiz kimlik ve 4 haneli talep no ile kaydedilir; yöneticinin cihazlarına talep başına bir bildirim gider.
//  - Kod beklemeden otomatik üretilir ve kişinin kendi kayıtlı cihazlarına gönderilir (autoOwnCode).
//  - Kişinin kayıtlı cihazı yoksa talep "Bekliyor" kalır; yönetici talep numarasını doğrulayıp Kod Talepleri'nden
//    üretir ve kod yalnızca talebi oluşturan cihaza gider (talebe bağlı push aboneliği).
// Sınırlar: aynı kişi için 2 dakikada bir yeni talep; toplamda saatte en fazla 30 talep.
const REQ_REPEAT_MIN = 2;
const REQS_PER_HOUR = 30;
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const SHORT_ALPHA = "ABCDEFGHJKLMNPRSTUVYZ23456789";
function shortNo(): string {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(b, (x) => SHORT_ALPHA[x % SHORT_ALPHA.length]).join("");
}
function cleanDevice(d: unknown): { endpoint: string; p256dh: string; auth: string } | null {
  if (!d || typeof d !== "object") return null;
  const o = d as Record<string, unknown>;
  const endpoint = String(o.endpoint ?? ""), p256dh = String(o.p256dh ?? ""), auth = String(o.auth ?? "");
  let host = "";
  try { const u = new URL(endpoint); if (u.protocol !== "https:") return null; host = u.hostname; } catch { return null; }
  if (endpoint.length > 1000 || !PUSH_HOSTS.some((r) => r.test(host))) return null;
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{8,100}$/.test(auth)) return null;
  return { endpoint, p256dh, auth };
}
// Otomatik kod (kullanıcı kararı 2026-12-03): yönetici beklenmez; kod KİŞİNİN KENDİ kayıtlı cihazlarına gider
// (daha önce kendi hesabıyla girip bildirimleri açtığı, çıkış yapmış olsa da). Talep eden cihaza gitmez:
// kullanıcı adını bilen başkası kod alamaz. Hiçbir cihaza ulaşamazsa kod iptal edilir, talep yöneticiye kalır.
const AUTO_TTL_MIN = 60;
const AUTO_PER_HOUR = 10;
// Talep, kişinin kendi kayıtlı cihazından mı geliyor? (push adresi + anahtar eşleşmesi; adres yalnızca o cihazda bilinir)
async function isOwnDevice(svc: Svc, assistantId: string, device: { endpoint: string; p256dh: string } | null): Promise<boolean> {
  if (!device) return false;
  const { count } = await svc.from("push_subscriptions").select("id", { count: "exact", head: true })
    .eq("role", "staff").eq("assistant_id", assistantId).eq("endpoint", device.endpoint).eq("p256dh", device.p256dh);
  return !!count;
}
// Dönüş: sent (en az bir cihaza ulaştı) ve kod, yalnızca talep kişinin kendi kayıtlı cihazından geldiyse
// (iPhone açık uygulamaya gelen bildirimi göstermediği için kod ekrana doğrudan yazılır; o cihaza tek bildirim gider).
async function autoOwnCode(svc: Svc, a: Record<string, any>, requestId: string, own: boolean): Promise<{ sent: boolean; code?: string; adminCode?: string }> {
  const no = { sent: false };
  if (!a.auth_user_id || a.account_status !== "active") return no;
  const { count: subs } = await svc.from("push_subscriptions").select("id", { count: "exact", head: true }).eq("role", "staff").eq("assistant_id", a.id);
  if (!subs) return no;
  const now = Date.now();
  const { count: sent } = await svc.from("code_requests").select("id", { count: "exact", head: true })
    .eq("assistant_id", a.id).eq("code_delivered", true).gt("created_at", new Date(now - 3600_000).toISOString());
  if ((sent ?? 0) >= AUTO_PER_HOUR) return no;
  await svc.from("account_codes").update({ revoked_at: new Date(now).toISOString() }).eq("assistant_id", a.id).is("used_at", null).is("revoked_at", null);
  const code = generateCode(), expires = new Date(now + AUTO_TTL_MIN * 60_000).toISOString();
  const { data: c, error } = await svc.from("account_codes").insert({
    assistant_id: a.id, purpose: "reset", code_hash: await hashCode(code), expires_at: expires, request_id: requestId,
  }).select("id").single();
  if (error || !c) return no;
  await svc.from("code_requests").update({ status: "code_issued", code_issued_at: new Date(now).toISOString(), code_expires_at: expires, code_delivered: false, code_view: code }).eq("id", requestId);
  const pr = await notifyPush({ type: "own_code", request_id: requestId, code });
  const ok = own || (pr?.results ?? []).reduce((n: number, r: { ok?: number }) => n + (r?.ok ?? 0), 0) > 0;
  if (!ok) { // hiçbir cihaza ulaşmadı: kod geçersiz, talep yöneticiye kalır
    await svc.from("account_codes").update({ revoked_at: new Date().toISOString() }).eq("id", c.id);
    await svc.from("code_requests").update({ status: "pending", code_issued_at: null, code_expires_at: null, code_delivered: null, code_view: null }).eq("id", requestId);
    return no;
  }
  await svc.from("code_requests").update({ code_delivered: true }).eq("id", requestId);
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: "auto_reset_code", actor: null, new_data: { username: a.username, request_id: requestId, own_device: own } });
  return own ? { sent: true, code, adminCode: code } : { sent: true, adminCode: code };
}

async function requestReset(svc: Svc, body: Record<string, unknown>) {
  const device = cleanDevice(body.device);
  const reply = (no: string, dev = !!device, sent = false, extra: Record<string, unknown> = {}) => sent
    ? { ok: true, short_no: no, sent: true, device: dev, message: "Kodunuz kayıtlı cihazınıza bildirim olarak gönderildi.", ...extra }
    : { ok: true, short_no: no, sent: false, device: dev, message: "Yöneticinize kod isteğiniz iletilmiştir." };
  const username = normalizeUsername(body.username);
  if (!isValidUsername(username)) return reply(shortNo());
  const { data: a } = await svc.from("assistants").select("id, username, is_active, auth_user_id, account_status").eq("username", username).maybeSingle();
  if (!a || !a.is_active) return reply(shortNo());
  const now = Date.now();
  const { data: last } = await svc.from("code_requests").select("id, short_no, created_at, status, has_device, code_delivered")
    .eq("assistant_id", a.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
  const own = await isOwnDevice(svc, a.id, device);
  // Kendi cihazından art arda basan kişiye yeni kod üretilir (kod saklanmadığı için yeniden gösterilemez)
  if (!own && last && (last.status === "pending" || last.status === "code_issued") && now - new Date(last.created_at).getTime() < REQ_REPEAT_MIN * 60_000) {
    // Art arda basılırsa yeni talep/kod üretilmez; cihaz bilgisi gelmişse bekleyen talebe bağlanır
    if (device && last.status === "pending") await svc.from("code_requests").update({ push_endpoint: device.endpoint, push_p256dh: device.p256dh, push_auth: device.auth }).eq("id", last.id).eq("status", "pending");
    return reply(last.short_no, !!device || !!last.has_device, !!last.code_delivered);
  }
  const { count } = await svc.from("code_requests").select("id", { count: "exact", head: true }).gt("created_at", new Date(now - 3600_000).toISOString());
  if ((count ?? 0) >= REQS_PER_HOUR) throw new HttpError(429, "Şu anda çok fazla talep var. Lütfen biraz sonra tekrar deneyin.");
  // Aynı kişinin açık eski talepleri iptal edilir (eski talep üzerinden kod gönderilemez)
  await svc.from("code_requests").update({ status: "cancelled", cancel_reason: "Yeni talep oluşturuldu", cancelled_at: new Date(now).toISOString(), push_endpoint: null, push_p256dh: null, push_auth: null, code_view: null })
    .eq("assistant_id", a.id).in("status", ["pending", "code_issued"]);
  const no = shortNo();
  const { data: row, error } = await svc.from("code_requests").insert({
    assistant_id: a.id, short_no: no,
    push_endpoint: device?.endpoint ?? null, push_p256dh: device?.p256dh ?? null, push_auth: device?.auth ?? null,
  }).select("id").single();
  if (error || !row) throw new HttpError(500, "Talep kaydedilemedi. Lütfen tekrar deneyin.");
  const auto = await autoOwnCode(svc, a, row.id, own);
  await notifyPush({ type: "code_request", request_id: row.id, code: auto.adminCode ?? null }); // yöneticiye talep başına bir bildirim (kod dahil)
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: "code_request", actor: null, new_data: { username, request_id: row.id, short_no: no, device: !!device, own_device: own, auto_sent: auto.sent } });
  return reply(no, !!device, auto.sent, auto.code ? { code: auto.code, username: a.username } : {});
}

// ---------------- Yönetici girişi (kilit açıkken Admin Paneli için). E-posta istemciye hiç verilmez.
async function adminStatus(svc: Svc) {
  const c = await getAdminConfig(svc);
  return { lock_enabled: c.lock_enabled, has_username: !!c.username, has_password: c.has_password };
}
async function adminLogin(svc: Svc, body: Record<string, unknown>) {
  const fail = "Kullanıcı adı veya şifre hatalı.";
  const username = normalizeUsername(body.username);
  if (!isValidUsername(username)) throw new HttpError(400, fail);
  const key = "admin:" + username;
  const lock = await checkLock(svc, key);
  const c = await getAdminConfig(svc);
  const email = c.username === username ? await adminEmailOf(svc, c.user_id) : null;
  let session = null;
  if (email) session = c.has_password ? await adminPasswordSession(email, String(body.password ?? "")) : await adminPasswordlessSession(svc, email);
  if (!session) { await registerFail(svc, key, lock); throw new HttpError(400, fail); }
  await svc.from("account_lockouts").delete().eq("username", key);
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: null, action: "admin_login", actor: c.user_id, new_data: { username } });
  return { ok: true, access_token: session.access_token, refresh_token: session.refresh_token };
}
// Şifremi unuttum: yöneticinin kayıtlı e-postasına Supabase şifre yenileme e-postası gider (yanıt her durumda aynı)
async function adminForgot(svc: Svc, body: Record<string, unknown>) {
  const generic = { ok: true, message: "Kullanıcı adı doğruysa yöneticinin kayıtlı e-posta adresine şifre yenileme bağlantısı gönderildi." };
  const username = normalizeUsername(body.username);
  const c = await getAdminConfig(svc);
  if (!isValidUsername(username) || c.username !== username) return generic;
  const email = await adminEmailOf(svc, c.user_id);
  if (!email) return generic;
  let redirectTo: string | undefined;
  try { const u = new URL(String(body.redirect_to ?? "")); if (u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1") redirectTo = u.origin + u.pathname; } catch { /* yok */ }
  const anon = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await anon.auth.resetPasswordForEmail(email, redirectTo ? { redirectTo } : undefined);
  if (error) console.warn("şifre yenileme e-postası gönderilemedi:", error.message);
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: null, action: "admin_forgot", actor: null, new_data: { sent: !error } });
  return generic;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json(req, { error: "Yalnızca POST" }, 405);
  const svc = serviceClient();
  try {
    const body = await req.json().catch(() => ({}));
    switch (String(body?.action ?? "")) {
      case "redeem": return json(req, await redeem(svc, body));
      case "request_reset": return json(req, await requestReset(svc, body));
      case "set_own_username": return json(req, await setOwnUsername(req, svc, body));
      case "admin_status": return json(req, await adminStatus(svc));
      case "admin_login": return json(req, await adminLogin(svc, body));
      case "admin_forgot": return json(req, await adminForgot(svc, body));
      default: throw new HttpError(400, "Bilinmeyen işlem.");
    }
  } catch (e) {
    if (e instanceof HttpError) return json(req, { error: e.message }, e.status);
    console.error(e);
    return json(req, { error: "Beklenmeyen sunucu hatası." }, 500);
  }
});
