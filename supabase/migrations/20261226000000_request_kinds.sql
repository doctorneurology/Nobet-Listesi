-- Kullanıcı isteği 2026-12-26: İstekleri Düzenle üç başlık — İstekler (istenen gün), İstenmeyenler, İzinler.
-- Her biri genel ya da kişi bazında açılıp kapanır ve en çok kaç gün işaretlenebileceği sınırlanabilir.
-- İzinlerde ek kural: izin yalnız hafta içi günlere yazılabilir (weekdayOnly, varsayılan açık).
--
-- app_settings 'request_settings' =
--   { enabled, blocked: [id], allowed: [id], limit, limits: {id: n},          -- İstenen gün (eski anahtarlar aynen)
--     unwanted: { enabled, blocked, allowed, limit, limits },                 -- İstenmeyen gün
--     permit:   { enabled, blocked, allowed, limit, limits, weekdayOnly } }   -- İzinli gün
--   limit: herkes için en çok gün (yoksa sınırsız); limits: kişiye özel sınır (genel sınırın yerine geçer).
-- Mesaj metni her durumda gönderilebilir. Bu dosya hiçbir bildirim göndermez.

create or replace function private.req_cfg(p_kind text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when p_kind = 'wanted' then s.value else s.value->p_kind end
    from public.app_settings s where s.key = 'request_settings';
$$;

create or replace function private.kind_allowed(p_assistant uuid, p_kind text)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when coalesce((c->>'enabled')::boolean, true)
              then not coalesce(c->'blocked' ? p_assistant::text, false)
              else coalesce(c->'allowed' ? p_assistant::text, false) end
    from (select private.req_cfg(p_kind) as c) x;
$$;

create or replace function private.kind_limit(p_assistant uuid, p_kind text)
returns integer language sql stable security definer set search_path = '' as $$
  select case when jsonb_typeof(c->'limits'->(p_assistant::text)) = 'number' then floor((c->'limits'->>(p_assistant::text))::numeric)::integer
              when jsonb_typeof(c->'limit') = 'number' then floor((c->>'limit')::numeric)::integer end
    from (select private.req_cfg(p_kind) as c) x;
$$;

create or replace function private.permit_weekday_only()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((private.req_cfg('permit')->>'weekdayOnly')::boolean, true);
$$;

-- Gönderilen takvim işaretleri kurallara uyuyor mu?
create or replace function private.marks_ok(p_assistant uuid, p_marks jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
  with m as (
    select e.key as d, e.value as k
      from jsonb_each_text(case when jsonb_typeof(p_marks) = 'object' then p_marks else '{}'::jsonb end) e
  ), c as (select k, count(*) as n from m group by k)
  select not exists (
           select 1 from c
            where c.k in ('wanted', 'unwanted', 'permit')
              and (not private.kind_allowed(p_assistant, c.k)
                   or c.n > coalesce(private.kind_limit(p_assistant, c.k), 2147483647)))
     and not (private.permit_weekday_only() and exists (
           select 1 from m
            where m.k = 'permit'
              and case when m.d ~ '^\d{4}-\d{2}-\d{2}$' then extract(isodow from m.d::date) in (6, 7) else false end));
$$;

revoke all on function private.req_cfg(text) from public;
revoke all on function private.kind_allowed(uuid, text) from public;
revoke all on function private.kind_limit(uuid, text) from public;
revoke all on function private.permit_weekday_only() from public;
revoke all on function private.marks_ok(uuid, jsonb) from public;
grant execute on function private.req_cfg(text) to anon, authenticated;
grant execute on function private.kind_allowed(uuid, text) to anon, authenticated;
grant execute on function private.kind_limit(uuid, text) to anon, authenticated;
grant execute on function private.permit_weekday_only() to anon, authenticated;
grant execute on function private.marks_ok(uuid, jsonb) to anon, authenticated;

drop policy if exists messages_staff_insert on public.request_messages;
create policy messages_staff_insert on public.request_messages for insert to authenticated
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id)
              and private.marks_ok(assistant_id, marks));
drop policy if exists messages_staff_update on public.request_messages;
create policy messages_staff_update on public.request_messages for update to authenticated
  using (assistant_id = private.my_assistant_id() and private.period_is_open(period_id))
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id)
              and private.marks_ok(assistant_id, marks));

-- Personel: hangi işaretleri, en çok kaç gün gönderebilir? ('allowed' eski sürümler için korunur)
create or replace function public.my_request_permission()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'enabled', coalesce((select (s.value->>'enabled')::boolean from public.app_settings s where s.key = 'request_settings'), true),
    'allowed', private.kind_allowed(x.me, 'wanted'),
    'kinds', jsonb_build_object(
      'wanted',   jsonb_build_object('allowed', private.kind_allowed(x.me, 'wanted'),   'limit', private.kind_limit(x.me, 'wanted')),
      'unwanted', jsonb_build_object('allowed', private.kind_allowed(x.me, 'unwanted'), 'limit', private.kind_limit(x.me, 'unwanted')),
      'permit',   jsonb_build_object('allowed', private.kind_allowed(x.me, 'permit'),   'limit', private.kind_limit(x.me, 'permit'),
                                     'weekdayOnly', private.permit_weekday_only())))
    from (select private.my_assistant_id() as me) x;
$$;
revoke all on function public.my_request_permission() from public;
grant execute on function public.my_request_permission() to authenticated;
