# lock-iN (dual n-back)

Denní trénink dual n-back. Next.js 16 (App Router) + Supabase (Auth, Postgres) + Stripe, nasazení na Vercel.

## Lokální vývoj

```bash
npm install
cp .env.example .env.local   # nebo vyplň proměnné níže ručně
npm run dev
```

| Proměnná | K čemu | Kde je potřeba |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | URL projektu Supabase | všude |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | veřejný (anon) klíč | všude |
| `SUPABASE_SERVICE_ROLE_KEY` | **tajný** klíč, obchází RLS — jen server (`lib/supabase/admin.ts`) | server |
| `NEXT_PUBLIC_APP_URL` | veřejná adresa aplikace, např. `https://lock-in.cz` (v produkci povinná) | server |
| `CRON_SECRET` | tajný řetězec pro `/api/cron/daily-check`; bez něj cron odmítne běžet | server |
| `STRIPE_SECRET_KEY` | tajný klíč Stripe | server |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` z nastavení webhooku | server |
| `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_ANNUAL` | ID cen předplatného | server |

`STRIPE_PRICE_RESET` kód nepoužívá — můžeš ji smazat.

## Kontroly

```bash
npm test          # logika hry + migrace v Postgresu (PGlite, nic externího)
npm run lint
npm run typecheck
```

Databázové testy (`tests/db.test.mjs`) pustí všechny migrace v PGlite s emulací rolí Supabase
(`anon`, `authenticated`, `service_role`) a ověřují oprávnění i herní pravidla.

## Databáze

Migrace jsou v `supabase/migrations/` a aplikují se **v pořadí podle názvu**.

Starší migrace se v produkci spouštěly ručně v SQL editoru, takže o nich Supabase CLI neví
a `supabase db push` by je zkusil spustit znovu. Na existující databázi proto spouštěj jen
nové soubory v SQL editoru (nebo starší nejdřív označ jako aplikované:
`supabase migration repair --status applied <verze>`).

Bezpečnostní model po migraci `20261217120000_security_hardening.sql`:

- Uživatel smí v `profiles` měnit **jen** `first_name` a `last_name`. Klíče, `is_admin`,
  předplatné a Stripe ID zapisuje jen server (service role).
- `game_sessions` jen čte; výsledky zapisuje server přes `finish_game_run()`.
- Hra: `POST /api/game/start` vygeneruje pokusy a uloží běh (`game_runs`), `POST /api/game/finish`
  přijme jen odpovědi hráče, skóre spočítá server a SQL funkce atomicky uplatní pravidla
  (včetně minimální délky hry).
- Denní kontrola (`run_daily_check()`) je idempotentní: každý den vyhodnotí jednou, i když cron
  poběží vícekrát, pozdě nebo po výpadku.
- Herní den = kalendářní den v čase **Europe/Prague** (`game_day()` v SQL, `gameDay()` v `lib/game.ts`).

## Nasazení této verze (pořadí je důležité)

Migrace `20261217120000_security_hardening.sql` jde spustit opakovaně a na konci se sama
zkontroluje. Kdyby po ní zůstal některý přístup otevřený (třeba ručně přidaná politika),
skončí chybou `security hardening self-check failed: …` a **nezmění nic**.

Stará verze aplikace po migraci neuloží hru, nová bez migrace hru nespustí. Nejšetrnější pořadí:

1. **Záloha** (SQL editor). Schéma `backup` není vystavené přes API:
   ```sql
   create schema if not exists backup;
   create table backup.profiles_20261217 as table public.profiles;
   create table backup.game_sessions_20261217 as table public.game_sessions;
   ```
2. **Mergnout PR** a počkat, až Vercel dokončí produkční nasazení.
3. **Hned potom** v SQL editoru spustit celý soubor migrace (SQL editor ho provede jako jednu
   transakci). Mezi kroky 2 a 3 nejde začít novou hru („Sezení se nepodařilo spustit“),
   nic se ale neztratí a Stripe případné události zopakuje.
4. Zkontrolovat, že ve Vercelu je nastavený `CRON_SECRET` a `NEXT_PUBLIC_APP_URL`.
5. Spustit kontrolní dotazy níže. Zálohu po pár dnech smaž: `drop schema backup cascade;`

## Nastavení mimo kód

**Supabase → Authentication**

- Minimální délka hesla 8 znaků (Policies / Password).
- Zapnout *Leaked password protection*.
- Zapnout *Secure password change* a *Secure email change*.
- Zvážit potvrzení e-mailu při registraci (aplikace ho zvládá) a CAPTCHA (Turnstile/hCaptcha).
- Site URL a Redirect URLs nastavit na produkční doménu.

**Stripe → Developers → Webhooks**: endpoint `https://<doména>/api/webhooks/stripe`, události
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`customer.subscription.updated`, `customer.subscription.deleted`.

**Vercel**: cron je ve `vercel.json` (01:05 UTC, tj. po půlnoci českého času). Vercel posílá
`Authorization: Bearer $CRON_SECRET` sám. Ruční spuštění:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://<doména>/api/cron/daily-check
```

**Rate limiting**: herní endpointy jsou omezené návrhem (jedna otevřená hra, minimální délka).
Pro `/api/referral/validate` a `/api/stripe/*` doporučuju pravidlo ve Vercel Firewall (WAF),
např. 30 požadavků za minutu na IP. Přihlášení a registraci limituje Supabase Auth.

## Kontrolní dotazy (dřívější zneužití)

Před opravou si mohl kdokoli přihlášený nastavit admina, předplatné nebo klíče.
Spusť v SQL editoru a výsledky zkontroluj:

```sql
-- Kdo je admin? Měl bys tu být jen ty.
select id, email, created_at from public.profiles where is_admin;

-- „Aktivní“ předplatné bez předplatného ve Stripe.
select id, email, subscription_status, stripe_customer_id
  from public.profiles
 where subscription_status = 'active' and stripe_subscription_id is null;

-- Nesmyslné hodnoty.
select id, email, keys, high_score from public.profiles
 where keys not between 0 and 3 or high_score not between 1 and 20;

select user_id, n_level, score, created_at from public.game_sessions
 where score not between 0 and 100 or n_level not between 1 and 20;
```

Neoprávněného admina odeber `update public.profiles set is_admin = false where id = '…';`,
falešné předplatné vrať na `'inactive'`.

## Data uživatelů

- Export: Nastavení → CSV (sezení) nebo JSON (vše uložené o účtu), `GET /api/user/export[?format=json]`.
- Smazání účtu: Nastavení → Smazání účtu (`POST /api/user/delete`) — zruší předplatné ve Stripe
  a smaže uživatele včetně dat (kaskádou). Faktury zůstávají ve Stripe.
