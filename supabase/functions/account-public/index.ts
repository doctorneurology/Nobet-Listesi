// Herkese açık hesap işlemleri (oturum gerektirmez):
//  - redeem: kullanıcı adı + tek kullanımlık kod + yeni şifre (aktivasyon veya sıfırlama)
//  - request_reset: "Kod İste" — kodu üretip kişinin cihazına bildirimle gönderir; olmazsa yöneticiye iletir
// Kaba kuvvet koruması: kullanıcı adı başına 5 hatalı denemede 15 dk kilit; kod başına 5 hatada kod iptal.
//  - set_own_username: oturum açmış personel kendi kullanıcı adını değiştirir
import { createClient } from "jsr:@supabase/supabase-js@2.45.4";
import {
  corsHeaders, json, HttpError, serviceClient, staffEmail, normalizeUsername, isValidUsername,
  normalizeCode, generateCode, hashCode, timingSafeEqual, validatePassword, staffAuthPassword, CODE_LENGTH, notifyPush,
} from "../_shared/util.ts";

const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const REQUEST_REPEAT_MIN = 10;
const REQUESTS_PER_HOUR = 20;
const AUTO_TTL_MIN = 60;
const AUTO_REPEAT_MIN = 2;
const AUTO_PER_HOUR = 5;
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
  await svc.from("account_code_requests").delete().eq("assistant_id", a.id);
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
  if (clash) throw new HttpError(409, "Bu kullanıcı adı başkası tarafından kullanılıyor.");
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

// Şifremi unuttum → "Kod İste" (kullanıcı kararı 2026-12-02: anlık iletişim):
//  1) Hesabı aktif ve bildirimleri açık cihazı olan personele sistem kodu kendisi üretir ve bildirimle gönderir.
//     Kod yalnızca kişinin daha önce kendi oturumuyla kaydettiği cihazlara gider; isteyen başkasına gösterilmez.
//  2) Bildirim gönderilemezse istek yöneticiye iletilir ("Kod istedi" etiketi + yönetici bildirimi).
// Sınırlar: kişi başına 2 dakikada bir, saatte en fazla 5 otomatik kod; yöneticiye 10 dakikada bir, toplam saatte 20 bildirim.
const SENT_MSG = "Kodunuz telefonunuza bildirim olarak gönderildi. Bildirime dokunup yeni şifrenizi belirleyin.";
const ADMIN_MSG = "Yöneticinize kod isteğiniz iletilmiştir.";
async function autoCode(svc: Svc, a: Record<string, any>): Promise<boolean> {
  if (!a.auth_user_id || a.account_status !== "active") return false;
  const { count: subs } = await svc.from("push_subscriptions").select("id", { count: "exact", head: true })
    .eq("role", "staff").eq("assistant_id", a.id);
  if (!subs) return false;
  const now = Date.now();
  // Otomatik gönderimler denetim kaydından sayılır (yöneticinin ürettiği kodlar karışmasın)
  const { data: recent } = await svc.from("audit_log").select("at").eq("table_name", "accounts")
    .eq("action", "auto_reset_code").eq("row_id", a.id).gt("at", new Date(now - 3600_000).toISOString())
    .order("at", { ascending: false });
  if (recent?.length && now - new Date(recent[0].at).getTime() < AUTO_REPEAT_MIN * 60_000) {
    const { count: open } = await svc.from("account_codes").select("id", { count: "exact", head: true })
      .eq("assistant_id", a.id).is("used_at", null).is("revoked_at", null).gt("expires_at", new Date(now).toISOString());
    if (open) return true; // az önce gönderildi, kod hâlâ geçerli
  }
  if ((recent ?? []).length >= AUTO_PER_HOUR) return false;
  await svc.from("account_codes").update({ revoked_at: new Date(now).toISOString() })
    .eq("assistant_id", a.id).is("used_at", null).is("revoked_at", null);
  const code = generateCode(), expires = new Date(now + AUTO_TTL_MIN * 60_000).toISOString();
  const { data: row, error } = await svc.from("account_codes").insert({
    assistant_id: a.id, purpose: "reset", code_hash: await hashCode(code), expires_at: expires,
  }).select("id").single();
  if (error || !row) return false;
  const pr = await notifyPush({ type: "account_code", assistant_id: a.id, code, expires_at: expires, purpose: "reset" });
  const pushed = (pr?.results ?? []).reduce((n: number, r: { ok?: number }) => n + (r?.ok ?? 0), 0);
  if (!pushed) { // hiçbir cihaza ulaşmadı: kod geçersiz kılınır, istek yöneticiye düşer
    await svc.from("account_codes").update({ revoked_at: new Date().toISOString() }).eq("id", row.id);
    return false;
  }
  await svc.from("account_code_requests").delete().eq("assistant_id", a.id);
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: "auto_reset_code", actor: null, new_data: { username: a.username } });
  return true;
}
async function requestReset(svc: Svc, body: Record<string, unknown>) {
  const admin = { ok: true, sent: false, message: ADMIN_MSG };
  const username = normalizeUsername(body.username);
  if (!isValidUsername(username)) return admin;
  const { data: a } = await svc.from("assistants").select("id, username, is_active, auth_user_id, account_status").eq("username", username).maybeSingle();
  if (!a || !a.is_active) return admin;
  if (await autoCode(svc, a)) return { ok: true, sent: true, message: SENT_MSG };
  const now = Date.now();
  const { data: prev } = await svc.from("account_code_requests").select("requested_at").eq("assistant_id", a.id).maybeSingle();
  if (prev && now - new Date(prev.requested_at).getTime() < REQUEST_REPEAT_MIN * 60_000) return admin;
  const { count } = await svc.from("account_code_requests").select("assistant_id", { count: "exact", head: true })
    .gt("requested_at", new Date(now - 3600_000).toISOString());
  const { error } = await svc.from("account_code_requests").upsert({ assistant_id: a.id, requested_at: new Date(now).toISOString() });
  if (error) throw new HttpError(500, "İstek kaydedilemedi. Lütfen tekrar deneyin.");
  if ((count ?? 0) < REQUESTS_PER_HOUR) await notifyPush({ type: "code_request", assistant_id: a.id });
  await svc.from("audit_log").insert({ table_name: "accounts", row_id: a.id, action: "code_request", actor: null, new_data: { username } });
  return admin;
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
      default: throw new HttpError(400, "Bilinmeyen işlem.");
    }
  } catch (e) {
    if (e instanceof HttpError) return json(req, { error: e.message }, e.status);
    console.error(e);
    return json(req, { error: "Beklenmeyen sunucu hatası." }, 500);
  }
});
