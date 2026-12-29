-- 29 Aralık 2026 — damga kartı, site ayarları, web ürün önerileri
--
-- Mevcut tabloların verisine ve kolonlarına dokunulmaz; yeni tablolar
-- profiles ve products'a yalnızca yabancı anahtarla bağlanır.
--
--   site_settings  tek satır. Herkes okur (web), yalnızca personel günceller
--                  (kasa → Ayarlar → Sadakat ve Web).
--   promotions     web menüsünde açılışta gösterilen öneriler. Herkes okur,
--                  personel yazar.
--   stamp_cards    üyenin güncel damga bakiyesi.
--   stamp_events   damga defteri: her basma, ödül ve düzeltme bir satır.
--                  İkisi de YALNIZCA aşağıdaki fonksiyonlarla yazılır; üye
--                  sadece kendi kaydını, personel hepsini görür.
--
-- Geri alma:
--   drop function public.give_stamps(uuid, integer, bigint, text);
--   drop function public.redeem_stamps(uuid, integer, bigint);
--   drop function public.adjust_stamps(uuid, integer, text);
--   drop table public.stamp_events, public.stamp_cards,
--              public.promotions, public.site_settings;

-- ── Site ayarları ────────────────────────────────────────────────────
create table public.site_settings (
  id                 smallint    primary key default 1 check (id = 1),
  stamps_enabled     boolean     not null default false,
  stamp_goal         integer     not null default 8 check (stamp_goal between 2 and 50),
  stamp_reward_label text        not null default '1 kahve'
                       check (char_length(stamp_reward_label) between 1 and 40),
  stamp_category_ids bigint[]    not null default '{}',
  web_theme          text        not null default 'none' check (web_theme in ('none', 'winter')),
  updated_at         timestamptz not null default now()
);
insert into public.site_settings (id) values (1);

alter table public.site_settings enable row level security;
create policy site_settings_select on public.site_settings
  for select to anon, authenticated using (true);
create policy site_settings_update on public.site_settings
  for update to authenticated using (public.is_staff()) with check (public.is_staff());

-- ── Web ürün önerileri ───────────────────────────────────────────────
create table public.promotions (
  id         bigint      generated always as identity primary key,
  product_id bigint      not null references public.products(id) on delete cascade,
  badge      text        not null default 'Yeni' check (char_length(badge) between 1 and 24),
  message    text        check (message is null or char_length(message) <= 160),
  starts_at  timestamptz,
  ends_at    timestamptz,
  is_active  boolean     not null default true,
  sort_order integer     not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint promotions_dates_chk
    check (starts_at is null or ends_at is null or ends_at > starts_at)
);
create index promotions_active_idx on public.promotions (is_active, sort_order);

alter table public.promotions enable row level security;
create policy promotions_select on public.promotions
  for select to anon, authenticated using (true);
create policy promotions_insert on public.promotions
  for insert to authenticated with check (public.is_staff());
create policy promotions_update on public.promotions
  for update to authenticated using (public.is_staff()) with check (public.is_staff());
create policy promotions_delete on public.promotions
  for delete to authenticated using (public.is_staff());

-- ── Damga kartı ──────────────────────────────────────────────────────
create table public.stamp_cards (
  user_id        uuid        primary key references public.profiles(id) on delete cascade,
  balance        integer     not null default 0 check (balance >= 0),
  total_earned   integer     not null default 0,
  total_redeemed integer     not null default 0,
  updated_at     timestamptz not null default now()
);
alter table public.stamp_cards enable row level security;
create policy stamp_cards_select on public.stamp_cards
  for select to authenticated using (user_id = auth.uid() or public.is_staff());

-- order_id bilerek yabancı anahtar DEĞİL: orders kasanın en yoğun tablosu,
-- ona kilit/tetikleyici eklemiyoruz; defter sipariş silinse de kalmalı.
create table public.stamp_events (
  id         bigint      generated always as identity primary key,
  user_id    uuid        not null references public.profiles(id) on delete cascade,
  delta      integer     not null check (delta <> 0),
  kind       text        not null check (kind in ('stamp', 'redeem', 'adjust')),
  order_id   bigint,
  note       text        check (note is null or char_length(note) <= 200),
  created_by uuid        default auth.uid(),
  created_at timestamptz not null default now()
);
create index stamp_events_user_idx on public.stamp_events (user_id, created_at desc);
-- Aynı siparişe iki kez damga basılamaz (çift tık, iki cihaz aynı anda).
create unique index stamp_events_order_stamp_uq on public.stamp_events (order_id)
  where kind = 'stamp' and order_id is not null;

