-- Programın nöbet verisi (2. Asistanlar, 4. İstekler, kurallar, oluşturulan listeler ve geçmiş) bilgisayarlar
-- arasında ortak tutulur (kullanıcı kararı, 2026-11-30). Tek satır ('main').
-- Değişiklik Kaydı'na (audit_log) yazılmaz: her kayıtta tüm verinin eski/yeni kopyası depolamayı hızla doldururdu.
-- Değişiklik bildirimi küçük bir app_settings anahtarıyla ('app_data_meta') yapılır.

create table public.app_data (
  id         text primary key default 'main' check (id = 'main'),
  data       jsonb not null default '{}'::jsonb check (pg_column_size(data) < 20000000),
  version    integer not null default 1,
  client_id  text check (client_id is null or char_length(client_id) <= 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.app_data enable row level security;
create trigger app_data_version before update on public.app_data
  for each row execute function private.bump_version();

-- Yalnızca yönetici alanı (şifresiz yönetim kararı gereği oturumsuz ziyaretçi dâhil; personel oturumu hariç)
create policy app_data_admin_all on public.app_data for all to anon, authenticated
  using (private.is_admin()) with check (private.is_admin());
grant select, insert, update on public.app_data to anon, authenticated;
