-- Kullanıcı kararı 2026-12-03:
-- (1) Son Dakika İzni kaydında otomatik bildirim kapatıldı; yönetici "Kullanıcılara Bildirim Gönder" ile elle gönderir.
--     Aynı kayıt (aynı kişi/gün/yer) için ikinci gönderim son_dakika_notices birincil anahtarıyla engellenir.
-- (2) Şifre kodu talepleri: her talep benzersiz kimlikle kaydedilir; talebi oluşturan cihazın push aboneliği
--     talebe bağlanır (sunucu tarafında). Yönetici kod ürettiğinde kod yalnızca o cihaza gönderilir.
--     Kod düz metin saklanmaz (account_codes.code_hash). Talep iptal/tamamlanınca cihaz bilgisi silinir.

-- ---------- (1) Son Dakika: otomatik bildirim tetikleyicisi kaldırılır
drop trigger if exists push_app_settings on public.app_settings;
drop function if exists private.push_on_setting();

create table public.son_dakika_notices (
  record_id text not null check (char_length(record_id) between 1 and 64),
  sent_key  text not null check (char_length(sent_key) <= 300), -- görevlendirilen|gün|görev yeri
  sent_at   timestamptz not null default now(),
  delivered integer not null default 0,
  primary key (record_id, sent_key)
);
alter table public.son_dakika_notices enable row level security;
revoke all on public.son_dakika_notices from public, anon, authenticated;
grant select on public.son_dakika_notices to anon, authenticated;
create policy son_dakika_notices_admin_read on public.son_dakika_notices
  for select to anon, authenticated using (private.is_admin());
grant select, insert, update, delete on public.son_dakika_notices to service_role;

-- ---------- (2) Kod talepleri
-- Dünkü ara sürümün tablosu (boş; yalnızca bekleyen istek işareti tutuyordu) yerini code_requests'e bırakır
drop table if exists public.account_code_requests;

create table public.code_requests (
  id                uuid primary key default gen_random_uuid(),
  assistant_id      uuid not null references public.assistants(id) on delete cascade,
  short_no          text not null check (short_no ~ '^[A-Z0-9]{4}$'),   -- kişinin ekranında ve yöneticide görünen talep no
  status            text not null default 'pending' check (status in ('pending', 'code_issued', 'completed', 'cancelled')),
  cancel_reason     text,
  push_endpoint     text check (push_endpoint is null or (char_length(push_endpoint) <= 1000 and push_endpoint ~ '^https://')),
  push_p256dh       text check (push_p256dh is null or char_length(push_p256dh) between 20 and 200),
  push_auth         text check (push_auth is null or char_length(push_auth) between 8 and 100),
  has_device        boolean generated always as (push_endpoint is not null) stored,
  created_at        timestamptz not null default now(),
  admin_notified_at timestamptz,
  code_issued_at    timestamptz,
  code_expires_at   timestamptz,
  code_delivered    boolean,
  completed_at      timestamptz,
  cancelled_at      timestamptz
);
create index code_requests_assistant_idx on public.code_requests (assistant_id, created_at desc);
create index code_requests_created_idx on public.code_requests (created_at desc);
alter table public.code_requests enable row level security;
revoke all on public.code_requests from public, anon, authenticated;
-- Yönetici paneli yalnızca durum sütunlarını okur; cihazın push adresi ve anahtarları okunamaz
grant select (id, assistant_id, short_no, status, cancel_reason, has_device, created_at, admin_notified_at,
              code_issued_at, code_expires_at, code_delivered, completed_at, cancelled_at)
  on public.code_requests to anon, authenticated;
create policy code_requests_admin_read on public.code_requests
  for select to anon, authenticated using (private.is_admin());
grant select, insert, update, delete on public.code_requests to service_role;

-- Talep üzerinden üretilen kod hangi talebe ait (kullanılınca talep "Tamamlandı" olur)
alter table public.account_codes add column if not exists request_id uuid references public.code_requests(id) on delete set null;
