-- Kullanıcı kararı 2026-12-04: Eski Nöbet Kayıtları (Ayarlar → Yedekleme).
-- Her ay için nöbet listesi, görev yerleri listesi ve nöbet istekleri listesinin ayrı bir kopyası tutulur.
-- Programdan / istek dönemlerinden silinse bile bu kopya silinmez; yalnızca bu ekrandan (onayla) silinir.
-- İçerik, oluşturulduğu andaki tablo görünümüdür (HTML); en son hâli saklanır (aynı ay + tür için güncellenir).
create table public.duty_archive (
  id         uuid primary key default gen_random_uuid(),
  month_key  text not null check (month_key ~ '^\d{4}-\d{2}$'),
  kind       text not null check (kind in ('schedule', 'workplaces', 'requests')),
  title      text not null check (char_length(title) <= 200),
  html       text not null check (char_length(html) <= 3000000),
  css        text check (css is null or char_length(css) <= 100000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (month_key, kind)
);
alter table public.duty_archive enable row level security;
revoke all on public.duty_archive from public, anon, authenticated;
grant select, insert, update, delete on public.duty_archive to anon, authenticated;
create policy duty_archive_admin_all on public.duty_archive for all to anon, authenticated
  using (private.is_admin()) with check (private.is_admin());
grant select, insert, update, delete on public.duty_archive to service_role;
create index duty_archive_month_idx on public.duty_archive (month_key desc);
-- Silmeler değişiklik kaydına yazılır (büyük HTML içeriği kopyalanmaz; yalnızca ay ve tür)
create or replace function private.audit_duty_archive()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_log (table_name, row_id, action, actor, old_data)
  values ('duty_archive', old.id::text, 'DELETE', auth.uid(), jsonb_build_object('month_key', old.month_key, 'kind', old.kind, 'title', old.title));
  return old;
end $$;
create trigger audit_duty_archive after delete on public.duty_archive for each row execute function private.audit_duty_archive();
