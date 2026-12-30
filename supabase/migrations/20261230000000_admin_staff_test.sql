-- Kullanıcı kararı 2026-12-30: kullanıcılara (asistanlara) test bildirimi yalnızca yönetici isterse gider.
-- (1) Asistan kendi cihazına test bildirimi isteyemez (push_test yalnız yönetici cihazı için çalışır).
-- (2) Yönetici, Bildirim Ayarları → Kullanıcı Bildirim Ayarları → "Test bildirimi gönder" (onaylı) ile
--     bütün asistanların ya da seçtiği asistanın bildirim açık cihazlarına test bildirimi gönderir.
-- Bu dosya yüklenirken hiçbir bildirim gönderilmez.

create or replace function public.push_test(p_endpoint text, p_role text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_role <> 'admin' or not private.is_admin() then return false; end if;
  update public.push_subscriptions set last_test_at = now()
   where endpoint = p_endpoint and role = 'admin'
     and (last_test_at is null or last_test_at < now() - interval '20 seconds')
  returning id into v_id;
  if v_id is null then return false; end if;
  perform private.push_send(jsonb_build_object('type', 'test', 'sub_id', v_id));
  return true;
end $$;
revoke all on function public.push_test(text, text) from public;
grant execute on function public.push_test(text, text) to anon, authenticated;

create or replace function public.admin_push_test_staff(p_assistant uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0;
begin
  if not private.is_admin() then raise exception 'Bu işlem için yönetici yetkisi gerekir.' using errcode = '42501'; end if;
  for r in
    select s.id from public.push_subscriptions s
      join public.assistants a on a.id = s.assistant_id
     where s.role = 'staff' and s.signed_out_at is null and a.is_active
       and (p_assistant is null or a.id = p_assistant)
  loop
    update public.push_subscriptions set last_test_at = now() where id = r.id;
    perform private.push_send(jsonb_build_object('type', 'test', 'sub_id', r.id));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.admin_push_test_staff(uuid) from public;
grant execute on function public.admin_push_test_staff(uuid) to anon, authenticated;
