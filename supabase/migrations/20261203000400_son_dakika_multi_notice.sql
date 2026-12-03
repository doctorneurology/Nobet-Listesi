-- Kullanıcı kararı 2026-12-03 (4): Son Dakika İzni bildirimi aynı kayıt için birden çok kez gönderilebilir.
-- son_dakika_notices artık her gönderimin kaydını tutar (tekillik kaldırıldı); mevcut kayıtlar korunur.
alter table public.son_dakika_notices drop constraint if exists son_dakika_notices_pkey;
alter table public.son_dakika_notices add column if not exists id bigint generated always as identity primary key;
create index if not exists son_dakika_notices_rec_idx on public.son_dakika_notices (record_id, sent_key);
