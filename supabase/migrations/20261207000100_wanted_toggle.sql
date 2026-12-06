-- Kullanıcı düzeltmesi 2026-12-07: "İstek al" anahtarı yalnızca İSTENEN gün işaretini kapsar.
-- Kapalıyken (genel ya da kişi bazında) personel istenen gün gönderemez; istenmeyen gün, izin ve mesaj serbesttir.
-- Ayar aynı yerde: app_settings 'request_settings' = { enabled, blocked } (private.requests_allowed).

create or replace function private.marks_have_wanted(p_marks jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select exists (select 1 from jsonb_each_text(case when jsonb_typeof(p_marks) = 'object' then p_marks else '{}'::jsonb end) e where e.value = 'wanted');
$$;
grant execute on function private.marks_have_wanted(jsonb) to anon, authenticated;

drop policy if exists messages_staff_insert on public.request_messages;
create policy messages_staff_insert on public.request_messages for insert to authenticated
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id)
              and (private.requests_allowed(assistant_id) or not private.marks_have_wanted(marks)));
drop policy if exists messages_staff_update on public.request_messages;
create policy messages_staff_update on public.request_messages for update to authenticated
  using (assistant_id = private.my_assistant_id() and private.period_is_open(period_id))
  with check (assistant_id = private.my_assistant_id() and private.period_is_open(period_id)
              and (private.requests_allowed(assistant_id) or not private.marks_have_wanted(marks)));
