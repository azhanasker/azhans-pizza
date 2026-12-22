-- Run this once in Supabase: SQL Editor, paste everything, press Run.
-- Running it again is safe. It never deletes anything.

create table if not exists public.customers (
  phone text primary key,
  visits integer not null default 0,
  orders integer not null default 0,
  total_spent numeric not null default 0,
  first_visit timestamptz not null default now(),
  last_visit timestamptz not null default now()
);

-- One row per customer per day, so two orders on the same evening are one visit.
create table if not exists public.visits (
  phone text not null references public.customers (phone) on delete cascade,
  visit_date date not null,
  table_number integer not null,
  primary key (phone, visit_date)
);

create table if not exists public.orders (
  id text primary key,
  number bigint generated always as identity,
  table_number integer not null,
  lines jsonb not null,
  total numeric not null,
  note text not null default '',
  status text not null default 'new' check (status in ('new', 'cooking', 'done')),
  phone text references public.customers (phone) on delete set null,
  placed_at timestamptz not null default now(),
  changed_at timestamptz not null default now()
);
create index if not exists orders_placed_at on public.orders (placed_at);
create index if not exists orders_phone on public.orders (phone);

-- Only the app's secret key may read or change these tables.
alter table public.customers enable row level security;
alter table public.visits enable row level security;
alter table public.orders enable row level security;
revoke all on public.customers, public.visits, public.orders from anon, authenticated;
grant select, insert, update, delete on public.customers, public.visits, public.orders to service_role;

-- An order the way the app reads it. The phone number is left out on purpose.
create or replace function public.order_for_app(o public.orders) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', o.id, 'number', o.number, 'table', o.table_number, 'lines', o.lines, 'total', o.total,
    'note', o.note, 'status', o.status,
    'placedAt', floor(extract(epoch from o.placed_at) * 1000),
    'changedAt', floor(extract(epoch from o.changed_at) * 1000));
$$;

-- Saves an order and, if a number was given, the customer and their visit: all of it or none of it.
create or replace function public.place_order(new_order jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  saved public.orders;
  customer text := nullif(new_order ->> 'phone', '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
  new_visit integer;
begin
  insert into public.orders (id, table_number, lines, total, note)
  values (new_order ->> 'id', (new_order ->> 'table')::integer, new_order -> 'lines',
          (new_order ->> 'total')::numeric, coalesce(new_order ->> 'note', ''))
  on conflict (id) do nothing
  returning * into saved;

  -- The same order sent twice by a phone on weak Wi-Fi is only counted once.
  if saved.id is null then
    select * into saved from public.orders where id = new_order ->> 'id';
    return public.order_for_app(saved);
  end if;

  if customer is not null then
    insert into public.customers (phone) values (customer) on conflict (phone) do nothing;
    insert into public.visits (phone, visit_date, table_number) values (customer, today, saved.table_number)
      on conflict (phone, visit_date) do nothing;
    get diagnostics new_visit = row_count;
    update public.customers c set
      visits = c.visits + new_visit, orders = c.orders + 1,
      total_spent = c.total_spent + saved.total, last_visit = now()
    where c.phone = customer;
    update public.orders set phone = customer where id = saved.id;
  end if;
  return public.order_for_app(saved);
end;
$$;

create or replace function public.set_order_status(order_id text, new_status text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  saved public.orders;
begin
  update public.orders set status = new_status, changed_at = now() where id = order_id returning * into saved;
  if saved.id is null then return null; end if;
  return public.order_for_app(saved);
end;
$$;

-- Every unfinished order, plus everything from the last 24 hours.
create or replace function public.recent_orders() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(public.order_for_app(o) order by o.placed_at), '[]'::jsonb)
  from public.orders o
  where o.status <> 'done' or o.placed_at > now() - interval '24 hours';
$$;

revoke execute on function public.order_for_app(public.orders), public.place_order(jsonb),
  public.set_order_status(text, text), public.recent_orders() from public, anon, authenticated;
grant execute on function public.order_for_app(public.orders), public.place_order(jsonb),
  public.set_order_status(text, text), public.recent_orders() to service_role;

-- ---------- The staff Menu page ----------
-- One row per dish that was switched off or added. Dishes from the menu.json file have no section or price here.
create table if not exists public.menu_items (
  id bigint generated always as identity primary key,
  name text not null unique,
  available boolean not null default true,
  section text,
  price numeric,
  veg boolean,
  created_at timestamptz not null default now(),
  check (section is null or (price is not null and price >= 0 and veg is not null))
);
create table if not exists public.menu_photos (
  item_id bigint primary key references public.menu_items (id) on delete cascade,
  jpeg_base64 text not null
);
alter table public.menu_items enable row level security;
alter table public.menu_photos enable row level security;
revoke all on public.menu_items, public.menu_photos from anon, authenticated;
grant select, insert, update, delete on public.menu_items, public.menu_photos to service_role;

create or replace function public.menu_changes() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'available', i.available,
    'section', i.section, 'price', i.price, 'veg', i.veg) order by i.id), '[]'::jsonb)
  from public.menu_items i;
$$;

create or replace function public.set_item_available(item_name text, is_available boolean) returns jsonb
language plpgsql set search_path = '' as $$
begin
  insert into public.menu_items (name, available) values (item_name, is_available)
  on conflict (name) do update set available = excluded.available;
  return public.menu_changes();
end;
$$;

create or replace function public.add_menu_item(new_item jsonb, photo_base64 text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  new_id bigint;
begin
  insert into public.menu_items as i (name, section, price, veg)
  values (new_item ->> 'name', new_item ->> 'section', (new_item ->> 'price')::numeric, (new_item ->> 'veg')::boolean)
  -- A leftover switch of a dish that is no longer in menu.json may be reused. An added dish is never overwritten.
  on conflict (name) do update set available = true, section = excluded.section, price = excluded.price, veg = excluded.veg
    where i.section is null
  returning i.id into new_id;
  if new_id is null then raise unique_violation using message = 'That name is taken'; end if;
  insert into public.menu_photos (item_id, jpeg_base64) values (new_id, photo_base64);
  return public.menu_changes();
end;
$$;

create or replace function public.menu_photo(photo_item bigint) returns text
language sql stable set search_path = '' as $$
  select p.jpeg_base64 from public.menu_photos p where p.item_id = photo_item;
$$;

revoke execute on function public.menu_changes(), public.set_item_available(text, boolean),
  public.add_menu_item(jsonb, text), public.menu_photo(bigint) from public, anon, authenticated;
grant execute on function public.menu_changes(), public.set_item_available(text, boolean),
  public.add_menu_item(jsonb, text), public.menu_photo(bigint) to service_role;

-- Tells Supabase to notice the new functions straight away.
notify pgrst, 'reload schema';
