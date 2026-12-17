import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import LockedClient from './LockedClient'

export default async function LockedPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // Jen sloupce, které stránka zobrazuje (žádná Stripe ID apod. v HTML).
  const { data: profile } = await supabase
    .from('profiles')
    .select('keys, recovery_forfeited, referral_code, high_score, consecutive_high_scores')
    .eq('id', user.id)
    .single()

  if (!profile)          redirect('/login')
  if (profile.keys > 0)  redirect('/game')

  return (
    <LockedClient
      referralCode={profile.referral_code}
      highScore={profile.high_score}
      consecutiveHighScores={profile.consecutive_high_scores}
      recoveryForfeited={profile.recovery_forfeited ?? false}
    />
  )
}
