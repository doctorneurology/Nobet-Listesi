-- Yönetici Bildirim Ayarları: app_settings 'admin_notify' = { code_manual, code_auto, request_new, request_update } (true/false).
-- Şifre kodu bildirimleri push-notify içinde, nöbet isteği bildirimleri bu tetikleyicide ayara göre süzülür.
-- Nöbet isteği bildirimleri varsayılan olarak kapalıdır (önceki davranış); yönetici Admin Paneli → Bildirim Ayarları'ndan açabilir.

create or replace function private.admin_notify_on(p_key text, p_default boolean)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case when jsonb_typeof(s.value -> p_key) = 'boolean' then (s.value -> p_key)::boolean end
    from public.app_settings s where s.key = 'admin_notify'), p_default)
$$;
revoke all on function private.admin_notify_on(text, boolean) from public, anon, authenticated;

create or replace function private.push_on_message()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (tg_op = 'INSERT' and private.admin_notify_on('request_new', false))
     or (tg_op = 'UPDATE' and (new.body is distinct from old.body or new.marks is distinct from old.marks)
         and private.admin_notify_on('request_update', false)) then
    perform private.push_send(jsonb_build_object('type', 'request', 'message_id', new.id, 'op', tg_op));
  end if;
  return null;
end $$;

drop trigger if exists push_request_messages on public.request_messages;
create trigger push_request_messages after insert or update on public.request_messages
  for each row execute function private.push_on_message();
