-- Kullanıcı kararı 2026-12-03 (3):
-- (1) Yönetici, kişiye üretilen kodu görebilsin (bildirimde ve Kod Talepleri'nde). Kod yalnızca açık talep süresince
--     code_requests.code_view sütununda durur; bu sütun istemciye açık DEĞİLDİR (yalnızca sunucu/Edge Function okur).
--     Talep tamamlanınca, iptal edilince veya yeni talep açılınca silinir.
-- (2) Yönetici ayarları: kullanıcı adı, şifre, "Admin ekranını şifrele" kilidi. Kilit kapalıyken (varsayılan) yönetim
--     şifresiz sürer. Kilit açıkken yalnızca yönetici oturumu (app_admins) yönetici sayılır.

alter table public.code_requests add column if not exists code_view text check (code_view is null or code_view ~ '^\d{4,8}$');
-- (code_view için istemci yetkisi verilmez: önceki sütun bazlı select izni bu sütunu kapsamaz)

create table if not exists public.admin_config (
  id            integer primary key default 1 check (id = 1),
  user_id       uuid references auth.users(id) on delete set null, -- yönetici hesabı (app_admins)
  username      text check (username is null or username ~ '^[a-z0-9][a-z0-9._-]{2,31}$'),
  has_password  boolean not null default false,
  lock_enabled  boolean not null default false,
  updated_at    timestamptz not null default now(),
  check (not lock_enabled or (has_password and username is not null))
);
alter table public.admin_config enable row level security; -- istemci erişimi yok; yalnızca Edge Function (service role)
revoke all on public.admin_config from public, anon, authenticated;
grant select, insert, update, delete on public.admin_config to service_role;
insert into public.admin_config (id, user_id)
  select 1, (select user_id from public.app_admins order by created_at limit 1)
  on conflict (id) do nothing;

-- Yönetici: app_admins kaydı olan oturum; kilit kapalıysa personel olmayan her ziyaretçi (şifresiz yönetim)
create or replace function private.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.app_admins a where a.user_id = auth.uid())
      or (not coalesce((select c.lock_enabled from public.admin_config c where c.id = 1), false)
          and not exists (select 1 from public.assistants s where auth.uid() is not null and s.auth_user_id = auth.uid()));
$$;
