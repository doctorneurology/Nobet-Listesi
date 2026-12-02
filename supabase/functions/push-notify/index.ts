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
  const subsOf = async (role: "admin" | "staff", assistantIds?: string[]) => {
    let q = db.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("role", role);
    if (assistantIds) q = q.in("assistant_id", assistantIds.length ? assistantIds : ["00000000-0000-0000-0000-000000000000"]);
    const { data } = await q;
    return (data ?? []) as Sub[];
  };
  const results: unknown[] = [];

  if (ev.type === "test" && ev.sub_id) {
    // "Test bildirimi gönder": yalnızca isteyen cihaza
    const { data: s } = await db.from("push_subscriptions").select("id,endpoint,p256dh,auth,role").eq("id", ev.sub_id).maybeSingle();
    if (s) results.push(await send(db, [s as Sub], {
      title: "Bildirimler açık",
      body: s.role === "admin" ? "Bu cihaz asistan isteklerinin bildirimlerini alacak." : "Bu cihaz nöbet dönemi ve görevlendirme bildirimlerini alacak.",
      url: s.role === "admin" ? "index.html" : "personel.html", tag: "test", icon: s.role === "admin" ? "admin-icon-192.png" : "icon-192.png",
    }));
  } else if (ev.type === "request" && ev.message_id) {
    // Asistan isteğini gönderdi / güncelledi → yönetici cihazları
    const { data: m } = await db.from("request_messages").select("id, assistants(full_name), request_periods(title)").eq("id", ev.message_id).maybeSingle();
    if (m) {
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
    if (p && p.is_open) {
      const { data: act } = await db.from("assistants").select("id").eq("is_active", true);
      results.push(await send(db, await subsOf("staff", (act ?? []).map((a) => a.id)), {
        title: "Nöbet istekleri açıldı",
        body: `${p.title} dönemi için nöbet isteklerinizi gönderebilirsiniz.`,
        url: "personel.html", tag: "donem-" + ev.period_id,
      }));
    }
  } else if (ev.type === "code_request" && ev.assistant_id) {
    // Personel "Şifremi unuttum → Kod İste" dedi → yönetici cihazları (kayıt gerçekten varsa)
    const { data: q } = await db.from("account_code_requests").select("assistant_id, assistants(full_name, username)").eq("assistant_id", ev.assistant_id).maybeSingle();
    if (q) {
      const a = (q as any).assistants ?? {};
      results.push(await send(db, await subsOf("admin"), {
        title: "Şifre kodu isteği",
        body: `${a.full_name ?? "Bir asistan"}${a.username ? " (" + a.username + ")" : ""} şifresini unuttu, kod istiyor.`,
        url: "index.html", tag: "kodistek-" + ev.assistant_id, icon: "admin-icon-192.png",
      }));
    }
  } else if (ev.type === "account_code" && ev.assistant_id && /^\d{4,8}$/.test(String(ev.code ?? ""))) {
    // Yönetici kod üretti → kodun sahibi asistanın cihazları. Bildirime dokununca kod ekranı dolu açılır.
    const { data: a } = await db.from("assistants").select("id, username, is_active").eq("id", ev.assistant_id).maybeSingle();
    if (a && a.is_active && a.username) {
      const until = ev.expires_at ? new Date(String(ev.expires_at)).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      results.push(await send(db, await subsOf("staff", [a.id]), {
        title: ev.purpose === "activation" ? "Aktivasyon kodunuz" : "Şifre sıfırlama kodunuz",
        body: `Kod: ${ev.code} · Kullanıcı adı: ${a.username}. Dokunup yeni şifrenizi belirleyin.${until ? " Son geçerlilik: " + until : ""}`,
        url: `personel.html#kod=${ev.code}&u=${encodeURIComponent(a.username)}`, tag: "kod",
      }));
    }
  } else if (ev.type === "son_dakika") {
    // Son Dakika İzni: yeni onaylanan (veya günü/kişisi değişen) görevlendirmeler → görevlendirilen asistan
    const oldRecs: any[] = (ev.old && ev.old.records) || [], newRecs: any[] = (ev.new && ev.new.records) || [];
    const fresh = newRecs.filter((r) => {
      if (!r || !r.confirmed || !r.sub || !r.date) return false;
      const o = oldRecs.find((x) => x && x.id === r.id);
      return !o || !o.confirmed || o.sub !== r.sub || o.date !== r.date || o.place !== r.place;
    });
    if (fresh.length) {
      const { data: all } = await db.from("assistants").select("id, full_name").eq("is_active", true);
      for (const r of fresh) {
        const a = (all ?? []).find((x) => lc(x.full_name) === lc(r.sub));
        if (!a) continue;
        results.push(await send(db, await subsOf("staff", [a.id]), {
          title: "Son Dakika İzni görevlendirmesi",
          body: `${dayText(r.date)} günü ${r.place ? r.place + " " : ""}görevine görevlendirildiniz.`,
          url: "personel.html", tag: "sondakika-" + r.id,
        }));
      }
    }
  }
  return new Response(JSON.stringify({ ok: true, results }), { headers: { "Content-Type": "application/json" } });
});
