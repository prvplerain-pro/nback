// Database tests: runs every migration in supabase/migrations against an
// in-process Postgres (PGlite) that imitates the Supabase roles and grants.
// Run with: npm test
import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations')
const HARDENING = '20261217120000_security_hardening.sql'

// What Supabase provides before any project migration runs (simplified).
const SUPABASE_BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;

  create schema auth;
  create table auth.users (
    id                 uuid primary key default gen_random_uuid(),
    email              text,
    raw_user_meta_data jsonb not null default '{}'::jsonb,
    created_at         timestamptz not null default now()
  );
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;

  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`

async function newDb({ before: stopAt } = {}) {
  const db = new PGlite()
  await db.exec(SUPABASE_BOOTSTRAP)
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) {
    if (stopAt && file >= stopAt) break
    await db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'))
  }
  return db
}

const ROLES = new Set(['anon', 'authenticated', 'service_role'])

/** Runs one statement as a Supabase API role (like a PostgREST request). */
async function as(db, role, userId, sql, params = []) {
  if (!ROLES.has(role)) throw new Error(`unknown role ${role}`)
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${role}`)
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId ?? ''])
    return tx.query(sql, params)
  })
}

let emailSeq = 0
async function createUser(db, { ref, keys, highScore, createdDaysAgo } = {}) {
  emailSeq += 1
  const meta = ref ? { ref } : {}
  const { rows } = await db.query(
    `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id`,
    [`user${emailSeq}@example.com`, JSON.stringify(meta)],
  )
  const id = rows[0].id
  if (keys !== undefined) await db.query(`update public.profiles set keys = $2 where id = $1`, [id, keys])
  if (highScore !== undefined) await db.query(`update public.profiles set high_score = $2 where id = $1`, [id, highScore])
  if (createdDaysAgo !== undefined) {
    await db.query(
      `update public.profiles set created_at = now() - make_interval(days => $2) where id = $1`,
      [id, createdDaysAgo],
    )
  }
  return id
}

async function profile(db, id) {
  const { rows } = await db.query(`select * from public.profiles where id = $1`, [id])
  return rows[0]
}

async function insertRun(db, userId, { nLevel = 2, isRecovery = false, secondsAgo = 120 } = {}) {
  const trials = JSON.stringify(Array.from({ length: nLevel + 20 }, () => ({ position: 0, letter: 'C' })))
  const { rows } = await db.query(
    `insert into public.game_runs (user_id, n_level, is_recovery, trials, started_at)
     values ($1, $2, $3, $4::jsonb, now() - make_interval(secs => $5)) returning id`,
    [userId, nLevel, isRecovery, trials, secondsAgo],
  )
  return rows[0].id
}

async function finish(db, userId, runId, score) {
  const { rows } = await as(
    db, 'service_role', null,
    `select public.finish_game_run($1, $2, $3, $3, $3, 10) as r`,
    [runId, userId, score],
  )
  return rows[0].r
}

/** Adds n sessions at the given minute of the game day `daysAgo` days before today. */
async function addSessions(db, userId, daysAgo, n, minuteOfDay = 12 * 60) {
  await db.query(
    `insert into public.game_sessions (user_id, n_level, score, trials, created_at)
     select $1, 2, 80, 22,
            public.game_day_start(public.game_day(now()) - $2::int) + make_interval(mins => $4)
       from generate_series(1, $3)`,
    [userId, daysAgo, n, minuteOfDay],
  )
}

async function dailyCheck(db) {
  const { rows } = await as(db, 'service_role', null, `select public.run_daily_check() as r`)
  return rows[0].r
}

const DENIED = /permission denied/

// ─────────────────────────────────────────────────────────────

test('before the fix: a user could grant themselves admin, premium and keys', async () => {
  const db = await newDb({ before: HARDENING })
  const uid = await createUser(db)
  await as(db, 'authenticated', uid,
    `update public.profiles set is_admin = true, subscription_status = 'active', keys = 3 where id = auth.uid()`)
  const p = await profile(db, uid)
  assert.equal(p.is_admin, true)
  assert.equal(p.subscription_status, 'active')

  const view = await as(db, 'anon', null, `select count(*)::int as n from public.referral_codes`)
  assert.equal(view.rows[0].n, 1, 'anon could list every user id + referral code')
})

