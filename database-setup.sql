-- Run this once in Supabase: SQL Editor, paste everything, press Run.
-- Running it again is safe. It keeps everything that is already saved.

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
-- One row per dish that staff switched off, edited, deleted or added. Rows without a section only switch a dish on or off.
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
-- "original" is the dish's name in the menu.json file, and is empty for dishes that staff added.
alter table public.menu_items add column if not exists original text;
alter table public.menu_items add column if not exists deleted boolean not null default false;
alter table public.menu_items add column if not exists about text not null default '';
alter table public.menu_photos add column if not exists version integer not null default 1;
create unique index if not exists menu_items_original on public.menu_items (original);
update public.menu_items set original = name where section is null and original is null;

alter table public.menu_items enable row level security;
alter table public.menu_photos enable row level security;
revoke all on public.menu_items, public.menu_photos from anon, authenticated;
grant select, insert, update, delete on public.menu_items, public.menu_photos to service_role;

create or replace function public.menu_rows() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'original', i.original,
    'available', i.available, 'deleted', i.deleted, 'section', i.section, 'price', i.price, 'veg', i.veg,
    'about', i.about, 'photo', p.version) order by i.id), '[]'::jsonb)
  from public.menu_items i left join public.menu_photos p on p.item_id = i.id;
$$;

create or replace function public.set_item_available(item_name text, is_available boolean) returns jsonb
language plpgsql set search_path = '' as $$
begin
  update public.menu_items set available = is_available where name = item_name;
  if not found then
    insert into public.menu_items (name, original, available) values (item_name, item_name, is_available);
  end if;
  return public.menu_rows();
end;
$$;

-- "was" is the dish's name until now. Without it, this adds a new dish. Without a photo, the old photo stays.
create or replace function public.save_menu_item(was text, item jsonb, photo_base64 text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  saved_id bigint;
begin
  if was is not null then
    update public.menu_items set name = item ->> 'name', section = item ->> 'section', price = (item ->> 'price')::numeric,
      veg = (item ->> 'veg')::boolean, about = coalesce(item ->> 'about', '')
    where name = was returning id into saved_id;
  end if;
  if saved_id is null then
    insert into public.menu_items (name, original, section, price, veg, about)
    values (item ->> 'name', was, item ->> 'section', (item ->> 'price')::numeric, (item ->> 'veg')::boolean, coalesce(item ->> 'about', ''))
    returning id into saved_id;
  end if;
  if photo_base64 is not null then
    insert into public.menu_photos as p (item_id, jpeg_base64) values (saved_id, photo_base64)
    on conflict (item_id) do update set jpeg_base64 = excluded.jpeg_base64, version = p.version + 1;
  end if;
  return public.menu_rows();
end;
$$;

-- A dish that staff added is removed. A dish from menu.json is marked instead, so it doesn't come back from the file.
create or replace function public.delete_menu_item(item_name text) returns jsonb
language plpgsql set search_path = '' as $$
begin
  delete from public.menu_items where name = item_name and original is null;
  if not found then
    perform public.set_item_available(item_name, false);
    update public.menu_items set deleted = true, name = name || ' (deleted ' || id || ')' where name = item_name;
  end if;
  return public.menu_rows();
end;
$$;

create or replace function public.menu_photo(photo_item bigint) returns text
language sql stable set search_path = '' as $$
  select p.jpeg_base64 from public.menu_photos p where p.item_id = photo_item;
$$;

revoke execute on function public.menu_rows(), public.set_item_available(text, boolean),
  public.save_menu_item(text, jsonb, text), public.delete_menu_item(text), public.menu_photo(bigint) from public, anon, authenticated;
grant execute on function public.menu_rows(), public.set_item_available(text, boolean),
  public.save_menu_item(text, jsonb, text), public.delete_menu_item(text), public.menu_photo(bigint) to service_role;

-- Tells Supabase to notice the new functions straight away.
notify pgrst, 'reload schema';
