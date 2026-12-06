-- Kullanıcı kararı 2026-12-07 (2): request_settings = { enabled, blocked: [...], allowed: [...] }
--  enabled = true  → herkesten istenen gün alınır; yalnızca 'blocked' listesindekilerden alınmaz.
--  enabled = false → kimseden istenen gün alınmaz; yalnızca 'allowed' listesindekilerden alınır.
create or replace function private.requests_allowed(p_assistant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case when coalesce((s.value->>'enabled')::boolean, true)
                then not coalesce(s.value->'blocked' ? p_assistant::text, false)
                else coalesce(s.value->'allowed' ? p_assistant::text, false) end
      from public.app_settings s where s.key = 'request_settings'), true);
$$;