describe('after the security hardening migration', () => {
  let db
  before(async () => {
    db = await newDb()
  })

  describe('privileges', () => {
    test('a user cannot change protected columns of their own profile', async () => {
      const uid = await createUser(db)
      for (const set of [
        'is_admin = true',
        'keys = 3',
        `subscription_status = 'active'`,
        `stripe_customer_id = 'cus_x'`,
        'high_score = 50',
        'recovery_forfeited = false',
        `email = 'spoof@example.com'`,
        `referred_by = '${uid}'`,
      ]) {
        await assert.rejects(
          as(db, 'authenticated', uid, `update public.profiles set ${set} where id = auth.uid()`),
          DENIED, set,
        )
      }
    })

    test('a user can change only their own name', async () => {
      const uid = await createUser(db)
      const other = await createUser(db)
      const own = await as(db, 'authenticated', uid,
        `update public.profiles set first_name = 'Jan', last_name = 'Novák' where id = auth.uid()`)
      assert.equal(own.affectedRows, 1)
      const foreign = await as(db, 'authenticated', uid,
        `update public.profiles set first_name = 'X' where id = $1`, [other])
      assert.equal(foreign.affectedRows, 0)
      assert.equal((await profile(db, other)).first_name, null)
    })

    test('users read only their own rows; anon reads nothing', async () => {
      const uid = await createUser(db)
      const { rows } = await as(db, 'authenticated', uid, `select id from public.profiles`)
      assert.deepEqual(rows.map((r) => r.id), [uid])
      await assert.rejects(as(db, 'anon', null, `select id from public.profiles`), DENIED)
      await assert.rejects(as(db, 'anon', null, `select * from public.referral_codes`), /does not exist/)
    })

    test('game sessions can no longer be forged by the client', async () => {
      const uid = await createUser(db)
      await assert.rejects(
        as(db, 'authenticated', uid,
          `insert into public.game_sessions (user_id, n_level, score, trials) values (auth.uid(), 9, 100, 29)`),
        DENIED,
      )
      await assert.rejects(as(db, 'authenticated', uid, `select * from public.game_runs`), DENIED)
      await assert.rejects(as(db, 'authenticated', uid, `select * from public.stripe_events`), DENIED)
    })

    test('privileged functions are callable only by the service role', async () => {
      const uid = await createUser(db)
      const calls = [
        `select public.finish_game_run(gen_random_uuid(), auth.uid(), 100, 100, 100, 1)`,
        `select public.run_daily_check()`,
        `select public.apply_referral_bonus(auth.uid())`,
        `select public.activate_subscription(auth.uid(), null, null, true)`,
        `select public.admin_adjust_keys(auth.uid(), 1, true)`,
        `select public.apply_key_grant(auth.uid(), 3)`,
      ]
      for (const sql of calls) {
        await assert.rejects(as(db, 'authenticated', uid, sql), DENIED, sql)
        await assert.rejects(as(db, 'anon', null, sql), DENIED, sql)
      }
    })

    test('an admin can read all profiles but not edit them directly', async () => {
      const admin = await createUser(db)
      const other = await createUser(db)
      await db.query(`update public.profiles set is_admin = true where id = $1`, [admin])
      const { rows } = await as(db, 'authenticated', admin, `select count(*)::int as n from public.profiles`)
      assert.ok(rows[0].n >= 2)
      const upd = await as(db, 'authenticated', admin,
        `update public.profiles set first_name = 'X' where id = $1`, [other])
      assert.equal(upd.affectedRows, 0)
    })
  })

  describe('sign-up trigger', () => {
    test('a valid referral code from user metadata sets referred_by', async () => {
      const referrer = await createUser(db)
      const code = (await profile(db, referrer)).referral_code
      const invited = await createUser(db, { ref: code.toLowerCase() })
      assert.equal((await profile(db, invited)).referred_by, referrer)
    })

    test('an unknown or malformed code is ignored', async () => {
      const a = await createUser(db, { ref: 'NOPE0000' })
      const b = await createUser(db, { ref: `x'; drop table public.profiles; --` })
      assert.equal((await profile(db, a)).referred_by, null)
      assert.equal((await profile(db, b)).referred_by, null)
    })
  })

  describe('finish_game_run', () => {
    test('rejects a run finished faster than the game allows', async () => {
      const uid = await createUser(db)
      const run = await insertRun(db, uid, { nLevel: 2, secondsAgo: 30 })
      assert.equal((await finish(db, uid, run, 100)).error, 'too_fast')
      assert.equal((await profile(db, uid)).sessions_today, 0)
    })

    test('records a session once, keeps the streak within a day', async () => {
      const uid = await createUser(db, { highScore: 1 })
      const r1 = await finish(db, uid, await insertRun(db, uid, { nLevel: 3 }), 85)
      assert.equal(r1.sessionsToday, 1)
      assert.equal(r1.streakDays, 1)
      assert.equal(r1.highScore, 3)

      const run2 = await insertRun(db, uid)
      const r2 = await finish(db, uid, run2, 70)
      assert.equal(r2.sessionsToday, 2)
      assert.equal(r2.streakDays, 1, 'second session of the day must not reset the streak')
      assert.equal((await finish(db, uid, run2, 70)).error, 'run_already_finished')

      const { rows } = await db.query(
        `select count(*)::int as n from public.game_sessions where user_id = $1`, [uid])
      assert.equal(rows[0].n, 2)
    })

    test('continues the streak from yesterday', async () => {
      const uid = await createUser(db)
      await db.query(
        `update public.profiles set streak_days = 4, sessions_today = 9,
                last_session_date = public.game_day(now()) - 1 where id = $1`, [uid])
      const r = await finish(db, uid, await insertRun(db, uid), 80)
      assert.equal(r.streakDays, 5)
      assert.equal(r.sessionsToday, 1)
    })

    test('normal play cannot bank recovery progress', async () => {
      const uid = await createUser(db, { highScore: 2 })
      for (let i = 0; i < 3; i++) await finish(db, uid, await insertRun(db, uid, { nLevel: 2 }), 95)
      assert.equal((await profile(db, uid)).consecutive_high_scores, 0)
    })

    test('three passed recovery runs give a key back', async () => {
      const uid = await createUser(db, { keys: 0, highScore: 2 })
      let r
      for (let i = 0; i < 3; i++) {
        r = await finish(db, uid, await insertRun(db, uid, { nLevel: 2, isRecovery: true }), 92)
      }
      assert.equal(r.keys, 1)
      assert.equal(r.consecutive, 0)
      assert.equal(r.highScore, 2, 'high score is frozen while locked')
    })

    test('a failed recovery run locks recovery for good', async () => {
      const uid = await createUser(db, { keys: 0, highScore: 2 })
      const r = await finish(db, uid, await insertRun(db, uid, { nLevel: 2, isRecovery: true }), 60)
      assert.equal(r.recoveryForfeited, true)
      const again = await finish(db, uid, await insertRun(db, uid, { nLevel: 2, isRecovery: true }), 100)
      assert.equal(again.error, 'locked')
    })

    test('expired runs and runs of other users are rejected', async () => {
      const uid = await createUser(db)
      const other = await createUser(db)
      const old = await insertRun(db, uid, { secondsAgo: 2 * 3600 })
      assert.equal((await finish(db, uid, old, 90)).error, 'run_expired')
      const foreign = await insertRun(db, other)
      assert.equal((await finish(db, uid, foreign, 90)).error, 'run_not_found')
      assert.equal((await finish(db, uid, await insertRun(db, uid), 150)).error, 'invalid_score')
    })
  })

  describe('run_daily_check', () => {
    async function checkedUser(opts = {}) {
      const uid = await createUser(db, { createdDaysAgo: 10, ...opts })
      await db.query(
        `update public.profiles set last_checked_date = public.game_day(now()) - 2, streak_days = 3 where id = $1`,
        [uid])
      return uid
    }

    test('14 sessions yesterday keep the key, 13 cost one', async () => {
      const ok = await checkedUser()
      const short = await checkedUser()
      await addSessions(db, ok, 1, 14)
      await addSessions(db, short, 1, 13)
      await dailyCheck(db)
      assert.equal((await profile(db, ok)).keys, 3)
      assert.equal((await profile(db, ok)).streak_days, 3)
      assert.equal((await profile(db, short)).keys, 2)
      assert.equal((await profile(db, short)).streak_days, 0)
    })

    test('is idempotent', async () => {
      const uid = await checkedUser()
      await dailyCheck(db)
      await dailyCheck(db)
      await dailyCheck(db)
      assert.equal((await profile(db, uid)).keys, 2)
    })

    test('sessions played after midnight do not hide yesterday', async () => {
      const uid = await checkedUser()
      await addSessions(db, uid, 1, 14)
      await addSessions(db, uid, 0, 2)
      await db.query(
        `update public.profiles set sessions_today = 2, last_session_date = public.game_day(now()) where id = $1`,
        [uid])
      await dailyCheck(db)
      const p = await profile(db, uid)
      assert.equal(p.keys, 3)
      assert.equal(p.sessions_today, 2, "today's progress is kept")
    })

    test('counts Czech calendar days (late evening and just after midnight)', async () => {
      const uid = await checkedUser()
      await addSessions(db, uid, 1, 13)                 // yesterday noon
      await addSessions(db, uid, 1, 1, 23 * 60 + 50)    // yesterday 23:50 Prague
      await addSessions(db, uid, 0, 5, 10)              // today 00:10 Prague
      await dailyCheck(db)
      assert.equal((await profile(db, uid)).keys, 3)

      const short = await checkedUser()
      await addSessions(db, short, 1, 13)
      await addSessions(db, short, 0, 1, 10)            // 00:10 today does not count for yesterday
      await dailyCheck(db)
      assert.equal((await profile(db, short)).keys, 2)
    })

    test('catches up missed days and resets recovery progress at zero keys', async () => {
      const uid = await createUser(db, { createdDaysAgo: 10 })
      await db.query(
        `update public.profiles set last_checked_date = public.game_day(now()) - 5,
                consecutive_high_scores = 2 where id = $1`, [uid])
      await dailyCheck(db)
      const p = await profile(db, uid)
      assert.equal(p.keys, 0)
      assert.equal(p.consecutive_high_scores, 0)
    })

    test('does not touch locked users or users who signed up today', async () => {
      const locked = await checkedUser({ keys: 0 })
      const fresh = await createUser(db)
      await dailyCheck(db)
      assert.equal((await profile(db, locked)).keys, 0)
      assert.equal((await profile(db, fresh)).keys, 3)
    })

    test('resets the display counter of users who have not played today', async () => {
      const uid = await checkedUser()
      await db.query(
        `update public.profiles set sessions_today = 9, last_session_date = public.game_day(now()) - 1 where id = $1`,
        [uid])
      await dailyCheck(db)
      assert.equal((await profile(db, uid)).sessions_today, 0)
    })
  })

  describe('subscriptions, referrals and admin grants', () => {
    async function activate(userId, paid = true) {
      const { rows } = await as(db, 'service_role', null,
        `select public.activate_subscription($1, $2, $3, $4) as r`,
        [userId, `cus_${userId.slice(0, 8)}`, `sub_${userId.slice(0, 8)}`, paid])
      return rows[0].r
    }

    test('a paid checkout activates, refills keys and pays the referrer once', async () => {
      const referrer = await createUser(db, { keys: 0 })
      await db.query(
        `update public.profiles set recovery_forfeited = true, consecutive_high_scores = 2 where id = $1`,
        [referrer])
      const code = (await profile(db, referrer)).referral_code
      const invited = await createUser(db, { ref: code, keys: 1 })

      const r = await activate(invited)
      assert.equal(r.referralApplied, true)
      const p = await profile(db, invited)
      assert.equal(p.subscription_status, 'active')
      assert.equal(p.keys, 3)
      assert.equal(p.referral_bonus_given, true)
      const ref = await profile(db, referrer)
      assert.equal(ref.keys, 1)
      assert.equal(ref.recovery_forfeited, false)
      assert.equal(ref.consecutive_high_scores, 0)

      assert.equal((await activate(invited)).referralApplied, false, 'no second bonus')
      assert.equal((await profile(db, referrer)).keys, 1)
    })

    test('an unpaid checkout only stores the Stripe ids', async () => {
      const uid = await createUser(db, { keys: 1 })
      await activate(uid, false)
      const p = await profile(db, uid)
      assert.equal(p.subscription_status, 'inactive')
      assert.equal(p.keys, 1)
      assert.match(p.stripe_subscription_id, /^sub_/)
    })

    test('admin key changes are clamped and atomic', async () => {
      const uid = await createUser(db, { keys: 1 })
      const call = (delta, reset) => as(db, 'service_role', null,
        `select public.admin_adjust_keys($1, $2, $3) as k`, [uid, delta, reset])
      assert.equal((await call(-1, false)).rows[0].k, 0)
      assert.equal((await call(-1, false)).rows[0].k, 0)
      assert.equal((await call(5, false)).rows[0].k, 3)
      assert.equal((await call(0, true)).rows[0].k, 3)
      const missing = await as(db, 'service_role', null,
        `select public.admin_adjust_keys(gen_random_uuid(), 1, false) as k`)
      assert.equal(missing.rows[0].k, null)
    })
  })

  test('deleting an account removes its data and keeps referred users', async () => {
    const referrer = await createUser(db)
    const code = (await profile(db, referrer)).referral_code
    const invited = await createUser(db, { ref: code })
    await finish(db, referrer, await insertRun(db, referrer), 80)

    await db.query(`delete from auth.users where id = $1`, [referrer])

    assert.equal(await profile(db, referrer), undefined)
    assert.equal((await profile(db, invited)).referred_by, null)
    const { rows } = await db.query(
      `select (select count(*) from public.game_sessions where user_id = $1)::int as s,
              (select count(*) from public.game_runs where user_id = $1)::int as r`, [referrer])
    assert.deepEqual(rows[0], { s: 0, r: 0 })
  })
})

