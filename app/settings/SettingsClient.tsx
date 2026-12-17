'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'

type SubStatus = 'active' | 'inactive' | 'canceled'

const MIN_PASSWORD_LENGTH = 8

const SUB_LABEL: Record<SubStatus, string> = {
  active: 'Aktivní',
  inactive: 'Neaktivní',
  canceled: 'Zrušené',
}

type Props = {
  email: string
  initialFirstName: string
  initialLastName: string
  subscriptionStatus: SubStatus
  hasStripeCustomer: boolean
  showOnboardingBanner: boolean
}

export default function SettingsClient({
  email,
  initialFirstName,
  initialLastName,
  subscriptionStatus,
  hasStripeCustomer,
  showOnboardingBanner,
}: Props) {
  const router = useRouter()
  const supabase = createClient()

  const [firstName, setFirstName] = useState(initialFirstName)
  const [lastName, setLastName] = useState(initialLastName)
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileMsg, setProfileMsg] = useState('')

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [savingPw, setSavingPw] = useState(false)
  const [pwMsg, setPwMsg] = useState('')

  const [portalLoading, setPortalLoading] = useState(false)
  const [subMsg, setSubMsg] = useState('')

  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [deleteMsg, setDeleteMsg] = useState('')

  async function saveNames(e: React.FormEvent) {
    e.preventDefault()
    setSavingProfile(true)
    setProfileMsg('')
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      setSavingProfile(false)
      setProfileMsg('Nejste přihlášeni.')
      return
    }
    const { error } = await supabase
      .from('profiles')
      .update({
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
      })
      .eq('id', user.id)

    setSavingProfile(false)
    if (error) {
      setProfileMsg(error.message)
      return
    }
    setProfileMsg('Uloženo.')
    router.refresh()
  }

  async function savePassword(e: React.FormEvent) {
    e.preventDefault()
    setPwMsg('')
    if (!currentPassword) {
      setPwMsg('Zadejte současné heslo.')
      return
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setPwMsg(`Heslo musí mít alespoň ${MIN_PASSWORD_LENGTH} znaků.`)
      return
    }
    if (newPassword !== confirmPassword) {
      setPwMsg('Hesla se neshodují.')
      return
    }
    setSavingPw(true)
    // Ověření současného hesla — ukradená session sama na změnu hesla nestačí.
    const { error: verifyError } = await supabase.auth.signInWithPassword({ email, password: currentPassword })
    if (verifyError) {
      setSavingPw(false)
      setPwMsg('Současné heslo není správné.')
      return
    }
    const { error } = await supabase.auth.updateUser({ password: newPassword })
    setSavingPw(false)
    if (error) {
      setPwMsg(error.code === 'weak_password'
        ? 'Heslo je příliš slabé nebo uniklo v některém známém úniku dat — zvolte jiné.'
        : error.message)
      return
    }
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setPwMsg('Heslo bylo změněno.')
  }

  async function deleteAccount(e: React.FormEvent) {
    e.preventDefault()
    setDeleteMsg('')
    if (deleteConfirm.trim().toLowerCase() !== email.toLowerCase()) {
      setDeleteMsg('Pro potvrzení napište přesně e-mail svého účtu.')
      return
    }
    setDeleting(true)
    try {
      const res = await fetch('/api/user/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmEmail: deleteConfirm }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setDeleteMsg(data.message ?? 'Účet se nepodařilo smazat.')
        setDeleting(false)
        return
      }
      // Uživatel už na serveru neexistuje — stačí smazat lokální session.
      await supabase.auth.signOut({ scope: 'local' })
      router.replace('/')
      router.refresh()
    } catch {
      setDeleteMsg('Účet se nepodařilo smazat — zkontrolujte připojení.')
      setDeleting(false)
    }
  }

  async function openBillingPortal() {
    setSubMsg('')
    setPortalLoading(true)
    try {
      const res = await fetch('/api/stripe/portal', { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || typeof data.url !== 'string') {
        setSubMsg(data.message ?? 'Nepodařilo se otevřít portál.')
        setPortalLoading(false)
        return
      }
      window.location.href = data.url
    } catch {
      setSubMsg('Nepodařilo se otevřít portál — zkontrolujte připojení.')
      setPortalLoading(false)
    }
  }

  const fieldClass =
    'w-full px-4 py-3 rounded-xl bg-white/5 border border-white/10 text-base text-[#e8e6ff] placeholder:text-white/25 outline-none focus:border-white/25 transition-colors min-h-[48px]'

  return (
    <main
      className="min-h-screen py-10 pb-16"
      style={{
        background: '#08080f',
        color: '#e8e6ff',
        paddingLeft: 'max(16px, env(safe-area-inset-left))',
        paddingRight: 'max(16px, env(safe-area-inset-right))',
        paddingTop: 'max(40px, env(safe-area-inset-top))',
        paddingBottom: 'max(64px, env(safe-area-inset-bottom))',
      }}
    >
      <div className="max-w-md mx-auto space-y-8">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold">Nastavení</h1>
          <Link
            href="/dashboard"
            className="text-sm text-white/45 hover:text-white/70 transition-colors shrink-0"
          >
            ← dashboard
          </Link>
        </div>

        {showOnboardingBanner && (
          <div
            className="rounded-xl px-4 py-3 text-sm border"
            style={{ background: 'rgba(108,99,255,0.12)', borderColor: 'rgba(108,99,255,0.35)', color: '#a89aff' }}
          >
            Doplňte prosím jméno a příjmení — údaje z e-mailové registrace nestačí.
          </div>
        )}

        <p className="text-sm text-white/35">
          Přihlášený účet: <span className="text-white/55">{email}</span>
        </p>

        {/* Jméno */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/35">Osobní údaje</h2>
          <form onSubmit={saveNames} className="space-y-3">
            <div>
              <label className="block text-sm text-white/45 mb-1.5">Jméno</label>
              <input
                className={fieldClass}
                value={firstName}
                onChange={e => setFirstName(e.target.value)}
                placeholder="Jan"
                autoComplete="given-name"
              />
            </div>
            <div>
              <label className="block text-sm text-white/45 mb-1.5">Příjmení</label>
              <input
                className={fieldClass}
                value={lastName}
                onChange={e => setLastName(e.target.value)}
                placeholder="Novák"
                autoComplete="family-name"
              />
            </div>
            <button
              type="submit"
              disabled={savingProfile}
              className="w-full min-h-[48px] py-3 rounded-xl font-medium text-base disabled:opacity-50 transition-opacity touch-manipulation"
              style={{ background: 'var(--accent)' }}
            >
              {savingProfile ? 'Ukládám…' : 'Uložit údaje'}
            </button>
            {profileMsg ? <p className="text-sm text-white/50">{profileMsg}</p> : null}
          </form>
        </section>

        {/* Heslo */}
        <section className="space-y-3 pt-2 border-t border-white/10">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/35">Změna hesla</h2>
          <form onSubmit={savePassword} className="space-y-3">
            <input
              type="password"
              className={fieldClass}
              value={currentPassword}
              onChange={e => setCurrentPassword(e.target.value)}
              placeholder="Současné heslo"
              autoComplete="current-password"
            />
            <input
              type="password"
              className={fieldClass}
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              placeholder={`Nové heslo (min. ${MIN_PASSWORD_LENGTH} znaků)`}
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
            />
            <input
              type="password"
              className={fieldClass}
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              placeholder="Potvrzení hesla"
              autoComplete="new-password"
            />
            <button
              type="submit"
              disabled={savingPw}
              className="w-full min-h-[48px] py-3 rounded-xl font-medium text-base border border-white/15 text-white/85 hover:bg-white/5 disabled:opacity-50 transition-colors touch-manipulation"
            >
              {savingPw ? 'Ukládám…' : 'Změnit heslo'}
            </button>
            {pwMsg ? (
              <p className={`text-sm ${pwMsg.includes('změněno') ? 'text-green-400/90' : 'text-red-400/90'}`}>{pwMsg}</p>
            ) : null}
          </form>
        </section>

        {/* Export dat */}
        <section className="space-y-3 pt-2 border-t border-white/10">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/35">Data</h2>
          <p className="text-sm text-white/35">
            Historie sezení jako CSV (pro Excel), nebo všechna uložená data o účtu jako JSON.
          </p>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            <a
              href="/api/user/export"
              download
              className="inline-flex items-center gap-1 text-sm text-[#6b64a0] hover:text-[#a89aff] transition-colors"
            >
              ↓ exportovat sezení (CSV)
            </a>
            <a
              href="/api/user/export?format=json"
              download
              className="inline-flex items-center gap-1 text-sm text-[#6b64a0] hover:text-[#a89aff] transition-colors"
            >
              ↓ všechna data (JSON)
            </a>
          </div>
        </section>

        {/* Předplatné */}
        <section className="space-y-3 pt-2 border-t border-white/10">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/35">Předplatné</h2>
          <div className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-sm text-white/45">Stav</span>
            <span
              className="text-sm font-medium"
              style={{
                color:
                  subscriptionStatus === 'active'
                    ? 'var(--success)'
                    : subscriptionStatus === 'canceled'
                      ? 'var(--danger)'
                      : 'rgba(255,255,255,0.45)',
              }}
            >
              {SUB_LABEL[subscriptionStatus]}
            </span>
          </div>
          {hasStripeCustomer ? (
            <button
              type="button"
              onClick={openBillingPortal}
              disabled={portalLoading}
              className="w-full min-h-[48px] py-3 rounded-xl font-medium text-base border border-white/15 text-white/85 hover:bg-white/5 disabled:opacity-50 touch-manipulation"
            >
              {portalLoading ? 'Otevírám…' : 'Spravovat předplatné'}
            </button>
          ) : (
            <Link
              href="/subscribe"
              className="flex w-full min-h-[48px] items-center justify-center rounded-xl font-medium text-base touch-manipulation"
              style={{ background: 'var(--accent)' }}
            >
              Předplatit
            </Link>
          )}
          {subMsg ? <p className="text-sm text-red-400/90">{subMsg}</p> : null}
        </section>

        {/* Smazání účtu */}
        <section className="space-y-3 pt-2 border-t border-white/10">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/35">Smazání účtu</h2>
          <p className="text-sm text-white/35">
            Nevratně smaže účet, historii sezení i statistiky. Běžící předplatné se zruší.
            Pro potvrzení napište e-mail účtu.
          </p>
          <form onSubmit={deleteAccount} className="space-y-3">
            <input
              type="email"
              className={fieldClass}
              value={deleteConfirm}
              onChange={e => setDeleteConfirm(e.target.value)}
              placeholder={email}
              autoComplete="off"
              aria-label="E-mail pro potvrzení smazání účtu"
            />
            <button
              type="submit"
              disabled={deleting || deleteConfirm.trim().toLowerCase() !== email.toLowerCase()}
              className="w-full min-h-[48px] py-3 rounded-xl font-medium text-base border border-red-400/40 text-red-300 hover:bg-red-400/10 disabled:opacity-40 transition-colors touch-manipulation"
            >
              {deleting ? 'Mažu…' : 'Smazat účet natrvalo'}
            </button>
            {deleteMsg ? <p role="alert" className="text-sm text-red-400/90">{deleteMsg}</p> : null}
          </form>
        </section>
      </div>
    </main>
  )
}
