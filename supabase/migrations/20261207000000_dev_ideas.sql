-- Kullanıcı kararı 2026-12-07: Ayarlar → Geliştirme Fikirleri (yalnızca not defteri).
-- Notlar app_settings 'dev_ideas' = { items: [{ id, text, created_at }] } içinde tutulur (yönetici erişimi, sürüm denetimli).
-- Kullanıcının "şimdilik fikir olarak kalsın" dediği maddeler başlangıç notları olarak eklenir.
insert into public.app_settings (key, value) values ('dev_ideas', jsonb_build_object('items', jsonb_build_array(
  jsonb_build_object('id', 'i1', 'created_at', '2026-12-06T12:00:00Z', 'text',
    'Personel sayfasına "Belgeler" alanı: yöneticinin yüklediği belgeler personel tarafından görülebilsin. Kota dolmasın diye yüklenen belgeler otomatik olarak küçültülsün.'),
  jsonb_build_object('id', 'i2', 'created_at', '2026-12-06T12:00:00Z', 'text',
    'Eski nöbet listeleri, istek listeleri ve görev yerleri listeleri personele de gösterilebilsin.'),
  jsonb_build_object('id', 'i3', 'created_at', '2026-12-06T12:00:00Z', 'text',
    'Nöbet listesi, Joker listesi ve görev yerleri yayınlanınca personele bildirim gönderilsin.')
)))
on conflict (key) do nothing;
