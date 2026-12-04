-- Kullanıcı kararı 2026-12-04 (2): Eski Nöbet Kayıtları'na bilgisayardan liste yükleme.
-- Yüklenen dosya (PDF, Word, Excel, resim) özel "duty-archive" deposunda durur; yalnızca yönetici erişir.
-- Aynı ay ve tür için programın otomatik kaydı ('auto') ile yüklenen dosya ('upload') ayrı ayrı tutulur.
alter table public.duty_archive add column if not exists source text not null default 'auto' check (source in ('auto', 'upload'));
alter table public.duty_archive add column if not exists file_path text check (file_path is null or char_length(file_path) <= 500);
alter table public.duty_archive add column if not exists file_name text check (file_name is null or char_length(file_name) <= 300);
alter table public.duty_archive add column if not exists file_type text check (file_type is null or char_length(file_type) <= 200);
alter table public.duty_archive add column if not exists file_size integer;
alter table public.duty_archive alter column html drop not null;
alter table public.duty_archive add constraint duty_archive_content_chk check (html is not null or file_path is not null);
alter table public.duty_archive drop constraint if exists duty_archive_month_key_kind_key;
alter table public.duty_archive add constraint duty_archive_month_kind_source_key unique (month_key, kind, source);

-- Özel dosya deposu (herkese açık değil), en fazla 20 MB
insert into storage.buckets (id, name, public, file_size_limit)
values ('duty-archive', 'duty-archive', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = 20971520;

create policy duty_archive_files_admin_select on storage.objects for select to anon, authenticated
  using (bucket_id = 'duty-archive' and private.is_admin());
create policy duty_archive_files_admin_insert on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'duty-archive' and private.is_admin());
create policy duty_archive_files_admin_update on storage.objects for update to anon, authenticated
  using (bucket_id = 'duty-archive' and private.is_admin()) with check (bucket_id = 'duty-archive' and private.is_admin());
create policy duty_archive_files_admin_delete on storage.objects for delete to anon, authenticated
  using (bucket_id = 'duty-archive' and private.is_admin());
