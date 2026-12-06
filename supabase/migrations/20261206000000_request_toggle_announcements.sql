-- Kullanıcı kararı 2026-12-06:
-- (1) İstek alma açık/kapalı (genel) ve kişi bazında: app_settings 'request_settings' = { enabled: bool, blocked: [asistan id] }.
--     Kapalıyken personel istek gönderemez/güncelleyemez (sunucuda RLS ile denetlenir). Başlangıçta KAPALI.
-- (2) Yönetici duyuruları: seçilen veya tüm asistanlara bildirim; metin bu tabloda durur, personel yalnızca kendisine
--     gönderilen duyuruyu okuyabilir.

insert into public.app_settings (key, value) values ('request_settings', '{"enabled": false, "blocked": []}'::jsonb)
on conflict (key) do nothing;

create or replace function private.requests_allowed(p_assistant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select coalesce((s.value->>'enabled')::boolean, true) and not coalesce(s.value->'blocked' ? p_assistant::text, false)
      from public.app_settings s where s.key = 'request_settings'), true);
$$;
revoke all on function private.requests_allowed(uuid) from public;
grant execute on function private.requests_allowed(uuid) to anon, authenticated;

drop policy if exists messages_staff_insert on public.request_messages;
create policy messages_staff_insert on public.request_messages for insert to authenticated
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id) and private.requests_allowed(assistant_id));
drop policy if exists messages_staff_update on public.request_messages;
create policy messages_staff_update on public.request_messages for update to authenticated
  using (assistant_id = private.my_assistant_id() and private.period_is_open(period_id) and private.requests_allowed(assistant_id))
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id) and private.requests_allowed(assistant_id));

-- Personel: kendisinden istek alınıyor mu?
create or replace function public.my_request_permission()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'enabled', coalesce((select (s.value->>'enabled')::boolean from public.app_settings s where s.key = 'request_settings'), true),
    'allowed', private.requests_allowed(private.my_assistant_id()));
$$;
revoke all on function public.my_request_permission() from public;
grant execute on function public.my_request_permission() to authenticated;

-- Duyurular
create table public.announcements (
  id          uuid primary key default gen_random_uuid(),
  title       text check (title is null or char_length(title) <= 120),
  body        text not null check (char_length(body) between 1 and 2000),
  target_all  boolean not null default false,
  target_ids  uuid[] not null default '{}',
  created_at  timestamptz not null default now(),
  delivered   integer not null default 0
);
alter table public.announcements enable row level security;
revoke all on public.announcements from public, anon, authenticated;
grant select on public.announcements to anon, authenticated;
create policy announcements_admin_read on public.announcements for select to anon, authenticated using (private.is_admin());
grant select, insert, update, delete on public.announcements to service_role;

-- Personel kendisine gönderilen duyuruyu okur
create or replace function public.get_announcement(p_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('title', a.title, 'body', a.body, 'created_at', a.created_at)
    from public.announcements a
   where a.id = p_id and (private.is_admin() or a.target_all or private.my_assistant_id() = any (a.target_ids));
$$;
revoke all on function public.get_announcement(uuid) from public;
grant execute on function public.get_announcement(uuid) to anon, authenticated;
