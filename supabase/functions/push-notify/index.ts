// Anlık bildirim gönderimi (Web Push). Yalnızca veritabanı tetikleyicileri (pg_net) ve diğer Edge Function'lar çağırır:
// istek gizli "x-push-secret" başlığı olmadan reddedilir. Bildirim içeriği isteğin gövdesinden değil,
// veritabanındaki gerçek kayıtlardan üretilir.
// Gerekli gizli ayarlar (supabase secrets): PUSH_WEBHOOK_SECRET, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
import webpush from "npm:web-push@3.6.7";
import { serviceClient } from "../_shared/util.ts";

type Sub = { id: string; endpoint: string; p256dh: string; auth: string };
const TR_DAYS = ["Pazar", "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi"];
const lc = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
const dayText = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}.${y} ${TR_DAYS[new Date(y, m - 1, d).getDay()]}`;
};

function safeEqual(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const DEBUG = Deno.env.get("PUSH_DEBUG") === "1"; // yalnızca yerel testte açılır: yanıt içeriği ve alıcı sayısını döndürür

async function send(db: ReturnType<typeof serviceClient>, subs: Sub[], payload: Record<string, unknown>) {
  let ok = 0, gone = 0, fail = 0;
  if (DEBUG) console.log("push", subs.length, "alıcı:", JSON.stringify(payload));
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 86400, urgency: "high" });
      ok++;
      await db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("id", s.id);
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) { gone++; await db.from("push_subscriptions").delete().eq("id", s.id); } // cihazda kapatılmış
      else { fail++; console.warn("push gönderilemedi:", code, (e as Error).message); }
    }
  }
  return DEBUG ? { ok, gone, fail, to: subs.length, payload } : { ok, gone, fail };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (!safeEqual(req.headers.get("x-push-secret") ?? "", Deno.env.get("PUSH_WEBHOOK_SECRET") ?? "")) return new Response("Forbidden", { status: 403 });
  const pub = Deno.env.get("VAPID_PUBLIC_KEY"), priv = Deno.env.get("VAPID_PRIVATE_KEY");
  if (!pub || !priv) return new Response("Not configured", { status: 500 });
  webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "https://doctorneurology.github.io/Nobet-Listesi/", pub, priv);

  const ev = await req.json().catch(() => ({}));
  const db = serviceClient();
  // Olağan bildirimler çıkış yapılmış cihazlara gitmez; withSignedOut yalnızca kişinin kendi şifre kodu içindir
  const subsOf = async (role: "admin" | "staff", assistantIds?: string[], withSignedOut = false) => {
    let q = db.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("role", role);
    if (!withSignedOut) q = q.is("signed_out_at", null);
    if (assistantIds) q = q.in("assistant_id", assistantIds.length ? assistantIds : ["00000000-0000-0000-0000-000000000000"]);
    const { data } = await q;
    return (data ?? []) as Sub[];
  };
  const results: unknown[] = [];
  // Yönetici Bildirim Ayarları (app_settings 'admin_notify'); ayar yoksa varsayılanlar geçerli.
  // "staff_*" anahtarları kullanıcıya (asistana) giden bildirimlerdir; kapalıysa hiçbir asistana gönderilmez.
  const adminNotify = async (key: string, def: boolean) => {
    const { data } = await db.from("app_settings").select("value").eq("key", "admin_notify").maybeSingle();
    const v = (data?.value ?? {}) as Record<string, unknown>;
    return typeof v[key] === "boolean" ? v[key] as boolean : def;
  };
  const staffOn = (key: string) => adminNotify(key, true);
  const OFF = { ok: 0, disabled: true };

  if (ev.type === "test" && ev.sub_id) {
    // "Test bildirimi gönder": yalnızca isteyen cihaza
    const { data: s } = await db.from("push_subscriptions").select("id,endpoint,p256dh,auth,role").eq("id", ev.sub_id).maybeSingle();
    if (s && s.role !== "admin" && !(await staffOn("staff_test"))) results.push(OFF);
    else if (s) results.push(await send(db, [s as Sub], {
      title: "Bildirimler açık",
      body: s.role === "admin" ? "Bu cihaz, Bildirim Ayarları'nda seçtiğiniz durumlarda bildirim alacak." : "Bu cihaz nöbet dönemi ve görevlendirme bildirimlerini alacak.",
      url: s.role === "admin" ? "index.html" : "personel.html", tag: "test", icon: s.role === "admin" ? "admin-icon-192.png" : "icon-192.png",
    }));
  } else if (ev.type === "request" && ev.message_id) {
    // Asistan isteğini gönderdi / güncelledi → yönetici cihazları
    const { data: m } = await db.from("request_messages").select("id, assistants(full_name), request_periods(title)").eq("id", ev.message_id).maybeSingle();
    if (m && await adminNotify(ev.op === "INSERT" ? "request_new" : "request_update", false)) {
      const name = (m as any).assistants?.full_name ?? "Bir asistan", period = (m as any).request_periods?.title ?? "";
      results.push(await send(db, await subsOf("admin"), {
        title: ev.op === "INSERT" ? "Yeni nöbet isteği" : "Nöbet isteği güncellendi",
        body: `${name} ${period ? period + " dönemi için " : ""}isteğini ${ev.op === "INSERT" ? "gönderdi" : "güncelledi"}.`,
        url: "index.html", tag: "istek-" + m.id, icon: "admin-icon-192.png",
      }));
    }
  } else if (ev.type === "period_open" && ev.period_id) {
    // Yeni dönem açıldı → asistan cihazları (yalnızca aktif asistanlar)
    const { data: p } = await db.from("request_periods").select("title, is_open, start_date, end_date").eq("id", ev.period_id).maybeSingle();
    if (p && p.is_open && !(await staffOn("staff_period_open"))) results.push(OFF);
    else if (p && p.is_open) {
      const { data: act } = await db.from("assistants").select("id").eq("is_active", true);
      results.push(await send(db, await subsOf("staff", (act ?? []).map((a) => a.id)), {
        title: "Nöbet istekleri açıldı",
        body: `${p.title} dönemi için nöbet isteklerinizi gönderebilirsiniz.`,
        url: "personel.html", tag: "donem-" + ev.period_id,
      }));
    }
  } else if (ev.type === "code_request" && ev.request_id) {
    // "Kod İste" talebi → yönetici cihazları. Talep başına tek bildirim (admin_notified_at koşullu güncellenir).
    const { data: q } = await db.from("code_requests").update({ admin_notified_at: new Date().toISOString() })
      .eq("id", ev.request_id).is("admin_notified_at", null).in("status", ["pending", "code_issued"])
      .select("id, short_no, created_at, status, code_delivered, assistants(full_name, username)");
    const r = (q ?? [])[0] as any;
    if (r && await adminNotify(r.code_delivered ? "code_auto" : "code_manual", true)) {
      const a = r.assistants ?? {};
      const when = new Date(r.created_at).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      results.push(await send(db, await subsOf("admin"), {
        title: "Şifre kodu talebi",
        body: `${a.username ?? "?"} (${a.full_name ?? ""}) kod istedi · ${when} · Talep no ${r.short_no} · ` +
          (r.code_delivered ? "Kod kendi cihazına otomatik gönderildi" + (/^\d{4,8}$/.test(String(ev.code ?? "")) ? ": " + ev.code : "") + "." : "Kod cihazına gönderilemedi (kayıtlı cihazı yok veya kullanıcıya kod bildirimi kapalı); Kod Talepleri'nden üretin."),
        url: `index.html#kod-talebi=${r.id}`, tag: "kodtalep-" + r.id, icon: "admin-icon-192.png",
      }));
    }
  } else if (ev.type === "own_code" && ev.request_id && /^\d{4,8}$/.test(String(ev.code ?? ""))) {
    // "Kod İste" → otomatik kod, KİŞİNİN KENDİ kayıtlı cihazlarına (çıkış yapılmış olanlar dahil). Başka kullanıcıya gitmez.
    const { data: r } = await db.from("code_requests").select("id, short_no, status, assistant_id, assistants(username, is_active)").eq("id", ev.request_id).maybeSingle();
    const a = (r as any)?.assistants;
    if (!(await staffOn("staff_own_code"))) results.push(OFF); // kapalıysa talep yöneticiye kalır, kodu yönetici üretir
    else if (r && r.status === "code_issued" && a?.is_active && a.username) {
      const fill = `#kod=${ev.code}&u=${encodeURIComponent(a.username)}`;
      results.push(await send(db, await subsOf("staff", [r.assistant_id], true), {
        title: "Şifre sıfırlama kodunuz",
        body: `Kod: ${ev.code} · Kullanıcı adı: ${a.username} · Talep no ${r.short_no}. Dokunup yeni şifrenizi belirleyin.`,
        url: "personel.html" + fill, fill, tag: "kod-" + r.id,
      }));
    } else results.push({ ok: 0 });
  } else if (ev.type === "request_code" && ev.request_id && /^\d{4,8}$/.test(String(ev.code ?? ""))) {
    // Yönetici talebe kod üretti → YALNIZCA talebi oluşturan cihaz (talep kaydındaki abonelik).
    // Kişinin diğer cihazlarına, diğer kullanıcılara gönderilmez. Kod veritabanına yazılmaz.
    const { data: r } = await db.from("code_requests").select("id, short_no, status, push_endpoint, push_p256dh, push_auth, assistants(username, is_active)")
      .eq("id", ev.request_id).maybeSingle();
    const a = (r as any)?.assistants;
    if (!(await staffOn("staff_request_code"))) results.push(OFF); // kapalıysa kod yalnızca yöneticiye gösterilir
    else if (r && r.status === "code_issued" && r.push_endpoint && r.push_p256dh && r.push_auth && a?.is_active) {
      const fill = `#kod=${ev.code}&u=${encodeURIComponent(a.username)}`;
      const payload = {
        title: "Şifre sıfırlama kodunuz",
        body: `Kod: ${ev.code} · Kullanıcı adı: ${a.username} · Talep no ${r.short_no}. Dokunup yeni şifrenizi belirleyin.`,
        url: "personel.html" + fill, fill, tag: "kod-" + r.id,
      };
      try {
        await webpush.sendNotification({ endpoint: r.push_endpoint, keys: { p256dh: r.push_p256dh, auth: r.push_auth } }, JSON.stringify(payload), { TTL: 86400, urgency: "high" });
        results.push({ ok: 1 });
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await db.from("code_requests").update({ push_endpoint: null, push_p256dh: null, push_auth: null }).eq("id", r.id);
        console.warn("kod bildirimi gönderilemedi:", code);
        results.push({ ok: 0 });
      }
    } else results.push({ ok: 0 });
  } else if (ev.type === "announce" && ev.announcement_id) {
    // Yönetici duyurusu → tüm veya seçilen aktif asistanların cihazları; dokununca personel sayfasında tam metin
    const { data: an } = await db.from("announcements").select("id, title, body, target_all, target_ids").eq("id", ev.announcement_id).maybeSingle();
    if (an && !(await staffOn("staff_announce"))) results.push(OFF);
    else if (an) {
      const { data: act } = await db.from("assistants").select("id").eq("is_active", true);
      const ids = (act ?? []).map((a) => a.id).filter((id) => an.target_all || (an.target_ids ?? []).includes(id));
      const open = "#duyuru=" + an.id;
      results.push(await send(db, await subsOf("staff", ids), {
        title: an.title || "Duyuru",
        body: an.body.length > 300 ? an.body.slice(0, 297) + "…" : an.body,
        url: "personel.html" + open, open, tag: "duyuru-" + an.id,
      }));
    }
  } else if (ev.type === "son_dakika_one" && ev.record_id) {
    // Son Dakika İzni: yöneticinin "Kullanıcılara Bildirim Gönder" düğmesi → görevlendirilen asistan
    const { data: row } = await db.from("app_settings").select("value").eq("key", "son_dakika").maybeSingle();
    const rec = ((row?.value as any)?.records ?? []).find((x: any) => x && x.id === ev.record_id);
    if (rec && rec.confirmed && rec.sub && rec.date && !(await staffOn("staff_son_dakika"))) results.push(OFF);
    else if (rec && rec.confirmed && rec.sub && rec.date) {
      const { data: all } = await db.from("assistants").select("id, full_name").eq("is_active", true);
      const a = (all ?? []).find((x) => lc(x.full_name) === lc(rec.sub));
      if (!a) results.push({ ok: 0, matched: false });
      else {
        // Bildirimde kimin yerine geçildiği ve varsa yönetici duyurusu (ekrana sığdığı kadar) yazar;
        // dokununca personel sayfası ayrıntıyı (gün, yer, kimin yerine, duyurunun tamamı) gösterir.
        const notice = String((row?.value as any)?.notice ?? "").trim();
        const info = { d: rec.date, p: rec.place || "", a: rec.absent || "", n: notice.slice(0, 1500) };
        const open = "#sd=" + encodeURIComponent(JSON.stringify(info));
        results.push(await send(db, await subsOf("staff", [a.id]), {
          title: "Son Dakika İzni görevlendirmesi",
          body: `${rec.absent ? rec.absent + " yerine " : ""}${dayText(rec.date)} günü ${rec.place ? rec.place + " " : ""}görevine görevlendirildiniz.` +
            (notice ? " Duyuru: " + (notice.length > 300 ? notice.slice(0, 297) + "…" : notice) : ""),
          url: "personel.html" + open, open, tag: "sondakika-" + rec.id + "-" + Date.now(), // her gönderim ayrı uyarı verir
        }));
      }
    }
  }
  return new Response(JSON.stringify({ ok: true, results }), { headers: { "Content-Type": "application/json" } });
});
