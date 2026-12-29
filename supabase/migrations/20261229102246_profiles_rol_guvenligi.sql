-- 29 Aralık 2026 — profiles: müşterinin kendini yönetici yapabilmesi
--
-- İKİ AÇIK, ikisi de yalnızca herkese açık anon anahtarla kullanılabiliyordu:
--
-- 1) handle_new_user rolü kayıt metadatasından alıyordu:
--      signUp({ options: { data: { role: 'admin' } } })
--    yapan herkes admin profiliyle doğuyordu. Web ve mobil kayıt formları
--    'customer' gönderiyor ama formu atlamak tek satır. Rol artık her zaman
--    'customer'. Personel hesapları staff-admin fonksiyonuyla (service role)
--    açılıyor ve rol orada ayrıca yazılıyor — o akış etkilenmez.
--
-- 2) profiles_update politikası kullanıcının KENDİ satırını güncellemesine
--    izin veriyor, ama kolon sınırı yoktu: bir müşteri kendi role,
--    permissions ve loyalty_points alanlarını değiştirebiliyordu
--    (role = 'admin' → is_staff() = true → tüm siparişler, ürünler, üyeler).
--    Artık kendi satırında yalnızca ad ve telefon değişebilir. Personel
--    işlemleri service role ile çalışan staff-admin üzerinden gidiyor.
--
-- Geri alma:
--   grant update on public.profiles to authenticated;
--   (handle_new_user için eski gövde: role = coalesce(meta->>'role','customer'))

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  insert into public.profiles (id, full_name, phone, role, loyalty_points)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    public.normalize_phone(new.raw_user_meta_data->>'phone'),
    'customer',
    0
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke update on public.profiles from anon, authenticated;
revoke update (id, role, permissions, loyalty_points, can_take_orders,
               can_close_tables, can_manage_products, created_at)
  on public.profiles from anon, authenticated;
grant update (full_name, phone) on public.profiles to authenticated;
