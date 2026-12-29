-- Web "Hesabım" sayfası için tek istekte profil özeti.
--
-- Neden: profil sayfası açılışta 3 ayrı istek atıyordu (son 20 siparişin tüm
-- kalemleri + ekleri iç içe, damga bakiyesi, damga olayları). Bu fonksiyon
-- hesabı veritabanında yapıp yalnızca özeti döndürür (~1-4 KB).
--
-- SECURITY INVOKER: çağıranın kendi yetkisiyle ve RLS altında çalışır;
-- orders/order_items okuma kuralı ileride "yalnızca kendi satırın" diye
-- sıkılaştırılsa da çalışmaya devam eder. auth.uid() yoksa NULL döner.
--
-- İptal edilen siparişler listelenmez (Aralık'taki ikiz sipariş hatasından
-- kalan iptaller müşteriyi yanıltıyordu); favoriler yalnızca tamamlanan
-- siparişlerden sayılır.
create or replace function public.my_profile_summary()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with me as (select auth.uid() as uid),
  recent as (
    select o.id, o.created_at, o.status, o.total, o.table_id
    from orders o
    where o.user_id = (select uid from me) and o.status <> 'cancelled'
    order by o.created_at desc
    limit 10
  ),
  recent_items as (
    select r.id as order_id,
           string_agg(oi.quantity || '× ' || coalesce(p.name, 'Ürün'), ', ' order by oi.id) as summary
    from recent r
    join order_items oi on oi.order_id = r.id
    left join products p on p.id = oi.product_id
    group by r.id
  ),
  favs as (
    select oi.product_id, max(p.name) as name, sum(oi.quantity)::int as qty
    from orders o
    join order_items oi on oi.order_id = o.id
    join products p on p.id = oi.product_id
    where o.user_id = (select uid from me) and o.status = 'completed'
    group by oi.product_id
    order by qty desc, max(o.created_at) desc
    limit 5
  )
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', r.id, 'created_at', r.created_at, 'status', r.status,
               'total', r.total, 'table_id', r.table_id,
               'items', coalesce(ri.summary, '')) order by r.created_at desc)
      from recent r left join recent_items ri on ri.order_id = r.id), '[]'::jsonb),
    'favorites', coalesce((
      select jsonb_agg(jsonb_build_object('product_id', f.product_id, 'name', f.name, 'qty', f.qty)
                       order by f.qty desc)
      from favs f), '[]'::jsonb),
    'stamps', jsonb_build_object(
      'balance', coalesce((select balance from stamp_cards where user_id = (select uid from me)), 0),
      'events', coalesce((
        select jsonb_agg(e order by e.created_at desc)
        from (select id, delta, kind, created_at from stamp_events
              where user_id = (select uid from me)
              order by created_at desc limit 5) e), '[]'::jsonb))
  )
  where (select uid from me) is not null;
$$;

revoke all on function public.my_profile_summary() from public, anon;
grant execute on function public.my_profile_summary() to authenticated;
