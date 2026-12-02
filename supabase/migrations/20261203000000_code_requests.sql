-- Şifre kodu istekleri — kullanıcı kararı 2026-12-02.
-- Personel "Şifremi unuttum → Kod İste" dediğinde kayıt düşer ve yöneticinin cihazlarına bildirim gider.
-- Yönetici kod ürettiğinde kayıt silinir. Kayıt yalnızca Edge Function (service role) ile yazılır;
-- yönetici paneli yalnızca okur ("Kod istedi" etiketi için).
create table public.account_code_requests (
  assistant_id uuid primary key references public.assistants(id) on delete cascade,
  requested_at timestamptz not null default now()
);
alter table public.account_code_requests enable row level security;
revoke all on public.account_code_requests from public, anon, authenticated;
grant select on public.account_code_requests to anon, authenticated;
create policy account_code_requests_admin_read on public.account_code_requests
  for select to anon, authenticated using (private.is_admin());
grant select, insert, update, delete on public.account_code_requests to service_role;
