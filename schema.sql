-- ============================================================================
-- SQL-СКРИПТ ДЛЯ НАСТРОЙКИ БАЗЫ ДАННЫХ В SUPABASE (SQL Editor -> New query -> Run)
-- ============================================================================

-- 1. Таблица текущего состояния экрана и активного опроса
create table if not exists public.session_state (
  id int primary key default 1,
  current_view text not null default 'welcome', -- 'welcome' | 'poll' | 'outro'
  active_poll int not null default 1,
  show_results boolean not null default false,
  updated_at timestamptz not null default now(),
  constraint single_row check (id = 1)
);

insert into public.session_state (id, current_view, active_poll, show_results)
values (1, 'welcome', 1, false)
on conflict (id) do nothing;

-- 2. Таблица голосов участников (1 устройство = 1 голос в каждом опросе)
create table if not exists public.poll_votes (
  id uuid primary key default gen_random_uuid(),
  poll_id int not null,
  option_idx int not null,
  source text not null default 'qr', -- 'qr' | 'max'
  device_id text not null,
  created_at timestamptz not null default now(),
  constraint unique_device_poll unique (poll_id, device_id)
);

-- 3. Таблица ручных корректировок (для суммирования голосов из опроса в канале MAX)
create table if not exists public.poll_adjustments (
  poll_id int not null,
  option_idx int not null,
  extra_votes int not null default 0,
  primary key (poll_id, option_idx)
);

insert into public.poll_adjustments (poll_id, option_idx, extra_votes)
select p, o, 0
from generate_series(1, 3) as p, generate_series(0, 3) as o
on conflict (poll_id, option_idx) do nothing;

-- 4. Включаем Row Level Security и настраиваем права доступа
alter table public.session_state enable row level security;
alter table public.poll_votes enable row level security;
alter table public.poll_adjustments enable row level security;

drop policy if exists "Public read session_state" on public.session_state;
create policy "Public read session_state" on public.session_state for select using (true);

drop policy if exists "Public read poll_votes" on public.poll_votes;
create policy "Public read poll_votes" on public.poll_votes for select using (true);

drop policy if exists "Public insert poll_votes" on public.poll_votes;
create policy "Public insert poll_votes" on public.poll_votes for insert with check (true);

drop policy if exists "Public read poll_adjustments" on public.poll_adjustments;
create policy "Public read poll_adjustments" on public.poll_adjustments for select using (true);

-- 5. Защищённые PIN-кодом функции для пульта модератора (admin.html)
-- ВНИМАНИЕ: Если поменяете ADMIN_PIN в config.js, замените '2026' в строках ниже!

create or replace function public.admin_set_state(
  p_pin text,
  p_view text,
  p_poll int,
  p_show_results boolean
) returns void
language plpgsql
security definer
as $$
begin
  if p_pin <> '2026' then
    raise exception 'Неверный PIN-код модератора';
  end if;
  update public.session_state
  set current_view = p_view,
      active_poll = p_poll,
      show_results = p_show_results,
      updated_at = now()
  where id = 1;
end;
$$;

create or replace function public.admin_set_adjustments(
  p_pin text,
  p_poll_id int,
  p_adj int[]
) returns void
language plpgsql
security definer
as $$
begin
  if p_pin <> '2026' then
    raise exception 'Неверный PIN-код модератора';
  end if;
  for i in 0..3 loop
    insert into public.poll_adjustments (poll_id, option_idx, extra_votes)
    values (p_poll_id, i, coalesce(p_adj[i + 1], 0))
    on conflict (poll_id, option_idx)
    do update set extra_votes = excluded.extra_votes;
  end loop;
end;
$$;

create or replace function public.admin_reset_votes(
  p_pin text,
  p_poll_id int -- 0 = сбросить все опросы, 1/2/3 = конкретный опрос
) returns void
language plpgsql
security definer
as $$
begin
  if p_pin <> '2026' then
    raise exception 'Неверный PIN-код модератора';
  end if;
  if p_poll_id = 0 then
    delete from public.poll_votes;
    update public.poll_adjustments set extra_votes = 0;
  else
    delete from public.poll_votes where poll_id = p_poll_id;
    update public.poll_adjustments set extra_votes = 0 where poll_id = p_poll_id;
  end if;
end;
$$;

-- 6. Включаем мгновенную трансляцию изменений (Supabase Realtime)
alter publication supabase_realtime add table public.session_state;
alter publication supabase_realtime add table public.poll_votes;
alter publication supabase_realtime add table public.poll_adjustments;
