-- Kullanıcı kararı 2026-12-03 (2):
-- (1) "Kod İste": kod yönetici beklenmeden otomatik üretilir ve KİŞİNİN KENDİ cihazlarına gider
--     (daha önce kendi hesabıyla girip bildirimleri açtığı cihazlar). Bu yüzden çıkışta cihaz kaydı silinmez,
--     "çıkış yapıldı" olarak işaretlenir: çıkış yapılmış cihaza olağan bildirimler gitmez, yalnızca kendi şifre kodu gider.
--     Cihaza başka bir personel giriş yaparsa önceki kişinin kaydı silinir (kod başkasının eline geçmesin).
-- (2) Asistan nöbet isteği gönderince/güncelleyince yöneticiye bildirim gitmez (yönetici yalnızca kod taleplerinde bildirim alır).

-- ---------- (2) Nöbet isteği bildirimi kaldırılır
drop trigger if exists push_request_messages on public.request_messages;
drop function if exists private.push_on_message();

-- ---------- (1) Çıkış yapılmış cihaz
alter table public.push_subscriptions add column if not exists signed_out_at timestamptz;

-- Bildirimleri açınca (yeniden) etkin olur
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
  on conflict (endpoint, role) do update set p256dh = excluded.p256dh, auth = excluded.auth,
    assistant_id = excluded.assistant_id, signed_out_at = null;
end $$;

-- Zil düğmesi yalnızca etkin (çıkış yapılmamış) kayıtta yeşil görünür
create or replace function public.push_status(p_endpoint text, p_role text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.push_subscriptions s where s.endpoint = p_endpoint and s.role = p_role
                   and (p_role <> 'staff' or (s.assistant_id = private.my_assistant_id() and s.signed_out_at is null)));
$$;

-- Personel çıkış yaparken: kayıt silinmez, "çıkış yapıldı" olarak işaretlenir
create or replace function public.push_signout(p_endpoint text)
returns void language sql security definer set search_path = '' as $$
  update public.push_subscriptions set signed_out_at = now()
   where endpoint = p_endpoint and role = 'staff' and assistant_id = private.my_assistant_id();
$$;

-- Personel giriş yapınca: bu cihazdaki kendi kaydı yeniden etkinleşir; başka personelin kaydı silinir
create or replace function public.push_signin(p_endpoint text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_aid uuid := private.my_assistant_id();
begin
  if v_aid is null then return; end if;
  delete from public.push_subscriptions where endpoint = p_endpoint and role = 'staff' and assistant_id <> v_aid;
  update public.push_subscriptions set signed_out_at = null where endpoint = p_endpoint and role = 'staff' and assistant_id = v_aid;
end $$;

revoke all on function public.push_signout(text), public.push_signin(text) from public;
grant execute on function public.push_signout(text), public.push_signin(text) to authenticated;
