-- ============================================================
-- Security hardening (2026-12-17)
--
--  1. Users may update only their own first/last name. Keys, admin flag,
--     subscription and Stripe ids are written by the server (service role).
--  2. Game results are recorded server-side: game_runs + finish_game_run().
--  3. Idempotent daily check: run_daily_check() (called by the Vercel cron).
--  4. Referral resolved at sign-up (trigger); bonus granted atomically.
--  5. Stripe webhook idempotency table.
--
-- Deploy together with the matching application code: the old code can no
-- longer save games once this migration is applied.
--
-- Safe to re-run. Ends with a self-check that aborts the whole migration
-- (nothing is changed) if the tables would still be exposed.
-- ============================================================


-- ── 1. Privileges and policies ─────────────────────────────

-- profiles: anon gets nothing; authenticated reads via RLS and may change names only.
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (first_name, last_name) on table public.profiles to authenticated;

-- Admin edits go through /api/admin/keys (service role); admins keep read access.
drop policy if exists "Admins update all profiles" on public.profiles;

-- Early versions of the initial schema created this policy with using (true)
-- (every row readable); it may still exist in databases set up from them.
drop policy if exists "Anyone can read referral codes" on public.profiles;

-- game_sessions: users read their own history, only the server writes.
drop policy if exists "Users insert own sessions" on public.game_sessions;
revoke all on table public.game_sessions from anon, authenticated;
grant select on table public.game_sessions to authenticated;

-- This view ran with its owner's rights (bypassing RLS) and listed every
-- user id + referral code to anyone holding the public anon key.
drop view if exists public.referral_codes;

-- Deleting a referrer's account must not be blocked by referred users.
do $$
declare
  c record;
begin
  for c in
    select con.conname
      from pg_constraint con
      join pg_attribute att
        on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.conrelid = 'public.profiles'::regclass
       and con.contype = 'f'
       and att.attname = 'referred_by'
  loop
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;
end $$;

-- References to profiles that no longer exist would block the new constraint.
update public.profiles p
   set referred_by = null
 where p.referred_by is not null
   and not exists (select 1 from public.profiles r where r.id = p.referred_by);

alter table public.profiles
  add constraint profiles_referred_by_fkey
  foreign key (referred_by) references public.profiles (id) on delete set null;

-- New rows must hold sane scores (existing rows are not re-validated).
alter table public.game_sessions
  drop constraint if exists game_sessions_score_range;
alter table public.game_sessions
  add constraint game_sessions_score_range
  check (score between 0 and 100
     and (position_score is null or position_score between 0 and 100)
     and (audio_score is null or audio_score between 0 and 100)) not valid;

create index if not exists game_sessions_user_created_idx
  on public.game_sessions (user_id, created_at desc);


-- ── 2. What a "day" is ─────────────────────────────────────

-- Single definition of the game day: a calendar day in Czech time, matching the
-- "do půlnoci zbývá" countdown in the app. Keep GAME_TIME_ZONE in lib/game.ts in sync.
create or replace function public.game_day(ts timestamptz)
returns date
language sql
immutable
set search_path = ''
as $$ select (ts at time zone 'Europe/Prague')::date $$;

-- First instant of a game day (23 or 25 hours long on DST change days).
create or replace function public.game_day_start(d date)
returns timestamptz
language sql
immutable
set search_path = ''
as $$ select d::timestamp at time zone 'Europe/Prague' $$;

-- Last game day the daily check has settled for this user.
alter table public.profiles
  add column if not exists last_checked_date date;

-- Existing users: the old cron has already settled yesterday.
update public.profiles
   set last_checked_date = public.game_day(now()) - 1
 where last_checked_date is null;

comment on column public.profiles.referral_bonus_given is
  'Set on the REFERRED user once their paid checkout granted the referrer +1 key.';


-- ── 3. New tables (service role only) ──────────────────────

create table if not exists public.game_runs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  n_level     int  not null check (n_level between 1 and 20),
  is_recovery boolean not null default false,
  trials      jsonb not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists game_runs_open_idx
  on public.game_runs (user_id) where finished_at is null;