describe('applying the migration to an existing database', () => {
  const hardeningSql = () => readFileSync(join(MIGRATIONS, HARDENING), 'utf8')

  test('can be run again without errors or changes in behaviour', async () => {
    const db = await newDb()
    const uid = await createUser(db)
    await db.exec(hardeningSql())
    await assert.rejects(
      as(db, 'authenticated', uid, `update public.profiles set is_admin = true where id = auth.uid()`),
      DENIED,
    )
    const { rows } = await db.query(
      `select count(*)::int as n from pg_constraint where conname = 'game_sessions_score_range'`,
    )
    assert.equal(rows[0].n, 1)
  })

  test('removes the old read-everything policy and orphaned referrals', async () => {
    const db = await newDb({ before: HARDENING })
    await db.exec(`create policy "Anyone can read referral codes" on public.profiles for select using (true)`)
    await db.exec(`alter table public.profiles drop constraint profiles_referred_by_fkey`)
    const a = await createUser(db)
    const b = await createUser(db)
    await db.query(`update public.profiles set referred_by = gen_random_uuid() where id = $1`, [b])

    await db.exec(hardeningSql())

    const visible = await as(db, 'authenticated', a, `select id from public.profiles`)
    assert.deepEqual(visible.rows.map((r) => r.id), [a])
    assert.equal((await profile(db, b)).referred_by, null)
  })

  test('aborts and changes nothing if a table would stay readable by everyone', async () => {
    const db = await newDb({ before: HARDENING })
    await db.exec(`create policy "Public profiles" on public.profiles for select using (true)`)

    await assert.rejects(db.exec(hardeningSql()), /self-check failed: policy "Public profiles" on profiles/)

    const { rows } = await db.query(`select to_regclass('public.game_runs') as t`)
    assert.equal(rows[0].t, null, 'the whole migration was rolled back')
  })
})
