import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { expectedNLevel } from '@/lib/game'
import GameClient from './GameClient'

export default async function GamePage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const [{ data: profile }, { data: lastSession }] = await Promise.all([
    supabase.from('profiles').select('keys, recovery_forfeited, high_score').eq('id', user.id).single(),
    supabase
      .from('game_sessions')
      .select('n_level, score')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  if (!profile) redirect('/login')
  if (profile.keys === 0) {
    redirect(profile.recovery_forfeited ? '/locked' : '/recovery')
  }

  // Jen pro zobrazení — skutečné N určí server při startu sezení (/api/game/start).
  const initialNLevel = expectedNLevel({
    highScore: profile.high_score,
    isRecovery: false,
    lastSession: lastSession ? { nLevel: lastSession.n_level, score: lastSession.score } : null,
  })

  return <GameClient initialNLevel={initialNLevel} />
}
