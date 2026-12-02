-- Anlık bildirimler (Web Push) — kullanıcı kararı 2026-12-02.
-- Olaylar: (1) asistan isteğini gönderince/güncelleyince → yönetici cihazları,
--          (2) yeni dönem istek gönderimine açılınca → asistan cihazları,
--          (3) Son Dakika İzni'nde görevlendirme onaylanınca → görevlendirilen asistan.
-- Bildirimler veritabanındaki gerçek değişiklikten tetiklenir (pg_net → push-notify Edge Function).
-- Gönderim adresi ve gizli anahtar private.push_config tablosunda durur; depoya yazılmaz, kurulumda ayrıca girilir.

create extension if not exists pg_net with schema extensions;

create table public.push_subscriptions (
  id           uuid primary key default gen_random_uuid(),
  endpoint     text not null check (char_length(endpoint) between 10 and 1000 and endpoint ~ '^https?://'),
  p256dh       text not null check (char_length(p256dh) between 20 and 200),
  auth         text not null check (char_length(auth) between 8 and 100),
  role         text not null check (role in ('admin', 'staff')),
  assistant_id uuid references public.assistants(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_ok_at   timestamptz,
  unique (endpoint, role),
  check ((role = 'staff') = (assistant_id is not null))
);
alter table public.push_subscriptions enable row level security;
-- Doğrudan erişim yok; yalnızca aşağıdaki işlevlerle ve Edge Function (service role) ile kullanılır.
revoke all on public.push_subscriptions from anon, authenticated;

create table private.push_config (
  id     integer primary key default 1 check (id = 1),
  url    text not null,
  secret text not null
);
revoke all on private.push_config from public, anon, authenticated;

-- Bu cihazı bildirimlere kaydeder. Personel yalnızca kendi adına, yönetici alanı yalnızca yönetici olarak kaydolabilir.
create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_aid uuid;
begin
  if p_endpoint !~ '^https://' then raise exception 'Geçersiz bildirim adresi' using errcode = '22023'; end if;
  if p_role = 'staff' then
    v_aid := private.my_assistant_id();
    if v_aid is null then raise exception 'Yetkisiz işlem' using errcode = '42501'; end if;
  elsif p_role = 'admin' then
    if not private.is_admin() then raise exception 'Yetkisiz işlem' using errcode = '42501'; end if;
  else
    raise exception 'Geçersiz rol' using errcode = '22023';
  end if;
  insert into public.push_subscriptions (endpoint, p256dh, auth, role, assistant_id)
  values (p_endpoint, p_p256dh, p_auth, p_role, v_aid)
  on conflict (endpoint, role) do update set p256dh = excluded.p256dh, auth = excluded.auth, assistant_id = excluded.assistant_id;
end $$;

-- Bu cihazın kaydını siler; aynı cihazda kalan kayıt sayısını döndürür
create or replace function public.push_unsubscribe(p_endpoint text, p_role text)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if p_role = 'staff' then
    delete from public.push_subscriptions where endpoint = p_endpoint and role = 'staff' and assistant_id = private.my_assistant_id();
  elsif p_role = 'admin' and private.is_admin() then
    delete from public.push_subscriptions where endpoint = p_endpoint and role = 'admin';
  end if;
  select count(*) into n from public.push_subscriptions where endpoint = p_endpoint;
  return n;
end $$;

-- Bu cihaz verilen rolde kayıtlı mı?
create or replace function public.push_status(p_endpoint text, p_role text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.push_subscriptions s where s.endpoint = p_endpoint and s.role = p_role
                   and (p_role <> 'staff' or s.assistant_id = private.my_assistant_id()));
$$;

revoke all on function public.push_subscribe(text, text, text, text), public.push_unsubscribe(text, text), public.push_status(text, text) from public;
grant execute on function public.push_subscribe(text, text, text, text), public.push_unsubscribe(text, text), public.push_status(text, text) to anon, authenticated;

-- Bildirim isteğini Edge Function'a iletir. Hata asıl işlemi asla durdurmaz.
create or replace function private.push_send(p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare cfg record;
begin
  select url, secret into cfg from private.push_config where id = 1;
  if cfg.url is null or not exists (select 1 from public.push_subscriptions) then return; end if;
  perform net.http_post(
    url := cfg.url, body := p,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', cfg.secret),
    timeout_milliseconds := 8000);
exception when others then
  raise warning 'push_send: %', sqlerrm;
end $$;

create or replace function private.push_on_message()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.body is distinct from old.body or new.marks is distinct from old.marks then
    perform private.push_send(jsonb_build_object('type', 'request', 'message_id', new.id, 'op', tg_op));
  end if;
  return null;
end $$;
create trigger push_request_messages after insert or update on public.request_messages
  for each row execute function private.push_on_message();

create or replace function private.push_on_period()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.is_open and (tg_op = 'INSERT' or not old.is_open) then
    perform private.push_send(jsonb_build_object('type', 'period_open', 'period_id', new.id));
  end if;
  return null;
end $$;
create trigger push_request_periods after insert or update on public.request_periods
  for each row execute function private.push_on_period();

create or replace function private.push_on_setting()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.key = 'son_dakika' and (tg_op = 'INSERT' or new.value is distinct from old.value) then
    perform private.push_send(jsonb_build_object('type', 'son_dakika', 'old', case when tg_op = 'UPDATE' then old.value end, 'new', new.value));
  end if;
  return null;
end $$;
create trigger push_app_settings after insert or update on public.app_settings
  for each row execute function private.push_on_setting();

-- "Test bildirimi gönder": yalnızca kendi kaydı olan cihaza, en sık 20 saniyede bir
alter table public.push_subscriptions add column last_test_at timestamptz;
create or replace function public.push_test(p_endpoint text, p_role text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_role = 'admin' and not private.is_admin() then return false; end if;
  update public.push_subscriptions set last_test_at = now()
   where endpoint = p_endpoint and role = p_role
     and (p_role <> 'staff' or assistant_id = private.my_assistant_id())
     and (last_test_at is null or last_test_at < now() - interval '20 seconds')
  returning id into v_id;
  if v_id is null then return false; end if;
  perform private.push_send(jsonb_build_object('type', 'test', 'sub_id', v_id));
  return true;
end $$;
revoke all on function public.push_test(text, text) from public;
grant execute on function public.push_test(text, text) to anon, authenticated;