alter table public.stamp_events enable row level security;
create policy stamp_events_select on public.stamp_events
  for select to authenticated using (user_id = auth.uid() or public.is_staff());

-- ── Fonksiyonlar (tek yazma yolu) ────────────────────────────────────

-- Damga basar, yeni bakiyeyi döndürür.
create or replace function public.give_stamps(
  p_user_id  uuid,
  p_count    integer,
  p_order_id bigint default null,
  p_note     text   default null
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_balance integer;
begin
  if not public.is_staff() then
    raise exception 'yetkisiz: sadece personel damga basabilir';
  end if;
  if p_count is null or p_count < 1 or p_count > 20 then
    raise exception 'geçersiz damga sayısı';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id and role = 'customer') then
    raise exception 'üye bulunamadı';
  end if;
  if p_order_id is not null and exists (
       select 1 from public.stamp_events where order_id = p_order_id and kind = 'stamp') then
    raise exception 'bu siparişe zaten damga basıldı';
  end if;

  insert into public.stamp_cards as c (user_id, balance, total_earned)
  values (p_user_id, p_count, p_count)
  on conflict (user_id) do update
    set balance      = c.balance + excluded.balance,
        total_earned = c.total_earned + excluded.total_earned,
        updated_at   = now()
  returning c.balance into v_balance;

  insert into public.stamp_events (user_id, delta, kind, order_id, note)
  values (p_user_id, p_count, 'stamp', p_order_id, p_note);

  return v_balance;
end;
$$;

-- Ödülü kullandırır: bakiyeden stamp_goal kadar düşer. Kasa ekranda
-- gördüğü bakiyeyi gönderir; arada değiştiyse (başka cihaz, çift tık)
-- hiçbir şey düşmez ve hata döner — aynı ödül iki kez kullanılamaz.
create or replace function public.redeem_stamps(
  p_user_id          uuid,
  p_expected_balance integer,
  p_order_id         bigint default null
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_goal    integer;
  v_balance integer;
begin
  if not public.is_staff() then
    raise exception 'yetkisiz: sadece personel ödül kullandırabilir';
  end if;
  select stamp_goal into v_goal from public.site_settings where id = 1;

  update public.stamp_cards
     set balance        = balance - v_goal,
         total_redeemed = total_redeemed + 1,
         updated_at     = now()
   where user_id = p_user_id
     and balance = p_expected_balance
     and balance >= v_goal
  returning balance into v_balance;

  if v_balance is null then
    raise exception 'bakiye değişti veya yetersiz';
  end if;

  insert into public.stamp_events (user_id, delta, kind, order_id)
  values (p_user_id, -v_goal, 'redeem', p_order_id);

  return v_balance;
end;
$$;

-- Elle düzeltme (yanlış basılan damga, ödemesi tamamlanamayan ödül iadesi).
-- Açıklama zorunlu; bakiye eksiye düşemez.
create or replace function public.adjust_stamps(
  p_user_id uuid,
  p_delta   integer,
  p_note    text
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_balance integer;
begin
  if not public.is_staff() then
    raise exception 'yetkisiz: sadece personel damga düzeltebilir';
  end if;
  if p_delta is null or p_delta = 0 or abs(p_delta) > 50 then
    raise exception 'geçersiz düzeltme';
  end if;
  if p_note is null or char_length(btrim(p_note)) = 0 then
    raise exception 'düzeltme için açıklama zorunlu';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id and role = 'customer') then
    raise exception 'üye bulunamadı';
  end if;

  insert into public.stamp_cards (user_id) values (p_user_id)
  on conflict (user_id) do nothing;

  update public.stamp_cards
     set balance    = balance + p_delta,
         updated_at = now()
   where user_id = p_user_id
     and balance + p_delta >= 0
  returning balance into v_balance;

  if v_balance is null then
    raise exception 'bakiye eksiye düşemez';
  end if;

  insert into public.stamp_events (user_id, delta, kind, note)
  values (p_user_id, p_delta, 'adjust', btrim(p_note));

  return v_balance;
end;
$$;

revoke all on function public.give_stamps(uuid, integer, bigint, text)   from public, anon;
revoke all on function public.redeem_stamps(uuid, integer, bigint)       from public, anon;
revoke all on function public.adjust_stamps(uuid, integer, text)         from public, anon;
grant execute on function public.give_stamps(uuid, integer, bigint, text) to authenticated;
grant execute on function public.redeem_stamps(uuid, integer, bigint)     to authenticated;
grant execute on function public.adjust_stamps(uuid, integer, text)       to authenticated;
