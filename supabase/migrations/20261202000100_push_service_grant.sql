-- Canlı Supabase yeni tablolara service_role için otomatik yetki vermiyor (yerel ortam veriyor).
-- push-notify Edge Function abonelikleri okuyup güncelleyebilmeli; anon/authenticated için doğrudan erişim kapalı kalır.
grant select, insert, update, delete on public.push_subscriptions to service_role;
