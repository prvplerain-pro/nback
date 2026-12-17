import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { expectedNLevel } from '@/lib/game'
import GameClient from '../game/GameClient'

export default async function RecoveryPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('keys, recovery_forfeited, high_score, consecutive_high_scores')
    .eq('id', user.id)
    .single()

  if (!profile) redirect('/login')
  if (profile.keys > 0) redirect('/game')
  if (profile.recovery_forfeited) redirect('/locked')

  return (
    <GameClient
      initialNLevel={expectedNLevel({ highScore: profile.high_score, isRecovery: true, lastSession: null })}
      isRecovery
      consecutiveHighScores={profile.consecutive_high_scores}
    />
  )
}
