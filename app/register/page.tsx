'use client'

import { useState, useEffect, Suspense } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { needsProfileNames } from '@/lib/profileNames'

const MIN_PASSWORD_LENGTH = 8
const REF_PATTERN = /^[A-Z0-9]{4,16}$/

function RegisterForm() {
  const router = useRouter()
  const params = useSearchParams()
  const rawRef = (params.get('ref') ?? '').trim().toUpperCase()
  const ref = REF_PATTERN.test(rawRef) ? rawRef : ''

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [checkEmail, setCheckEmail] = useState(false)
  const [referralValid, setReferralValid] = useState<boolean | null>(null)

  const supabase = createClient()

  useEffect(() => {
    if (!ref) return
    fetch(`/api/referral/validate?code=${encodeURIComponent(ref)}`)
      .then(r => r.json())
      .then(d => setReferralValid(d.valid === true))
      .catch(() => setReferralValid(null))
  }, [ref])

  async function handleSubmit() {
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Heslo musí mít aspoň ${MIN_PASSWORD_LENGTH} znaků.`)
      return
    }
    setLoading(true)
    setError('')

    // Kód doporučení zpracuje databáze při vzniku profilu (trigger handle_new_user),
    // klient už nic nezapisuje.
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: ref ? { data: { ref } } : undefined,
    })
    if (error) {
      setError(error.code === 'weak_password'
        ? 'Heslo je příliš slabé nebo uniklo v některém známém úniku dat — zvol jiné.'
        : error.message)
      setLoading(false)
      return
    }

    // Je zapnuté potvrzení e-mailu → session vznikne až po kliknutí na odkaz.
    if (!data.session || !data.user) {
      setCheckEmail(true)
      setLoading(false)
      return
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('first_name, last_name')
      .eq('id', data.user.id)
      .maybeSingle()
    router.push(needsProfileNames(profile) ? '/settings?complete=1' : '/dashboard')
  }

  if (checkEmail) {
    return (
      <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', background: '#08080f' }}>
        <div style={{ width: '100%', maxWidth: '360px', textAlign: 'center' }}>
          <div style={{ fontSize: '14px', fontWeight: 500, color: '#a89aff', letterSpacing: '.06em', marginBottom: '16px' }}>lock-iN</div>
          <p role="status" style={{ fontSize: '15px', color: '#e8e6ff', lineHeight: 1.5, margin: 0 }}>
            Zkontroluj e-mail a klikni na potvrzovací odkaz. Pak se můžeš přihlásit.
          </p>
          <p style={{ fontSize: '13px', color: '#3d3860', marginTop: '24px' }}>
            <a href="/login" style={{ color: '#a89aff', textDecoration: 'none' }}>na přihlášení</a>
          </p>
        </div>
      </main>
    )
  }

  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 'max(16px, env(safe-area-inset-top))',
        paddingRight: 'max(16px, env(safe-area-inset-right))',
        paddingBottom: 'max(24px, env(safe-area-inset-bottom))',
        paddingLeft: 'max(16px, env(safe-area-inset-left))',
        background: '#08080f',
      }}
    >
      <div style={{ width: '100%', maxWidth: '360px' }}>

        <div style={{ textAlign: 'center', marginBottom: '32px' }}>
          <Link href="/" style={{ fontSize: '14px', fontWeight: 500, color: '#a89aff', letterSpacing: '.06em', textDecoration: 'none' }}>lock-iN</Link>
          <p style={{ fontSize: '13px', color: '#8a82c0', marginTop: '8px' }}>vytvoř si účet — 3 klíče zdarma</p>
        </div>

        {ref && referralValid === true && (
          <div style={{ textAlign: 'center', fontSize: '13px', padding: '10px 16px', borderRadius: '10px', background: 'rgba(108,92,231,.12)', color: '#a89aff', marginBottom: '16px', border: '0.5px solid rgba(108,92,231,.25)' }}>
            🗝️ kód doporučení platný — kdo tě pozval, dostane klíč navíc, až si aktivuješ předplatné
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <input
            type="email"
            placeholder="email"
            autoComplete="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            style={{ width: '100%', padding: '14px 14px', borderRadius: '10px', background: '#0e0e1a', border: '0.5px solid rgba(130,110,255,0.2)', color: '#e8e6ff', fontSize: '16px', outline: 'none' }}
          />
          <input
            type="password"
            placeholder={`heslo (min. ${MIN_PASSWORD_LENGTH} znaků)`}
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            value={password}
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleSubmit()}
            style={{ width: '100%', padding: '14px 14px', borderRadius: '10px', background: '#0e0e1a', border: '0.5px solid rgba(130,110,255,0.2)', color: '#e8e6ff', fontSize: '16px', outline: 'none' }}
          />
          {error && <p style={{ fontSize: '13px', color: '#f87171', margin: 0 }}>{error}</p>}
          <button
            type="button"
            onClick={handleSubmit}
            disabled={loading}
            style={{ width: '100%', minHeight: '48px', padding: '12px', borderRadius: '10px', background: '#6c5ce7', color: '#fff', border: 'none', fontSize: '16px', fontWeight: 500, cursor: 'pointer', opacity: loading ? 0.6 : 1, touchAction: 'manipulation' }}
          >
            {loading ? 'registruji...' : 'vytvořit účet'}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '20px 0', color: '#3d3860', fontSize: '12px' }}>
          <div style={{ flex: 1, height: '0.5px', background: 'rgba(130,110,255,0.15)' }} />
          3 klíče · denní trénink · bez kreditky
          <div style={{ flex: 1, height: '0.5px', background: 'rgba(130,110,255,0.15)' }} />
        </div>

        <p style={{ textAlign: 'center', fontSize: '13px', color: '#3d3860' }}>
          už máš účet?{' '}
          <a href="/login" style={{ color: '#a89aff', textDecoration: 'none' }}>přihlásit se</a>
        </p>

      </div>
    </main>
  )
}

export default function RegisterPage() {
  return (
    <Suspense fallback={<div style={{ minHeight: '100vh', background: '#08080f' }} />}>
      <RegisterForm />
    </Suspense>
  )
}