alter table public.game_runs enable row level security;
revoke all on table public.game_runs from anon, authenticated;

create table if not exists public.stripe_events (
  id          text primary key,
  type        text not null,
  received_at timestamptz not null default now()
);

alter table public.stripe_events enable row level security;
revoke all on table public.stripe_events from anon, authenticated;


-- ── 4. Sign-up trigger: fixed search_path + referral from metadata ──

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref      text := upper(trim(coalesce(new.raw_user_meta_data ->> 'ref', '')));
  v_referrer uuid;
begin
  if v_ref ~ '^[A-Z0-9]{4,16}$' then
    select p.id into v_referrer
      from public.profiles p
     where p.referral_code = v_ref;
  end if;

  insert into public.profiles (id, email, referral_code, referred_by)
  values (
    new.id,
    new.email,
    upper(substring(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
    v_referrer
  );
  return new;
end;
$$;


-- ── 5. Key grants (subscription, referral, admin) ──────────

-- Sets keys to p_keys (clamped 0–3) with the rules every grant must follow.
create or replace function public.apply_key_grant(p_user_id uuid, p_keys int)
returns int
language plpgsql
set search_path = ''
as $$
declare
  v_old       int;
  v_new       int  := least(3, greatest(0, p_keys));
  v_yesterday date := public.game_day(now()) - 1;
begin
  select keys into v_old
    from public.profiles
   where id = p_user_id
     for update;
  if not found then
    return null;
  end if;

  update public.profiles
     set keys = v_new,
         recovery_forfeited = case when v_new > 0 then false else recovery_forfeited end,
         consecutive_high_scores = 0,
         -- days before a grant must not cost the newly granted keys
         last_checked_date = case
           when v_new > v_old then greatest(coalesce(last_checked_date, v_yesterday), v_yesterday)
           else last_checked_date
         end
   where id = p_user_id;

  return v_new;
end;
$$;

create or replace function public.admin_adjust_keys(p_user_id uuid, p_delta int, p_reset boolean)
returns int
language plpgsql
set search_path = ''
as $$
declare
  v_old int;
begin
  select keys into v_old
    from public.profiles
   where id = p_user_id
     for update;
  if not found then
    return null;
  end if;

  return public.apply_key_grant(
    p_user_id,
    case when p_reset then 3 else v_old + coalesce(p_delta, 0) end
  );
end;
$$;

-- +1 key for the referrer, once per referred user (on their first paid checkout).
create or replace function public.apply_referral_bonus(p_user_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_referrer uuid;
  v_keys     int;
begin
  update public.profiles
     set referral_bonus_given = true
   where id = p_user_id
     and referred_by is not null
     and referred_by <> p_user_id
     and referral_bonus_given = false
  returning referred_by into v_referrer;

  if v_referrer is null then
    return false;
  end if;

  select keys into v_keys
    from public.profiles
   where id = v_referrer
     for update;
  if not found then
    return false;
  end if;

  perform public.apply_key_grant(v_referrer, v_keys + 1);
  return true;
end;
$$;

-- checkout.session.completed: store Stripe ids; when paid activate + refill keys.
create or replace function public.activate_subscription(
  p_user_id         uuid,
  p_customer_id     text,
  p_subscription_id text,
  p_paid            boolean
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_referral boolean := false;
begin
  update public.profiles
     set stripe_customer_id     = coalesce(p_customer_id, stripe_customer_id),
         stripe_subscription_id = coalesce(p_subscription_id, stripe_subscription_id),
         subscription_status    = case when p_paid then 'active' else subscription_status end
   where id = p_user_id;
  if not found then
    return jsonb_build_object('error', 'profile_not_found');
  end if;

  if p_paid then
    perform public.apply_key_grant(p_user_id, 3);
    v_referral := public.apply_referral_bonus(p_user_id);
  end if;

  return jsonb_build_object('activated', p_paid, 'referralApplied', v_referral);
end;
$$;


-- ── 6. Recording a finished game ───────────────────────────
-- The server computes the score from the player's responses; this function
-- applies the game rules atomically (row locks, single transaction).

create or replace function public.finish_game_run(
  p_run_id         uuid,
  p_user_id        uuid,
  p_score          int,
  p_position_score int,
  p_audio_score    int,
  p_played_at_hour int
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  c_daily_goal   constant int      := 14;   -- DAILY_SESSION_GOAL in lib/game.ts
  c_pass_score   constant int      := 90;   -- LEVEL_UP_THRESHOLD
  c_streak_need  constant int      := 3;    -- RECOVERY_STREAK
  c_trial_secs   constant numeric  := 3.5;  -- TRIAL_MS / 1000
  c_min_ratio    constant numeric  := 0.9;  -- tolerance for timers
  c_max_age      constant interval := interval '1 hour';

  v_run        public.game_runs%rowtype;
  v_profile    public.profiles%rowtype;
  v_now        timestamptz := now();
  v_today      date := public.game_day(now());
  v_trials     int;
  v_elapsed    numeric;
  v_hour       int := case when p_played_at_hour between 0 and 23 then p_played_at_hour end;
  v_recovery   boolean;
  v_passed     boolean := false;
  v_keys       int;
  v_consec     int;
  v_forfeited  boolean;
  v_high       int;
  v_sessions   int;
  v_streak     int;
  v_checked    date;
begin
  if p_score not between 0 and 100
     or p_position_score not between 0 and 100
     or p_audio_score not between 0 and 100 then
    return jsonb_build_object('error', 'invalid_score');
  end if;

  select * into v_run
    from public.game_runs
   where id = p_run_id and user_id = p_user_id
     for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;
  if v_run.finished_at is not null then
    return jsonb_build_object('error', 'run_already_finished');
  end if;

  v_trials  := jsonb_array_length(v_run.trials);
  v_elapsed := extract(epoch from (v_now - v_run.started_at));
  if v_elapsed > extract(epoch from c_max_age) then
    return jsonb_build_object('error', 'run_expired');
  end if;
  if v_elapsed < v_trials * c_trial_secs * c_min_ratio then
    return jsonb_build_object('error', 'too_fast');
  end if;

  select * into v_profile
    from public.profiles
   where id = p_user_id
     for update;
  if not found then
    return jsonb_build_object('error', 'profile_not_found');
  end if;

  if v_profile.keys = 0 and v_profile.recovery_forfeited then
    return jsonb_build_object('error', 'locked');
  end if;

  v_keys      := v_profile.keys;
  v_consec    := v_profile.consecutive_high_scores;
  v_forfeited := v_profile.recovery_forfeited;
  v_high      := v_profile.high_score;
  v_checked   := v_profile.last_checked_date;
  v_recovery  := v_run.is_recovery and v_profile.keys = 0;

  if v_recovery then
    -- Recovery runs are always played at N = high_score (decided at start).
    v_passed := p_score >= c_pass_score;
    if v_passed then
      v_consec := v_consec + 1;
      if v_consec >= c_streak_need then
        v_keys    := 1;
        v_consec  := 0;
        v_checked := greatest(coalesce(v_checked, v_today - 1), v_today - 1);
      end if;
    else
      v_consec    := 0;
      v_forfeited := true;
    end if;
  elsif v_profile.keys > 0 then
    -- Highest N ever completed (regardless of score); no recovery progress
    -- can be banked during normal play.
    v_high      := greatest(v_high, v_run.n_level);
    v_consec    := 0;
    v_forfeited := false;
  end if;
  -- (keys = 0 and not a recovery run: the session is recorded, nothing else changes)

  v_sessions := case
    when v_profile.last_session_date = v_today then v_profile.sessions_today + 1
    else 1
  end;

  v_streak := case
    when v_profile.last_session_date = v_today     then greatest(v_profile.streak_days, 1)
    when v_profile.last_session_date = v_today - 1 then v_profile.streak_days + 1
    else 1
  end;

  update public.profiles
     set keys                    = v_keys,
         consecutive_high_scores = v_consec,
         recovery_forfeited      = v_forfeited,
         high_score              = v_high,
         last_checked_date       = v_checked,
         last_played_at          = v_now,
         streak_days             = v_streak,
         sessions_today          = v_sessions,
         last_session_date       = v_today
   where id = p_user_id;

  insert into public.game_sessions (
    user_id, n_level, score, trials,
    position_score, audio_score, duration_seconds, played_at_hour
  ) values (
    p_user_id, v_run.n_level, p_score, v_trials,
    p_position_score, p_audio_score, round(v_elapsed)::int, v_hour
  );

  update public.game_runs
     set finished_at = v_now
   where id = p_run_id;

  return jsonb_build_object(
    'nLevel',            v_run.n_level,
    'score',             p_score,
    'keys',              v_keys,
    'highScore',         v_high,
    'consecutive',       v_consec,
    'recoveryForfeited', v_forfeited,
    'recovery',          v_recovery,
    'passed',            v_passed,
    'streakDays',        v_streak,
    'sessionsToday',     v_sessions,
    'dailyGoalReached',  v_sessions >= c_daily_goal
  );
end;
$$;


-- ── 7. Daily check (idempotent, safe to run any time) ──────
-- For every user, each settled-but-unchecked day with fewer than 14 sessions
-- costs one key. Running it twice, late, or after an outage gives the same result.

create or replace function public.run_daily_check()
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  c_daily_goal constant int := 14;   -- DAILY_SESSION_GOAL in lib/game.ts

  v_today     date := public.game_day(now());
  v_yesterday date := public.game_day(now()) - 1;
  v_profile   record;
  v_day       date;
  v_keys      int;
  v_streak    int;
  v_consec    int;
  v_count     int;
  v_checked   int := 0;
  v_deducted  int := 0;
begin
  for v_profile in
    select p.id, p.keys, p.streak_days, p.consecutive_high_scores,
           p.last_checked_date, p.created_at
      from public.profiles p
     where p.last_checked_date is null or p.last_checked_date < v_yesterday
     order by p.id
       for update
  loop
    v_keys   := v_profile.keys;
    v_streak := v_profile.streak_days;
    v_consec := v_profile.consecutive_high_scores;
    v_day    := greatest(
                  coalesce(v_profile.last_checked_date + 1, v_yesterday),
                  public.game_day(v_profile.created_at)
                );

    while v_day <= v_yesterday and v_keys > 0 loop
      select count(*) into v_count
        from public.game_sessions s
       where s.user_id = v_profile.id
         and s.created_at >= public.game_day_start(v_day)
         and s.created_at <  public.game_day_start(v_day + 1);

      if v_count < c_daily_goal then
        v_keys     := v_keys - 1;
        v_streak   := 0;
        v_deducted := v_deducted + 1;
        if v_keys = 0 then
          v_consec := 0;
        end if;
      end if;

      v_day := v_day + 1;
    end loop;

    update public.profiles
       set keys                    = v_keys,
           streak_days             = v_streak,
           consecutive_high_scores = v_consec,
           last_checked_date       = v_yesterday
     where id = v_profile.id;

    v_checked := v_checked + 1;
  end loop;

  -- Display counter of users who have not played yet today.
  update public.profiles
     set sessions_today = 0
   where sessions_today <> 0
     and (last_session_date is null or last_session_date < v_today);

  -- Finished and abandoned runs are not needed after a week.
  delete from public.game_runs
   where started_at < now() - interval '7 days';

  return jsonb_build_object(
    'checkedUsers', v_checked,
    'keysDeducted', v_deducted,
    'settledThrough', v_yesterday
  );
end;
$$;


-- ── 8. Only the service role may call the privileged functions ──

revoke execute on function public.apply_key_grant(uuid, int)                      from public, anon, authenticated;
revoke execute on function public.admin_adjust_keys(uuid, int, boolean)           from public, anon, authenticated;
revoke execute on function public.apply_referral_bonus(uuid)                      from public, anon, authenticated;
revoke execute on function public.activate_subscription(uuid, text, text, boolean) from public, anon, authenticated;
revoke execute on function public.finish_game_run(uuid, uuid, int, int, int, int) from public, anon, authenticated;
revoke execute on function public.run_daily_check()                               from public, anon, authenticated;

grant execute on function public.apply_key_grant(uuid, int)                      to service_role;
grant execute on function public.admin_adjust_keys(uuid, int, boolean)           to service_role;
grant execute on function public.apply_referral_bonus(uuid)                      to service_role;
grant execute on function public.activate_subscription(uuid, text, text, boolean) to service_role;
grant execute on function public.finish_game_run(uuid, uuid, int, int, int, int) to service_role;
grant execute on function public.run_daily_check()                               to service_role;


-- ── 9. Self-check ──────────────────────────────────────────
-- Raises (and so rolls back everything above) if the API roles could still
-- read or change what they must not, e.g. because of a policy or grant that
-- was added by hand and is not in the migrations.

do $$
declare
  v_problems text[] := '{}';
  v_role     text;
  v_fn       text;
  v_table    text;
  v_policy   record;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    if has_table_privilege(v_role, 'public.profiles', 'INSERT, DELETE, TRUNCATE')
       or has_column_privilege(v_role, 'public.profiles', 'is_admin', 'UPDATE')
       or has_column_privilege(v_role, 'public.profiles', 'keys', 'UPDATE')
       or has_column_privilege(v_role, 'public.profiles', 'subscription_status', 'UPDATE')
       or has_column_privilege(v_role, 'public.profiles', 'stripe_customer_id', 'UPDATE')
       or has_column_privilege(v_role, 'public.profiles', 'referred_by', 'UPDATE') then
      v_problems := v_problems || format('%s can change protected profile data', v_role);
    end if;

    if has_table_privilege(v_role, 'public.game_sessions', 'INSERT, UPDATE, DELETE, TRUNCATE') then
      v_problems := v_problems || format('%s can write game_sessions', v_role);
    end if;

    foreach v_table in array array['public.game_runs', 'public.stripe_events'] loop
      if has_table_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') then
        v_problems := v_problems || format('%s can access %s', v_role, v_table);
      end if;
    end loop;

    foreach v_fn in array array[
      'public.apply_key_grant(uuid, integer)',
      'public.admin_adjust_keys(uuid, integer, boolean)',
      'public.apply_referral_bonus(uuid)',
      'public.activate_subscription(uuid, text, text, boolean)',
      'public.finish_game_run(uuid, uuid, integer, integer, integer, integer)',
      'public.run_daily_check()'
    ] loop
      if has_function_privilege(v_role, v_fn, 'EXECUTE') then
        v_problems := v_problems || format('%s can call %s', v_role, v_fn);
      end if;
    end loop;
  end loop;

  if has_table_privilege('anon', 'public.profiles', 'SELECT') then
    v_problems := v_problems || 'anon can read profiles'::text;
  end if;

  if to_regclass('public.referral_codes') is not null then
    v_problems := v_problems || 'view public.referral_codes still exists'::text;
  end if;

  for v_policy in
    select tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('profiles', 'game_sessions')
       and cmd in ('SELECT', 'ALL')
       and qual = 'true'
  loop
    v_problems := v_problems || format('policy "%s" on %s lets everyone read every row',
                                       v_policy.policyname, v_policy.tablename);
  end loop;

  if exists (
    select 1 from pg_class c
     where c.oid in ('public.profiles'::regclass, 'public.game_sessions'::regclass,
                     'public.game_runs'::regclass, 'public.stripe_events'::regclass)
       and not c.relrowsecurity
  ) then
    v_problems := v_problems || 'row level security is off on a protected table'::text;
  end if;

  if cardinality(v_problems) > 0 then
    raise exception 'security hardening self-check failed: %', array_to_string(v_problems, '; ')
      using hint = 'Nothing was changed. Remove the extra grant or policy, then run the migration again.';
  end if;
end $$;

notify pgrst, 'reload schema';
